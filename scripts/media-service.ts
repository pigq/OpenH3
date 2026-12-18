import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { prepareComfyWorkflowVariants } from '../packages/desktop/src/process/services/media/comfy/routing/preparation';
import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import {
  MEDIA_SERVICE_LISTENING,
  mediaServiceCorsHeaders,
} from '../packages/desktop/src/process/services/media/MediaServiceProcess';
import { UpdateAdmissionGate } from '../packages/desktop/src/process/startup/updateInstallGuard';
import { H3SetupTask } from '../packages/desktop/src/process/services/runtime/H3SetupTask';
import {
  inspectCreationInventory,
  isManagedH3Installed,
} from '../packages/desktop/src/process/services/media/creation/inventory';
import { CreationOperations } from '../packages/desktop/src/process/services/media/creation/CreationOperations';
import { createComfyApprovalResolver } from '../packages/desktop/src/process/services/media/creation/installApproval';
import {
  ComfyInstallContinuation,
  type ManagedFirstClipUpdate,
} from '../packages/desktop/src/process/services/media/creation/installContinuation';
import { ComfyService } from '../packages/desktop/src/process/services/media/comfy/ComfyService';
import { ComfyPromptObserver } from '../packages/desktop/src/process/services/media/creation/ComfyPromptObserver';
import { ComfyWorkflowEngine } from '../packages/desktop/src/process/services/media/comfy/workflowEngine';
import { verifyComfySmokeArtifact } from '../packages/desktop/src/process/services/media/comfy/mediaValidation';
import {
  assertComfyInstallPlan,
  executeComfyInstall,
} from '../packages/desktop/src/process/services/media/comfy/installExecutor';
import { handleComfyRoute } from '../packages/desktop/src/process/services/media/comfy/routes';
import { CloudVideoService } from '../packages/desktop/src/process/services/media/cloud/CloudVideoService';
import { handleCloudVideoRoute } from '../packages/desktop/src/process/services/media/cloud/routes';
import { createInterface } from 'node:readline';
import { createPrivateKey, sign, type KeyObject } from 'node:crypto';
import {
  AccountMediaBroker,
  type MediaCore,
} from '../packages/desktop/src/process/services/media/cloud/accountMediaBroker';
import { defaultComfyInstallPlanner } from '../packages/desktop/src/process/services/media/comfy/planning/installPlanner';
import {
  legacyH3PortableBundle,
  prepareLegacyH3PortableRuntime,
} from '../packages/desktop/src/process/services/media/comfy/planning/legacyInstallPlan';
import { createComfyProfileDiscovery } from '../packages/desktop/src/process/services/media/comfy/discovery';
import { applicationComfyRoots } from '../packages/desktop/src/process/services/media/comfy/discovery/applicationPaths';
import {
  H3ArtifactArchive,
  serveH3ArtifactFile,
} from '../packages/desktop/src/process/services/media/creation/h3ArtifactArchive';
import {
  importLegacyH3,
  startLegacyH3Runtime,
} from '../packages/desktop/src/process/services/media/comfy/discovery/legacyH3';
import type { CreationInstallConsent } from '../packages/desktop/src/common/chat/document/creation/operation';
import { firstClipCloudInput } from '../packages/desktop/src/common/chat/document/creation/cloudVideo';
import { inspectH3DownloadSpace } from '../packages/desktop/src/process/services/runtime/h3DownloadPlan';
import { probeSetupHardware } from '../packages/desktop/src/process/services/runtime/h3SetupHardware';
import { inspectSetupCapabilities } from '../packages/desktop/src/process/services/runtime/h3SetupCapabilities';
import type { H3DownloadProgress } from '../packages/desktop/src/common/chat/document/creation/h3Setup';
import { BetterSqlite3Driver } from '../packages/desktop/src/process/services/database/drivers/BetterSqlite3Driver';
import {
  initSchema,
  CURRENT_DB_VERSION,
  getDatabaseVersion,
  setDatabaseVersion,
} from '../packages/desktop/src/process/services/database/schema';
import { runMigrations } from '../packages/desktop/src/process/services/database/migrations';
import { MediaJobStore } from '../packages/desktop/src/process/services/media/MediaJobStore';
import { MediaJobRunner } from '../packages/desktop/src/process/services/media/MediaJobRunner';
import { JsonMediaJobStore } from '../packages/desktop/src/process/services/media/JsonMediaJobStore';
import { mediaJobSpecSchema } from '../packages/desktop/src/common/chat/document/mediaJob';
import {
  h3GenerationSpecSchema,
  normalizeH3GenerationSpec,
  type H3GenerationSpec,
  type H3Job,
} from '../packages/desktop/src/common/chat/document/h3Job';
import { FileH3JobStore } from '../packages/desktop/src/process/services/runtime/H3JobStore';
import { H3JobRunner } from '../packages/desktop/src/process/services/runtime/H3JobRunner';
import { H3ComfyClient } from '../packages/desktop/src/process/services/runtime/H3ComfyClient';
import { H3RuntimeManager } from '../packages/desktop/src/process/services/runtime/H3RuntimeManager';
import { H3PortableInstaller } from '../packages/desktop/src/process/services/runtime/H3PortableInstaller';
import { H3VersionStore } from '../packages/desktop/src/process/services/runtime/H3VersionStore';
import { H3ReferencePreflight } from '../packages/desktop/src/process/services/runtime/H3ReferencePreflight';
import {
  persistH3BundleRoot,
  resolveH3BundleRoot,
} from '../packages/desktop/src/process/services/runtime/h3BundlePath';

