import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ComfyInstallPlan } from '@/common/chat/document/creation/comfy';
import { buildH3DownloadPlan } from '@/process/services/runtime/h3DownloadPlan';
import {
  MATLOWAI_CUSTOM_NODE_ARCHIVES,
  matlowaiCompleteOfflineBundle,
} from '@/process/services/runtime/h3OfflineBundle';
import embeddedWorkflows from '@/process/services/runtime/h3EmbeddedWorkflows.json';
import { records, stringValue, type CatalogRecord } from './catalog';
import type { ComfyEnvironmentReport } from '../discovery/environment';
import type { H3SetupTask } from '@/process/services/runtime/H3SetupTask';
import type { H3PortableInstaller } from '@/process/services/runtime/H3PortableInstaller';

export const H3_PORTABLE_INSTALL_EVIDENCE = 'installer:openh3-pinned-h3-portable-v1';
export const H3_PORTABLE_CANDIDATE_ID = 'h3-matlowai-existing-bundle-discovery';

type PortableRuntimeOptions = {
  baseUrl: string;
  busy: () => boolean;
  setup: Pick<H3SetupTask, 'busy' | 'start' | 'wait' | 'pause' | 'status'>;
  readiness: (bundleRoot: string) => ReturnType<H3PortableInstaller['readiness']>;
  activate: (bundleRoot: string) => void;
};

/** Resolve a portable bundle only when the plan matches the pinned runtime layout and recipe. */
export function legacyH3PortableBundle(plan: ComfyInstallPlan, baseUrl: string): string | undefined {
  if (!plan.evidence.includes(H3_PORTABLE_INSTALL_EVIDENCE)) return;
  const samePath = (a: string, b: string) =>
    process.platform === 'win32'
      ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()
      : path.resolve(a) === path.resolve(b);
  const bundle = path.resolve(plan.targetRoot);
  const runtime = path.join(bundle, 'runtime', 'ComfyUI_windows_portable');
  const files = buildH3DownloadPlan().files;
  const models = files.filter((file) => file.relativePath.startsWith('models/'));
  const nodes = [
    { id: 'ComfyUI', version: 'v0.35.0' },
    ...MATLOWAI_CUSTOM_NODE_ARCHIVES.map((node) => ({ id: node.targetDirectory, version: node.revision })),
  ];
  if (
    plan.family !== 'h3' ||
    !path.isAbsolute(plan.targetRoot) ||
    samePath(bundle, path.parse(bundle).root) ||
    !samePath(plan.environment.root, path.join(runtime, 'ComfyUI')) ||
    !samePath(plan.environment.python, path.join(runtime, 'python_embeded', 'python.exe')) ||
    baseUrl !== 'http://127.0.0.1:8188' ||
    plan.environment.baseUrl !== baseUrl ||
    JSON.stringify(plan.environment.launchArgs) !==
      JSON.stringify([
        '--windows-standalone-build',
        '--disable-auto-launch',
        '--models-directory',
        path.join(bundle, 'models'),
      ]) ||
    plan.commands.length !== 0 ||
    plan.components.length !== models.length ||
    !models.every((file) =>
      plan.components.some(
        (component) =>
          samePath(component.path, path.join(bundle, file.relativePath)) &&
          component.sha256 === file.sha256 &&
          component.sizeBytes === file.sizeBytes
      )
    ) ||
    nodes.length !== plan.nodes.length ||
    !nodes.every((node) => plan.nodes.some((entry) => entry.id === node.id && entry.version === node.version)) ||
    !Object.values(embeddedWorkflows).some(
      (encoded) =>
        crypto.createHash('sha256').update(Buffer.from(encoded, 'base64')).digest('hex') === plan.workflowSha256
    )
  )
    throw new Error('COMFY_H3_PORTABLE_PLAN_SCOPE_MISMATCH');
  // The worker also writes archives and extracted files, beyond the component list.
  // Refuse redirects out of the approved bundle through existing junctions/symlinks.
  const scopedPaths = [
    ...files.flatMap((file) => [
      file.relativePath,
      `${file.relativePath}.part`,
      `${file.relativePath}.h3-verified.json`,
    ]),
    'download-sources.json',
    'acceleration',
    'acceleration-download',
    'runtime/.h3-bundle-verified.json',
    'runtime/ComfyUI_windows_portable/python_embeded/python.exe',
    'runtime/ComfyUI_windows_portable/ComfyUI/main.py',
    ...nodes.slice(1).map((node) => `runtime/ComfyUI_windows_portable/ComfyUI/custom_nodes/${node.id}`),
  ];
  for (const relative of scopedPaths) {
    let current = path.join(bundle, relative);
    while (!samePath(current, bundle)) {
      if (fs.lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink())
        throw new Error('COMFY_H3_PORTABLE_PLAN_SCOPE_MISMATCH');
      current = path.dirname(current);
    }
  }
  return bundle;
}

/** Execute only the pinned portable recipe in the directory covered by the approved plan. */
export async function prepareLegacyH3PortableRuntime(
  plan: ComfyInstallPlan,
  signal: AbortSignal,
  onProgress: ((message: string) => void) | undefined,
  options: PortableRuntimeOptions
): Promise<void> {
  const bundle = legacyH3PortableBundle(plan, options.baseUrl);
  if (!bundle) return;
  const assertIdle = () => {
    if (signal.aborted) throw new Error('COMFY_INSTALL_CANCELLED');
    if (options.busy() || options.setup.busy()) throw new Error('H3_RUNTIME_BUSY');
  };
  assertIdle();
  if (options.readiness(bundle) !== 'ready' || plan.repair) {
    const pause = () => {
      void options.setup.pause().catch((): void => undefined);
    };
    options.setup.start(bundle, true);
    signal.addEventListener('abort', pause, { once: true });
    const timer = setInterval(() => {
      const state = options.setup.status();
      onProgress?.(`h3:${state.phase}${state.filename ? `:${state.filename}` : ''}`);
      if (signal.aborted) pause();
    }, 750);
    timer.unref();
    try {
      if (signal.aborted) pause();
      await options.setup.wait();
      if (signal.aborted) throw new Error('COMFY_INSTALL_CANCELLED');
      const state = options.setup.status();
      if (state.phase !== 'installed') throw new Error(state.error ?? `COMFY_H3_INSTALL_${state.phase.toUpperCase()}`);
    } finally {
      clearInterval(timer);
      signal.removeEventListener('abort', pause);
    }
  }
  assertIdle();
  options.activate(bundle);
}