const port = Number(process.env.AIONUI_MEDIA_PORT ?? 33002);
const updateGate = new UpdateAdmissionGate();
const updateControlToken = process.env.OPENH3_UPDATE_CONTROL_TOKEN;
const dataDir = process.env.AIONUI_DATA_DIR ?? path.resolve('.runtime/dev-data');
fs.mkdirSync(dataDir, { recursive: true });
function verifyFirstClip(file: string, mimeType = 'video/mp4'): Promise<void> {
  return verifyComfySmokeArtifact(
    { path: file, mimeType },
    'video',
    AbortSignal.timeout(90_000),
    undefined,
    'generation'
  );
}
let mediaCore: MediaCore | undefined;
let mediaIdentity: KeyObject | undefined;
// Only the owning Electron process has the write end of the startup pipe.
// Public runtime-context updates cannot redirect a privileged Core request.
if (process.env.OPENH3_MEDIA_OWNED_PIPE === '1') {
  const channel = createInterface({ input: process.stdin });
  channel.on('line', (line) => {
    try {
      const v = JSON.parse(line) as MediaCore & { privateKey?: string };
      if (v.privateKey) {
        mediaIdentity = createPrivateKey({ key: Buffer.from(v.privateKey, 'base64'), format: 'der', type: 'pkcs8' });
        if (server.listening) notifyListening();
      }
      if (
        mediaIdentity &&
        Number.isInteger(v.port) &&
        v.port > 0 &&
        v.port <= 65535 &&
        /^[a-f0-9]{64}$/.test(v.capability)
      )
        mediaCore = { port: v.port, capability: v.capability };
    } catch {
      /* Ignore malformed startup messages without logging private data. */
    }
  });
  channel.on('close', () => {
    mediaCore = undefined;
    mediaIdentity = undefined;
  });
}
const cloudVideoService = new CloudVideoService({
  accountBroker: new AccountMediaBroker(() => mediaCore),
  signChallenge: (challenge) => {
    if (!mediaIdentity) throw new Error('CLOUD_MEDIA_CORE_UNAVAILABLE');
    return sign(null, challenge, mediaIdentity).toString('base64');
  },
  root: path.join(dataDir, 'cloud-video'),
  verifyManagedOutput: verifyFirstClip,
});
const cloudVideoTimer = setInterval(() => {
  const finish = updateGate.enter();
  if (finish)
    void cloudVideoService
      .poll()
      .catch(() => undefined)
      .finally(finish);
}, 2500);
cloudVideoTimer.unref();
let db: BetterSqlite3Driver | undefined;
let store: MediaJobStore | JsonMediaJobStore;
try {
  db = new BetterSqlite3Driver(path.join(dataDir, 'aionui.db'));
  initSchema(db);
  const version = getDatabaseVersion(db);
  if (version < CURRENT_DB_VERSION) {
    runMigrations(db, version, CURRENT_DB_VERSION);
    setDatabaseVersion(db, CURRENT_DB_VERSION);
  }
  store = new MediaJobStore(db);
  console.log('[media-service] persistence=sqlite');
} catch (error) {
  console.warn(
    `[media-service] SQLite unavailable, using JSON fallback: ${error instanceof Error ? error.message : String(error)}`
  );
  db?.close();
  store = new JsonMediaJobStore(path.join(dataDir, 'media-jobs.json'));
}
const runner = new MediaJobRunner(store);
runner.recover();
const h3Store = new FileH3JobStore(path.join(dataDir, 'h3-jobs.json'));
const versionStore = new H3VersionStore(path.join(dataDir, 'h3-versions.json'));
const configuredH3WaitMs = Number(process.env.AIONUI_H3_MAX_WAIT_MS);
const h3Client = new H3ComfyClient({
  bundleRoot: () => h3Runtime.installStatus().bundleRoot,
  attentionBackend: () => h3Runtime.accelerationStatus().backend,
  maxWaitMs: Number.isFinite(configuredH3WaitMs) && configuredH3WaitMs > 0 ? configuredH3WaitMs : undefined,
});
const h3Runtime = new H3RuntimeManager(h3Client, {
  bundleRoot: resolveH3BundleRoot(dataDir),
  external: h3Client.getBaseUrl() !== 'http://127.0.0.1:8188',
  acceleration: {
    mode: process.env.AIONUI_H3_ACCEL_MODE as 'auto' | 'dense' | 'sla' | undefined,
    root: process.env.AIONUI_H3_ACCEL_ROOT,
    pythonDevRoot: process.env.AIONUI_PYTHON_DEV_ROOT,
  },
});
const h3Artifacts = new H3ArtifactArchive({
  directory: path.join(dataDir, 'h3-artifacts'),
  outputRoots: () => [path.join(h3Runtime.installStatus().runtimeRoot, 'ComfyUI', 'output')],
});
const h3ReferencePreflight = new H3ReferencePreflight();
const h3Runner = new H3JobRunner(
  h3Store,
  {
    generate: async (spec, signal, onProgress, onSubmitted, context) => {
      if (h3Setup.busy()) throw new Error('H3_SETUP_BUSY');
      if (comfyService.runtimeBusy(path.join(h3Runtime.installStatus().runtimeRoot, 'ComfyUI'), h3Client.getBaseUrl()))
        throw new Error('COMFY_RUNTIME_BUSY');
      await h3Runtime.ensureStarted();
      return h3Client.generate(spec, signal, onProgress, onSubmitted, context);
    },
    resume: (promptId, signal, onProgress, events, context) =>
      h3Client.resume(promptId, signal, onProgress, events, context),
    cancel: (promptId, requireKnown) => h3Client.cancel(promptId, requireKnown),
    confirmStopped: (promptId, requireKnown) => h3Client.confirmStopped(promptId, requireKnown),
    confirmIdle: () => h3Client.confirmIdle(),
  },
  h3ReferencePreflight,
  undefined,
  async (id, result) => {
    await Promise.all(
      result.artifacts.map((artifact, index) =>
        h3Artifacts.resolve(id, index, artifact, () => h3Client.fetchArtifact(artifact, AbortSignal.timeout(60_000)))
      )
    );
  },
  async (id, result) => {
    if (!creationOperations.isManagedJob(id)) return;
    const index = result.artifacts.findIndex((artifact) => artifact.mimeType.startsWith('video/'));
    if (index < 0) throw new Error('H3_OUTPUT_VIDEO_MISSING');
    const artifact = result.artifacts[index];
    const file = await h3Artifacts.resolve(id, index, artifact, () =>
      h3Client.fetchArtifact(artifact, AbortSignal.timeout(60_000))
    );
    await verifyFirstClip(file, artifact.mimeType);
  }
);
const h3Setup = new H3SetupTask(
  path.join(dataDir, 'h3-setup.json'),
  (bundleRoot, progress, download, signal) =>
    new Promise<void>((resolve, reject) => {
      const worker = new Worker(path.join(__dirname, 'h3-install-worker.js'), { workerData: { bundleRoot, download } });
      let done = false;
      let settled = false;
      let failure: string | undefined;
      const pause = () => worker.postMessage({ pause: true });
      const settle = (callback: () => void): void => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', pause);
        callback();
      };
      signal.addEventListener('abort', pause, { once: true });
      if (signal.aborted) pause();
      worker.on(
        'message',
        (event: {
          phase?: 'downloading' | 'verifying' | 'extracting' | 'installing-acceleration';
          detail?: H3DownloadProgress;
          done?: boolean;
          error?: string;
        }) => {
          if (settled) return;
          try {
            if (event.phase) progress(event.phase, event.detail);
          } catch (error) {
            failure = 'H3_SETUP_STATE_WRITE_FAILED';
            void worker.terminate().then(
              () => settle(() => reject(error)),
              () => settle(() => reject(error))
            );
            return;
          }
          if (event.done) done = true;
          if (event.error) failure = event.error;
        }
      );
      worker.once('error', (error) => settle(() => reject(error)));
      worker.once('exit', (code) => {
        settle(() => {
          code === 0 && done ? resolve() : reject(new Error(failure ?? `H3_INSTALL_WORKER_EXITED:${code}`));
        });
      });
    })
);
const active = new Map<string, Promise<unknown>>();
const subscribers = new Map<string, Set<http.ServerResponse>>();
const h3Active = new Map<string, Promise<unknown>>();
const h3Subscribers = new Map<string, Set<http.ServerResponse>>();
const lastH3Event = new Map<string, string>();
let runtimeStarting = false;
let h3Dispatching = false;
async function installH3(payload: Partial<CreationInstallConsent>) {
  if (comfyService.runtimeBusy(path.join(h3Runtime.installStatus().runtimeRoot, 'ComfyUI'), h3Client.getBaseUrl()))
    throw new Error('COMFY_RUNTIME_BUSY');
  if (process.platform !== 'win32') throw new Error('H3_SETUP_WINDOWS_ONLY');
  if (h3Client.getBaseUrl() !== 'http://127.0.0.1:8188') throw new Error('H3_EXTERNAL_RUNTIME');
  if (runtimeStarting || h3Setup.busy()) throw new Error('H3_SETUP_BUSY');
  if (h3Store.listActive().length || h3Runner.blocked()) throw new Error('H3_JOBS_ACTIVE');
  if (payload.download && payload.acceptModelTerms !== true) throw new Error('H3_MODEL_TERMS_REQUIRED');
  if (payload.download === true) {
    const hardware = await probeSetupHardware();
    if (hardware.status === 'blocked') throw new Error('H3_HARDWARE_UNSUPPORTED');
    if (hardware.status === 'unverified' && payload.acceptExperimentalHardware !== true)
      throw new Error('H3_HARDWARE_CONFIRMATION_REQUIRED');
    if (h3Store.listActive().length || h3Runner.blocked()) throw new Error('H3_JOBS_ACTIVE');
    if (runtimeStarting || h3Setup.busy()) throw new Error('H3_SETUP_BUSY');
  }
  return h3Setup.start(h3Runtime.installStatus().bundleRoot, payload.download === true);
}
const creationOperations = new CreationOperations(path.join(dataDir, 'creation-operations.json'), {
  setup: () => h3Setup.status(),
  install: async (consent) => {
    await installH3(consent);
  },
  installed: () => isManagedH3Installed(h3Runtime.installStatus()),
  validate: async (spec) => {
    const { references } = normalizeH3GenerationSpec(spec);
    for (const reference of references)
      if (!path.isAbsolute(reference.path) || !fs.statSync(reference.path, { throwIfNoEntry: false })?.isFile())
        throw new Error('H3_REFERENCE_FILE_NOT_FOUND');
    await h3ReferencePreflight.validate(references);
  },
  prepareCloud: (operation, connectionId, baseUrl) => {
    if (!firstClipCloudInput(operation.spec)) throw new Error('CREATION_CLOUD_INPUT_UNSUPPORTED');
    const connection = cloudVideoService.connections().find((item) => item.id === connectionId);
    if (connection?.protocol !== 'vllm-h3') throw new Error('CREATION_CLOUD_CONNECTION_UNSUPPORTED');
    if (connection.baseUrl !== baseUrl) throw new Error('CREATION_CLOUD_CONNECTION_CHANGED');
  },
  submitCloud: async (operation, connectionId) => {
    const input = firstClipCloudInput(operation.spec);
    if (!input || !operation.conversationId || !operation.cloudBaseUrl)
      throw new Error('CREATION_CLOUD_INPUT_UNSUPPORTED');
    cloudVideoService.bind(operation.requestId, operation.conversationId, connectionId, true);
    return (
      await cloudVideoService.submit(operation.requestId, input, operation.id, {
        protocol: 'vllm-h3',
        baseUrl: operation.cloudBaseUrl,
      })
    ).id;
  },
  enqueue: async (spec, id) => {
    if (h3Setup.busy()) throw new Error('H3_SETUP_BUSY');
    const job = await enqueueH3(spec, id);
    startH3Job(job);
    return job.id;
  },
  getJob: (id) => h3Store.get(id),
  cancelJob: async (id) => {
    const job = await h3Runner.cancel(id);
    publishH3(job);
    return job;
  },
});
const creationTimer = setInterval(() => {
  const finish = updateGate.enter();
  if (!finish) return;
  void creationOperations
    .pump()
    .catch((error) => console.error('[creation]', error))
    .finally(finish);
  pumpH3Jobs();
}, 1500);
creationTimer.unref();
const comfyManifest = path.join(dataDir, 'comfy-profiles.json');
const comfyEngine = new ComfyWorkflowEngine({
  outputRoot: path.join(dataDir, 'comfy-output'),
  startRuntime: (profile, options) => startLegacyH3Runtime(profile, h3Runtime, h3Client.getBaseUrl(), options),
});
let approvalBackendPort = Number(process.env.OPENH3_MEDIA_BACKEND_PORT);
const comfyService = new ComfyService({
  prepareWorkflows: (profile, profiles) =>
    prepareComfyWorkflowVariants(profile, path.join(dataDir, 'comfy-workflows'), undefined, profiles),
  filename: comfyManifest,
  engine: comfyEngine,
  preparePlan: defaultComfyInstallPlanner(dataDir, {
    resourcesRoot: process.env.OPENH3_RESOURCES_ROOT,
    applicationRoots: () => applicationComfyRoots(dataDir, process.env.OPENH3_RESOURCES_ROOT),
    roots: () => [h3Runtime.installStatus().bundleRoot, h3Runtime.installStatus().runtimeRoot, dataDir],
    h3BundleRoot: () => h3Runtime.installStatus().bundleRoot,
    endpoints: () => [h3Client.getBaseUrl()],
  }),
  discover: createComfyProfileDiscovery({
    cacheFile: path.join(dataDir, 'comfy-discovery.json'),
    workflowDirectory: path.join(dataDir, 'comfy-discovered-workflows'),
    resourcesRoot: process.env.OPENH3_RESOURCES_ROOT,
    applicationRoots: () => applicationComfyRoots(dataDir, process.env.OPENH3_RESOURCES_ROOT),
    roots: () => [h3Runtime.installStatus().bundleRoot, h3Runtime.installStatus().runtimeRoot, dataDir],
    legacyProfiles: () =>
      importLegacyH3(h3Runtime.installStatus(), h3Client.getBaseUrl(), path.join(dataDir, 'comfy-legacy-workflows')),
    endpoints: () => [h3Client.getBaseUrl()],
  }),
  checkPlan: assertComfyInstallPlan,
  resolveApproval: createComfyApprovalResolver({ backendPort: () => approvalBackendPort }),
  install: async (plan, signal, progress) => {
    const h3Install = h3Runtime.installStatus();
    const legacyRoot = path.join(h3Install.runtimeRoot, 'ComfyUI');
    const h3Busy = () => runtimeStarting || h3Dispatching || h3Store.listActive().length > 0 || h3Runner.blocked();
    if (
      (path.resolve(plan.environment.root).toLowerCase() === path.resolve(legacyRoot).toLowerCase() ||
        plan.environment.baseUrl === h3Client.getBaseUrl()) &&
      (h3Setup.busy() || h3Busy())
    )
      throw new Error('H3_RUNTIME_BUSY');
    const portableBundle = legacyH3PortableBundle(plan, h3Client.getBaseUrl());
    const switchBundle = portableBundle !== undefined && path.relative(h3Install.bundleRoot, portableBundle) !== '';
    if (switchBundle && (process.env.OPENH3_H3_BUNDLE_ROOT || process.env.AIONUI_H3_BUNDLE_ROOT))
      throw new Error('H3_ENVIRONMENT_OVERRIDE_ACTIVE');
    if (portableBundle && (switchBundle || plan.repair || h3Runtime.installReadiness() !== 'ready'))
      await h3Runtime.stopOwnedWhenIdle(() => h3Client.confirmIdle(), signal);
    return executeComfyInstall(plan, signal, progress, {
      engine: comfyEngine,
      snapshotRoot: path.join(dataDir, 'comfy-snapshots'),
      snapshotFiles: [comfyManifest],
      prepareRuntime: (approved, installSignal, onProgress) =>
        prepareLegacyH3PortableRuntime(approved, installSignal, onProgress, {
          baseUrl: h3Client.getBaseUrl(),
          busy: h3Busy,
          setup: h3Setup,
          readiness: (bundleRoot) => new H3PortableInstaller({ bundleRoot }).readiness(),
          activate: (bundleRoot) => {
            if (switchBundle) h3Runtime.setBundleRoot(persistH3BundleRoot(dataDir, bundleRoot));
          },
        }),
      onProfile: (profile) => comfyService.recordProgressProfile(profile),
    });
  },
});
// Discovery preserves existing files; only an explicit validation request starts ComfyUI.
for (const profile of importLegacyH3(
  h3Runtime.installStatus(),
  h3Client.getBaseUrl(),
  path.join(dataDir, 'comfy-legacy-workflows')
)) {
  if (!comfyService.profiles().some((existing) => existing.id === profile.id)) comfyService.register(profile);
}
comfyService.recoverJobs();
const comfyObserver = new ComfyPromptObserver({
  filename: path.join(dataDir, 'comfy-observed-prompts.json'),
  outputRoot: path.join(dataDir, 'comfy-observed-output'),
});
const comfyObserverTimer = setInterval(() => {
  const finish = updateGate.enter();
  if (finish)
    void comfyObserver
      .tick()
      .catch(() => console.warn('[comfy] COMFY_OBSERVER_UNAVAILABLE'))
      .finally(finish);
}, 1500);
comfyObserverTimer.unref();
void comfyObserver.tick().catch(() => console.warn('[comfy] COMFY_OBSERVER_UNAVAILABLE'));
void comfyService.refreshProfiles().catch((error: unknown) => {
  console.warn('[comfy] startup discovery failed', error instanceof Error ? error.message : String(error));
});
const comfyContinuation = new ComfyInstallContinuation({
  filename: path.join(dataDir, 'comfy-agent-continuations.json'),
  backendPort: () => approvalBackendPort,
  operations: () => comfyService.installationUpdates(),
  validations: () => comfyService.installationValidationUpdates(),
  firstClips: () =>
    creationOperations.managedSubmissions().flatMap((operation): ManagedFirstClipUpdate[] => {
      const { id, requestId, conversationId, jobId, cloudJobId } = operation;
      if (!conversationId) return [];
      if (cloudJobId) {
        const job = cloudVideoService.job(cloudJobId, conversationId);
        if (!['succeeded', 'failed'].includes(job.status)) return [];
        return [
          {
            id,
            requestId,
            conversationId,
            state: job.status === 'succeeded' ? 'completed' : 'failed',
            snapshot: { jobId: cloudJobId, statusTool: 'openh3_cloud_video_status' },
          },
        ];
      }
      if (!jobId || h3Active.has(jobId)) return [];
      const job = h3Store.get(jobId);
      if (!job || job.remoteUncertain || !['succeeded', 'failed'].includes(job.status)) return [];
      return [
        {
          id,
          requestId,
          conversationId,
          state: job.status === 'succeeded' ? 'completed' : 'failed',
          snapshot: { jobId, statusTool: 'openh3_h3_job_status' },
        },
      ];
    }),
  captureSelection: (requestId, conversationId) =>
    creationOperations.isCurrentManagedRequest(requestId, conversationId)
      ? () => creationOperations.isCurrentManagedRequest(requestId, conversationId)
      : comfyService.captureContinuationSelection(requestId, conversationId),
});
const comfyContinuationTimer = setInterval(() => {
  void comfyContinuation.pump().catch(() => console.warn('[comfy] COMFY_CONTINUATION_UNAVAILABLE'));
}, 3000);
comfyContinuationTimer.unref();

function pumpH3Jobs(): void {
  if (h3Dispatching || h3Runner.blocked()) return;
  if (comfyService.runtimeBusy(path.join(h3Runtime.installStatus().runtimeRoot, 'ComfyUI'), h3Client.getBaseUrl()))
    return;
  const queued = h3Store.listActive().filter((job) => job.status === 'queued' && creationOperations.canRunJob(job.id));
  const next = queued.find((job) => job.promptId) ?? queued[0];
  if (!next) return;
  h3Dispatching = true;
  const task = h3Runner
    .run(next.id, publishH3)
    .catch(() => undefined)
    .finally(() => {
      h3Active.delete(next.id);
      h3Dispatching = false;
      pumpH3Jobs();
    });
  h3Active.set(next.id, task);
}
function startH3Job(job: H3Job): void {
  if (job.status !== 'queued' || h3Active.has(job.id)) return;
  pumpH3Jobs();
}

function enqueueH3(spec: H3GenerationSpec, id?: string, sourceVersionId?: string): Promise<H3Job> {
  return h3Runner.enqueue(spec, id, versionStore.submissionContext(sourceVersionId));
}

for (const job of h3Runner.recover()) startH3Job(job);
let reconciling = false;
const reconcileTimer = setInterval(() => {
  if (reconciling || !h3Runner.blocked()) return;
  reconciling = true;
  void h3Runner
    .reconcile(publishH3)
    .then(pumpH3Jobs)
    .catch(() => undefined)
    .finally(() => {
      reconciling = false;
    });
}, 30_000);
reconcileTimer.unref();