/** Build the exact legacy recipe, including its embedded API export, before authorization. */
export function createLegacyH3InstallPlan(
  bundleRoot: string,
  candidate: CatalogRecord,
  report: ComfyEnvironmentReport,
  baseUrl = 'http://127.0.0.1:8188'
): ComfyInstallPlan {
  if (report.machine.os !== 'win32')
    throw new Error('COMFY_DEVICE_CONDITIONS_INSUFFICIENT:H3_PORTABLE_WINDOWS_REQUIRED');
  const gpu = report.machine.gpus.find((entry) => entry.vendor === 'nvidia');
  if (!gpu?.computeCapability || !gpu.driver)
    throw new Error('COMFY_DETECTION_INCOMPLETE:H3_DRIVER_OR_GPU_ARCHITECTURE');
  if (!['10.0', '10.3', '12.0', '12.1'].includes(gpu.computeCapability))
    throw new Error('COMFY_DEVICE_CONDITIONS_INSUFFICIENT:H3_PINNED_NVFP4_RECIPE_REQUIRES_BLACKWELL');
  if (Number(gpu.driver.split('.')[0]) < 580)
    throw new Error('COMFY_DEVICE_CONDITIONS_INSUFFICIENT:H3_PINNED_CUDA13_DRIVER_580_REQUIRED');
  const manifest = matlowaiCompleteOfflineBundle();
  const relative = 'workflows/lowvram/01_reference_4step_sla_lowvram.api.json';
  const bytes = Buffer.from(embeddedWorkflows[relative], 'base64');
  if (
    crypto.createHash('sha256').update(bytes).digest('hex') !==
    manifest.files.find((file) => file.relativePath === relative)?.sha256
  )
    throw new Error('COMFY_TOOL_NOT_READY:H3_EMBEDDED_WORKFLOW_HASH');
  const runtimeRoot = path.join(bundleRoot, 'runtime', 'ComfyUI_windows_portable');
  const download = buildH3DownloadPlan();
  const components = records(candidate.components).map((component) => {
    const relativePath = stringValue(component.path);
    const file = download.files.find((item) => item.relativePath === relativePath);
    if (!file || file.sha256 !== component.sha256 || file.sizeBytes !== component.sizeBytes)
      throw new Error(`COMFY_TOOL_NOT_READY:H3_COMPONENT_IDENTITY:${relativePath}`);
    return {
      role: stringValue(component.role),
      name: path.basename(relativePath),
      path: path.join(bundleRoot, relativePath),
      version: stringValue(component.revision),
      precision:
        component.role === 'text-encoder' ? 'NVFP4-AWQ' : component.role === 'audio-vae' ? 'FP32' : 'INT8-ConvRot',
      url: file.url,
      sourceUrls: file.urls,
      sha256: file.sha256,
      sizeBytes: file.sizeBytes,
    };
  });
  const weights = components.reduce((sum, item) => sum + item.sizeBytes, 0);
  const available = report.machine.freeMemoryBytes + (gpu.freeMemoryBytes ?? 0);
  if (weights + Math.ceil(weights * 0.15) > available)
    throw new Error(`COMFY_DEVICE_CONDITIONS_INSUFFICIENT:H3_AVAILABLE_RAM_AND_VRAM:${weights}`);
  if (!report.machine.disk) throw new Error('COMFY_DETECTION_INCOMPLETE:FREE_DISK');
  if (download.totalBytes + download.reserveBytes > report.machine.disk.freeBytes)
    throw new Error(`COMFY_DEVICE_CONDITIONS_INSUFFICIENT:FREE_DISK:${download.totalBytes + download.reserveBytes}`);
  return {
    id: `legacy-h3-t2v-${crypto.createHash('sha256').update(bundleRoot).digest('hex').slice(0, 12)}`,
    family: 'h3',
    kind: 'video',
    name: 'H3 INT8 / NVFP4 (t2v)',
    version: manifest.modelRevision,
    quantization: 'INT8 diffusion + NVFP4-AWQ encoder + INT8 video VAE + FP32 audio VAE',
    capabilities: ['text-to-video', 'native-audio'],
    environment: {
      root: path.join(runtimeRoot, 'ComfyUI'),
      python: path.join(runtimeRoot, 'python_embeded', 'python.exe'),
      baseUrl,
      launchArgs: [
        '--windows-standalone-build',
        '--disable-auto-launch',
        '--models-directory',
        path.join(bundleRoot, 'models'),
      ],
    },
    components,
    nodes: [
      { id: 'ComfyUI', version: 'v0.35.0' },
      ...MATLOWAI_CUSTOM_NODE_ARCHIVES.map((node) => ({ id: node.targetDirectory, version: node.revision })),
    ],
    workflowPath: path.join(bundleRoot, relative),
    bindings: {
      prompt: [{ nodeId: '1', input: 'value' }],
      durationSeconds: [{ nodeId: '133', input: 'value' }],
      seed: [{ nodeId: '129', input: 'noise_seed' }],
      megapixels: [{ nodeId: '115', input: 'megapixels' }],
    },
    defaults: { durationSeconds: 4, megapixels: 0.2, seed: 42 },
    targetRoot: bundleRoot,
    downloadBytes: download.totalBytes,
    requiredBytes: download.totalBytes + download.reserveBytes,
    reason: 'Pinned portable runtime, matching fused weights, custom nodes and embedded API workflow',
    evidence: [
      H3_PORTABLE_INSTALL_EVIDENCE,
      'h3-recipe:atomic-legacy-8a8dffaa',
      'kernel-validation:pending-real-smoke',
      `workflow-source-sha256:${crypto.createHash('sha256').update(bytes).digest('hex')}`,
    ],
    workflow: JSON.parse(bytes.toString('utf8')) as ComfyInstallPlan['workflow'],
    workflowSource: bytes.toString('utf8'),
    workflowSha256: crypto.createHash('sha256').update(bytes).digest('hex'),
    commands: [],
    smokeInput: {
      prompt: 'A red ceramic cup on a wooden table in soft daylight, one continuous shot; quiet room tone.',
      durationSeconds: 4,
      seed: 42,
    },
    repair: false,
  };
}