function safePath(value: string, root: string): boolean {
  const resolved = path.resolve(value);
  const base = path.resolve(root);
  return resolved === base || resolved.startsWith(`${base}${path.sep}`);
}
function publish(job: { id: string; status: string; progress: number }): void {
  for (const response of subscribers.get(job.id) ?? [])
    response.write(`event: progress\ndata: ${JSON.stringify(job)}\n\n`);
  if (['succeeded', 'failed', 'cancelled'].includes(job.status)) subscribers.delete(job.id);
}
function publishH3(job: H3Job): void {
  versionStore.publishCompletedJob(job);
  const serialized = JSON.stringify(job);
  if (lastH3Event.get(job.id) !== serialized) {
    lastH3Event.set(job.id, serialized);
    for (const response of h3Subscribers.get(job.id) ?? []) response.write(`event: progress\ndata: ${serialized}\n\n`);
  }
  if (['succeeded', 'failed', 'cancelled'].includes(job.status) && !job.remoteUncertain) {
    for (const response of h3Subscribers.get(job.id) ?? []) response.end();
    h3Subscribers.delete(job.id);
    lastH3Event.delete(job.id);
  }
}

function json(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    'content-type': 'application/json',
  });
  res.end(JSON.stringify(body));
}
function hasCreationUiCapability(req: http.IncomingMessage): boolean {
  const token = Buffer.from(process.env.AIONUI_MEDIA_UI_TOKEN ?? '');
  const supplied = req.headers['x-openh3-ui-token'];
  if (!token.length || typeof supplied !== 'string') return false;
  const received = Buffer.from(supplied);
  return received.length === token.length && timingSafeEqual(received, token);
}
async function body(req: http.IncomingMessage): Promise<unknown> {
  let text = '';
  for await (const chunk of req) text += chunk;
  return JSON.parse(text || '{}');
}

const server = http.createServer(async (req, res) => {
  for (const [name, value] of Object.entries(
    mediaServiceCorsHeaders(req.headers.origin, process.env.OPENH3_MEDIA_UI_ORIGIN)
  ))
    res.setHeader(name, value);
  let finish: (() => void) | null = null;
  try {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
    if (url.pathname === '/api/system/update-lease' && ['POST', 'DELETE'].includes(req.method ?? '')) {
      if (!updateControlToken || req.headers['x-openh3-update-token'] !== updateControlToken)
        return json(res, 403, { error: 'UPDATE_CONTROL_FORBIDDEN' });
      const payload = (await body(req)) as { leaseId?: unknown; expiresAt?: unknown };
      if (typeof payload.leaseId !== 'string' || !/^[a-f0-9-]{36}$/i.test(payload.leaseId))
        return json(res, 400, { error: 'UPDATE_LEASE_INVALID' });
      if (req.method === 'DELETE') {
        updateGate.release(payload.leaseId);
        return json(res, 200, { ok: true });
      }
      if (typeof payload.expiresAt !== 'number') return json(res, 400, { error: 'UPDATE_LEASE_INVALID' });
      const idle = updateGate.acquire(
        payload.leaseId,
        () =>
          (!(store instanceof JsonMediaJobStore) || store.recoveryKnown) &&
          !active.size &&
          !store.listActive().length &&
          !h3Active.size &&
          !h3Dispatching &&
          !reconciling &&
          !h3Store.listActive().length &&
          !h3Store.listBlocked().length &&
          !h3Runner.blocked() &&
          !h3Setup.busy() &&
          !h3Setup.status().error?.startsWith('H3_SETUP_STATE_') &&
          !runtimeStarting &&
          comfyService.updateIdle() &&
          cloudVideoService.updateIdle() &&
          creationOperations.updateIdle(),
        payload.expiresAt
      );
      return json(res, 200, { idle });
    }
    // Authenticated Core-port refresh changes connection metadata only; it must
    // also work while recovering a failed update before admissions reopen.
    const isCoreContextRefresh = req.method === 'POST' && url.pathname === '/api/comfy/runtime-context';
    const isEventSubscription =
      req.method === 'GET' && /^\/api\/(h3\/jobs|media-jobs)\/[^/]+\/events$/.test(url.pathname);
    if (!isCoreContextRefresh && !isEventSubscription && url.pathname !== '/health' && req.method !== 'OPTIONS') {
      finish = updateGate.enter();
      if (!finish) return json(res, 503, { error: 'APP_UPDATE_PENDING' });
    }
    if (req.method === 'OPTIONS') return json(res, 204, null);
    if (req.method === 'POST' && url.pathname.startsWith('/api/h3/') && runtimeStarting)
      return json(res, 409, { error: 'H3_RUNTIME_STARTING' });
    if (
      req.method === 'POST' &&
      [
        '/api/h3/setup/start',
        '/api/h3/setup/install',
        '/api/h3/setup/configure',
        '/api/h3/free-memory',
        '/api/h3/jobs',
      ].includes(url.pathname) &&
      comfyService.runtimeBusy(path.join(h3Runtime.installStatus().runtimeRoot, 'ComfyUI'), h3Client.getBaseUrl())
    )
      return json(res, 409, { error: 'COMFY_RUNTIME_BUSY' });
    if (req.method === 'GET' && url.pathname === '/health') return json(res, 200, { status: 'ok' });
    if (
      await handleCloudVideoRoute(req, res, url, {
        service: cloudVideoService,
        uiToken: process.env.AIONUI_MEDIA_UI_TOKEN ?? '',
        body,
        json,
      })
    )
      return;
    if (
      await handleComfyRoute(req, res, url, {
        service: comfyService,
        observer: comfyObserver,
        continuation: comfyContinuation,
        uiToken: process.env.AIONUI_MEDIA_UI_TOKEN ?? '',
        setBackendPort: (backendPort) => {
          approvalBackendPort = backendPort;
        },
        body,
        json,
      })
    )
      return;
    if (req.method === 'POST' && url.pathname === '/api/creation/bind') {
      const payload = (await body(req)) as { requestId: string; conversationId: string; managed?: boolean };
      if (payload.managed === true && !hasCreationUiCapability(req))
        return json(res, 403, { error: 'CREATION_UI_AUTH_REQUIRED' });
      creationOperations.bind(payload.requestId, payload.conversationId, payload.managed === true);
      return json(res, 200, { ok: true });
    }
    if (req.method === 'POST' && url.pathname === '/api/creation/generate') {
      const payload = (await body(req)) as { requestId: string; spec: unknown };
      return json(res, 202, await creationOperations.prepareGeneration(payload.requestId, payload.spec));
    }
    if (req.method === 'POST' && url.pathname === '/api/creation/operations') {
      const payload = (await body(req)) as { requestId: string; spec: unknown };
      return json(res, 201, creationOperations.request(payload.requestId, payload.spec));
    }
    if (req.method === 'POST' && url.pathname === '/api/creation/cancel-conversation') {
      const payload = (await body(req)) as { conversationId: string };
      if (typeof payload.conversationId !== 'string' || !payload.conversationId)
        throw new Error('CREATION_CONVERSATION_REQUIRED');
      await creationOperations.cancelConversation(payload.conversationId);
      await comfyService.cancelConversation(payload.conversationId);
      return json(res, 200, { ok: true });
    }
    const creationMatch =
      /^\/api\/creation\/operations\/([a-f0-9-]{36})(?:\/(authorize|confirm|cloud|start|cancel))?$/.exec(url.pathname);
    if (creationMatch) {
      const [, id, action] = creationMatch;
      if (req.method === 'GET' && !action) {
        const operation = creationOperations.get(id);
        const requestId = url.searchParams.get('requestId');
        if (requestId !== null && requestId !== operation.requestId)
          return json(res, 403, { error: 'CREATION_REQUEST_MISMATCH' });
        return json(res, 200, operation);
      }
      if (req.method === 'POST') {
        if (action === 'cancel') return json(res, 200, await creationOperations.cancel(id));
        const payload = (await body(req)) as {
          requestId: string;
          conversationId: string;
          consent: CreationInstallConsent;
          connectionId: string;
          baseUrl: string;
        };
        if (['authorize', 'confirm', 'cloud'].includes(action) && !hasCreationUiCapability(req))
          return json(res, 403, { error: 'CREATION_UI_AUTH_REQUIRED' });
        if (action === 'authorize')
          return json(res, 200, creationOperations.authorize(id, payload.conversationId, payload.consent));
        if (action === 'confirm')
          return json(
            res,
            202,
            await creationOperations.authorizeAndStart(id, payload.conversationId, payload.consent)
          );
        if (action === 'cloud')
          return json(
            res,
            202,
            await creationOperations.chooseCloud(id, payload.conversationId, payload.connectionId, payload.baseUrl)
          );
        if (action === 'start') return json(res, 202, await creationOperations.start(id, payload.requestId));
      }
    }
    if (req.method === 'GET' && url.pathname === '/api/h3/managed-status')
      return json(res, 200, { installed: isManagedH3Installed(h3Runtime.installStatus()) });
    if (req.method === 'GET' && url.pathname === '/api/h3/models') {
      const inventory = inspectCreationInventory(h3Runtime.installStatus(), false);
      inventory.profiles = await comfyService.refreshProfiles();
      try {
        await h3Client.systemStats();
        inventory.h3.runtimeRunning = true;
      } catch {
        /* Installed models remain selectable while ComfyUI is stopped. */
      }
      return json(res, 200, inventory);
    }
    if (req.method === 'GET' && url.pathname === '/api/h3/setup') return json(res, 200, h3Setup.status());
    if (req.method === 'GET' && url.pathname === '/api/h3/setup/hardware')
      return json(res, 200, await probeSetupHardware());
    if (req.method === 'POST' && url.pathname === '/api/h3/setup/start') {
      if (h3Setup.busy() || h3Store.listActive().length) return json(res, 409, { error: 'H3_RUNTIME_BUSY' });
      if (h3Client.getBaseUrl() === 'http://127.0.0.1:8188' && h3Runtime.installReadiness() !== 'ready')
        return json(res, 400, { error: 'H3_INSTALL_REQUIRED' });
      runtimeStarting = true;
      try {
        if (h3Client.getBaseUrl() === 'http://127.0.0.1:8188') {
          const hw = await probeSetupHardware();
          if (hw.status === 'blocked') return json(res, 400, { error: 'H3_HARDWARE_UNSUPPORTED' });
        }
        await h3Runtime.ensureStarted();
        return json(res, 200, { connected: true, generationVerified: false });
      } finally {
        runtimeStarting = false;
      }
    }
    if (req.method === 'GET' && url.pathname === '/api/h3/setup/capabilities') {
      await h3Client.systemStats();
      const response = await fetch(`${h3Client.getBaseUrl()}/object_info`, { signal: AbortSignal.timeout(15000) });
      if (!response.ok) throw new Error(`H3_CAPABILITY_HTTP_${response.status}`);
      const registry: unknown = await response.json();
      if (!registry || typeof registry !== 'object' || Array.isArray(registry))
        throw new Error('H3_CAPABILITY_RESPONSE_INVALID');
      return json(res, 200, inspectSetupCapabilities(registry as Record<string, unknown>));
    }
    if (req.method === 'POST' && url.pathname === '/api/h3/setup/pause') return json(res, 200, await h3Setup.pause());
    if (req.method === 'GET' && url.pathname === '/api/h3/setup/plan')
      return json(res, 200, inspectH3DownloadSpace(h3Runtime.installStatus().bundleRoot));
    if (req.method === 'POST' && url.pathname === '/api/h3/setup/install') {
      return json(res, 202, await installH3((await body(req)) as Partial<CreationInstallConsent>));
    }
    if (req.method === 'GET' && url.pathname === '/api/h3/status') {
      const install = h3Runtime.installStatus();
      // Status is a fast, read-only probe. Full bundle hashing and portable
      // ComfyUI startup are deferred until the first generation request.
      try {
        return json(res, 200, {
          ready: true,
          install,
          blockedJobs: h3Store.listBlocked().map(({ id, error }) => ({ id, error })),
          readiness: h3Runtime.installReadiness(),
          acceleration: h3Runtime.accelerationStatus(),
          system: await h3Client.systemStats(),
        });
      } catch (error) {
        return json(res, 503, {
          ready: false,
          install,
          blockedJobs: h3Store.listBlocked().map(({ id, error }) => ({ id, error })),
          readiness: h3Runtime.installReadiness(),
          acceleration: h3Runtime.accelerationStatus(),
          error: 'H3_RUNTIME_NOT_RUNNING',
        });
      }
    }
    if (req.method === 'POST' && url.pathname === '/api/h3/setup/configure') {
      if (h3Setup.busy()) return json(res, 409, { error: 'H3_SETUP_BUSY' });
      if (process.env.AIONUI_H3_BUNDLE_ROOT) return json(res, 409, { error: 'H3_ENVIRONMENT_OVERRIDE_ACTIVE' });
      if (h3Store.listActive().length || h3Runner.blocked()) return json(res, 409, { error: 'H3_JOBS_ACTIVE' });
      const payload = (await body(req)) as { bundleRoot?: unknown };
      if (typeof payload.bundleRoot !== 'string' || !path.isAbsolute(payload.bundleRoot.trim()))
        return json(res, 400, { error: 'H3_BUNDLE_ROOT_MUST_BE_ABSOLUTE' });
      if (!fs.existsSync(payload.bundleRoot.trim()) || !fs.statSync(payload.bundleRoot.trim()).isDirectory())
        return json(res, 400, { error: 'H3_BUNDLE_DIRECTORY_NOT_FOUND' });
      const bundleRoot = persistH3BundleRoot(dataDir, payload.bundleRoot.trim());
      h3Runtime.stop();
      h3Runtime.setBundleRoot(bundleRoot);
      return json(res, 200, {
        ready: false,
        install: h3Runtime.installStatus(),
        readiness: h3Runtime.installReadiness(),
      });
    }
    if (req.method === 'GET' && url.pathname === '/api/h3/queue') return json(res, 200, await h3Client.queueStatus());
    if (req.method === 'POST' && url.pathname === '/api/h3/free-memory') {
      if (h3Store.listActive().length || h3Runner.blocked()) return json(res, 409, { error: 'H3_RUNTIME_BUSY' });
      await h3Client.confirmIdle();
      const payload = (await body(req)) as { unloadModels?: boolean };
      await h3Client.freeMemory(payload.unloadModels === true);
      return json(res, 200, { ok: true, unloadModels: payload.unloadModels === true });
    }
    if (req.method === 'POST' && url.pathname === '/api/h3/jobs') {
      if (h3Setup.busy()) return json(res, 409, { error: 'H3_SETUP_BUSY' });
      if (h3Runner.blocked()) return json(res, 409, { error: 'H3_REMOTE_STATE_UNCONFIRMED' });
      const spec = h3GenerationSpecSchema.parse(await body(req));
      const job = await enqueueH3(spec);
      startH3Job(job);
      return json(res, 201, job);
    }
    if (req.method === 'GET' && url.pathname === '/api/h3/versions') return json(res, 200, versionStore.list());
    if (req.method === 'POST' && url.pathname === '/api/h3/versions/compare') {
      const payload = (await body(req)) as { ids?: unknown };
      if (!Array.isArray(payload.ids) || !payload.ids.every((id) => typeof id === 'string'))
        throw new Error('H3_VERSION_COMPARE_INVALID');
      return json(res, 200, versionStore.compare(payload.ids));
    }
    if (req.method === 'POST' && url.pathname === '/api/h3/versions/select') {
      const payload = (await body(req)) as { id?: string; expectedSelectedId?: unknown };
      if (typeof payload.id !== 'string' || !('expectedSelectedId' in payload))
        throw new Error('H3_VERSION_SOURCE_REQUIRED');
      if (payload.expectedSelectedId !== null && typeof payload.expectedSelectedId !== 'string')
        throw new Error('H3_VERSION_SOURCE_REQUIRED');
      return json(res, 200, versionStore.select(payload.id, payload.expectedSelectedId));
    }
    if (req.method === 'POST' && url.pathname === '/api/h3/versions/reject') {
      const payload = (await body(req)) as { id?: string };
      return json(res, 200, versionStore.reject(payload.id ?? ''));
    }
    if (req.method === 'POST' && url.pathname === '/api/h3/versions/undo') {
      const payload = (await body(req)) as { id?: string };
      return json(res, 200, versionStore.undo(payload.id));
    }
    const deriveVersion = /^\/api\/h3\/versions\/([^/]+)\/derive$/.exec(url.pathname);
    if (deriveVersion && req.method === 'POST') {
      if (h3Setup.busy()) return json(res, 409, { error: 'H3_SETUP_BUSY' });
      if (h3Runner.blocked()) return json(res, 409, { error: 'H3_REMOTE_STATE_UNCONFIRMED' });
      const version = versionStore.list().find((item) => item.id === deriveVersion[1]);
      const parentJob = version && h3Store.get(version.jobId);
      if (!version || !parentJob) return json(res, 404, { error: 'H3_VERSION_NOT_FOUND' });
      const patch = (await body(req)) as Partial<{
        prompt: string;
        durationSeconds: number;
        megapixels: number;
        seed: number;
      }>;
      const spec = h3GenerationSpecSchema.parse({ ...parentJob.spec, ...patch });
      const job = await enqueueH3(spec, undefined, version.id);
      startH3Job(job);
      return json(res, 201, job);
    }
    const h3Events = /^\/api\/h3\/jobs\/([^/]+)\/events$/.exec(url.pathname);
    if (h3Events && req.method === 'GET') {
      const found = h3Store.get(h3Events[1]);
      if (!found) return json(res, 404, { error: 'H3_JOB_NOT_FOUND' });
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      const set = h3Subscribers.get(h3Events[1]) ?? new Set<http.ServerResponse>();
      set.add(res);
      h3Subscribers.set(h3Events[1], set);
      const current = h3Store.get(h3Events[1]);
      if (current) res.write(`event: progress\ndata: ${JSON.stringify(current)}\n\n`);
      if (current && !['queued', 'running'].includes(current.status) && !current.remoteUncertain) {
        set.delete(res);
        if (!set.size) h3Subscribers.delete(current.id);
        res.end();
      }
      req.on('close', () => {
        set.delete(res);
        if (!set.size) h3Subscribers.delete(h3Events[1]);
      });
      return;
    }
    const h3Match = /^\/api\/h3\/jobs\/([^/]+)$/.exec(url.pathname);
    if (h3Match && req.method === 'GET') {
      const job = h3Store.get(h3Match[1]);
      return json(res, job ? 200 : 404, job ?? { error: 'H3_JOB_NOT_FOUND' });
    }
    if (h3Match && req.method === 'POST' && url.searchParams.get('action') === 'cancel') {
      const job = await h3Runner.cancel(h3Match[1]);
      publishH3(job);
      pumpH3Jobs();
      return json(res, 200, job);
    }
    if (req.method === 'POST' && url.pathname === '/api/media-jobs') {
      const spec = mediaJobSpecSchema.parse(await body(req));
      if (
        !fs.existsSync(spec.sourcePath) ||
        (spec.outputPath && !safePath(spec.outputPath, path.dirname(spec.sourcePath)))
      )
        throw new Error('MEDIA_PATH_OUTSIDE_SOURCE_DIR');
      const job = runner.enqueue(spec);
      if (job.status === 'queued' && !active.has(job.id))
        active.set(
          job.id,
          runner.run(job.id, publish).finally(() => active.delete(job.id))
        );
      return json(res, 201, job);
    }
    const events = /^\/api\/media-jobs\/([^/]+)\/events$/.exec(url.pathname);
    if (events && req.method === 'GET') {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      const set = subscribers.get(events[1]) ?? new Set<http.ServerResponse>();
      set.add(res);
      subscribers.set(events[1], set);
      const current = store.get(events[1]);
      if (current) res.write(`event: progress\ndata: ${JSON.stringify(current)}\n\n`);
      req.on('close', () => {
        set.delete(res);
        if (!set.size) subscribers.delete(events[1]);
      });
      return;
    }
    const match = /^\/api\/media-jobs\/([^/]+)$/.exec(url.pathname);
    if (match && req.method === 'GET') return json(res, 200, store.get(match[1]) ?? { error: 'MEDIA_JOB_NOT_FOUND' });
    if (match && req.method === 'POST' && url.searchParams.get('action') === 'cancel')
      return json(res, 200, runner.cancel(match[1]));
    const artifactMatch = /^\/api\/h3\/jobs\/([^/]+)\/artifacts\/(\d+)$/.exec(url.pathname);
    if (artifactMatch && req.method === 'GET') {
      const job = h3Store.get(artifactMatch[1]);
      const index = Number(artifactMatch[2]);
      const artifact = job?.artifacts[index];
      if (!job || job.status !== 'succeeded' || !artifact) return json(res, 404, { error: 'H3_ARTIFACT_NOT_FOUND' });
      try {
        const filename = await h3Artifacts.resolve(job.id, index, artifact, () =>
          h3Client.fetchArtifact(artifact, AbortSignal.timeout(30_000))
        );
        serveH3ArtifactFile(req, res, filename, artifact.mimeType);
      } catch {
        console.warn('[h3] historical artifact unavailable', { jobId: job.id, artifactIndex: index });
        json(res, 404, { error: 'H3_ARTIFACT_UNAVAILABLE' });
      }
      return;
    }
    json(res, 404, { error: 'NOT_FOUND' });
  } catch (error) {
    const diagnosis =
      error && typeof error === 'object' && 'diagnosis' in error
        ? (error as { diagnosis?: unknown }).diagnosis
        : undefined;
    json(res, 400, {
      error: error instanceof Error ? error.message : String(error),
      ...(diagnosis ? { diagnosis } : {}),
    });
  } finally {
    finish?.();
  }
});
function notifyListening() {
  // Opening the socket and reading the owner's identity can finish in either order.
  if (process.connected) process.send?.(MEDIA_SERVICE_LISTENING, () => {});
}

server.listen(port, '127.0.0.1', () => {
  console.log(`[media-service] listening on http://127.0.0.1:${port}`);
  if (mediaIdentity || process.env.OPENH3_MEDIA_OWNED_PIPE !== '1') notifyListening();
});
process.on('SIGINT', () => {
  clearInterval(comfyObserverTimer);
  comfyObserver.close();
  clearInterval(comfyContinuationTimer);
  comfyContinuation.close();
  clearInterval(cloudVideoTimer);
  cloudVideoService.close();
  void comfyService.close();
  db?.close();
  server.close();
});
process.on('SIGTERM', () => {
  clearInterval(comfyObserverTimer);
  comfyObserver.close();
  clearInterval(comfyContinuationTimer);
  comfyContinuation.close();
  clearInterval(cloudVideoTimer);
  cloudVideoService.close();
  void comfyService.close();
  db?.close();
  server.close();
});
