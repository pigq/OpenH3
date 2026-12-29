import fs from 'node:fs';
import path from 'node:path';
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  cloudVideoConnectionSchema,
  cloudVideoInputSchema,
  H3_CLOUD_LORA_PATH,
  type CloudVideoConnectionInput,
  type CloudVideoConnection,
  type CloudVideoInput,
  type CloudVideoJob,
  type PublicVideoConnection,
  type RemoteVideoJob,
  type VideoAdapter,
} from '@/common/chat/document/creation/cloudVideo';
import { buildVideoForm, createVideoAdapter, validateVideoInput } from './videoAdapters';
import { validateLegacyAccountInput } from './accountMediaBroker';
import { VIDEO_SUBMISSION_LIMIT_MS, VideoSubmissionNotice, withdrawalReason } from './videoSubmission';
import { MANAGED_H3_MODEL_ID } from '@/common/chat/document/creation/creation';
import { accountMediaId, accountMediaDefaultMarkers } from '@/common/chat/document/creation/accountMedia';
import type {
  AccountMediaBroker,
  AccountGeneration,
  BoundMediaTarget,
  MediaKind,
  MediaRuntime,
  MediaTarget,
} from './accountMediaBroker';

type JobConnection = { account: BoundMediaTarget } | { connection: CloudVideoConnection };
type ReadOperation = NonNullable<CloudVideoJob['readIssue']>['operation'];
const READ_OUTAGE_LIMIT_MS = 24 * 60 * 60 * 1000;
type RecordJob = {
  job: CloudVideoJob;
  withdrawalReason?: string;
  readRetry?: { since: number; attempts: number; nextAt?: number };
} & JobConnection;
type AccountScope = { conversationId: string; requestId?: string };
function persistJson(filename: string, value: unknown) {
  const temporary = filename + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temporary, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
    for (let attempt = 0; ; attempt++) {
      try {
        fs.renameSync(temporary, filename);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(code ?? '') || attempt >= 5)
          throw error;
        // A Windows reader may briefly prevent atomic replacement.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 * (attempt + 1));
      }
    }
  } catch (error) {
    try {
      fs.rmSync(temporary, { force: true });
    } catch {
      // Preserve the original write or replacement error.
    }
    throw error;
  }
}
/** Older stores may contain different jobs with UUIDs differing only by case. */
function findSubmission(jobs: RecordJob[], submissionId: string, inScope: (record: RecordJob) => boolean) {
  const key = submissionId.toLowerCase();
  const identity = (record: RecordJob) =>
    record.job.submissionId ?? ('connection' in record ? record.job.requestId : undefined);
  const candidates = jobs.filter((record) => inScope(record) && identity(record)?.toLowerCase() === key);
  if (candidates.length <= 1) return candidates[0];
  const exact = candidates.filter((record) => identity(record) === submissionId);
  if (exact.length === 1) return exact[0];
  throw new Error('CLOUD_VIDEO_SUBMISSION_AMBIGUOUS');
}

function withdraw(record: RecordJob, reason: string) {
  // Keep the identity and original grant. Readers already awaiting authorization
  // hold this very record and must observe its final decision too.
  record.withdrawalReason = reason;
  Object.assign(record.job, { status: 'failed', stage: 'failed', error: reason, submissionUncertain: false });
}
function publicJob(record: RecordJob): CloudVideoJob {
  if ('connection' in record) return { ...record.job };
  if (record.withdrawalReason) throw new VideoSubmissionNotice({ state: 'not_sent', reason: record.withdrawalReason });
  if (record.job.status === 'queued' && record.job.stage === 'submitting')
    throw new VideoSubmissionNotice({
      state: 'checking',
      deadline: Date.parse(record.job.createdAt) + VIDEO_SUBMISSION_LIMIT_MS,
    });
  const { remoteId: _handle, ...job } = record.job;
  return job;
}
type State = {
  connections: CloudVideoConnection[];
  bindings: Record<string, { conversationId: string; connectionId: string; managed?: boolean }>;
  jobs: RecordJob[];
  accountTargets?: Record<string, MediaTarget>;
  accountBindings?: Record<string, MediaTarget & { conversationId: string; kind: MediaKind }>;
};
type Options = {
  root: string;
  adapter?: (connection: CloudVideoConnection) => VideoAdapter;
  accountBroker?: AccountMediaBroker;
  signChallenge?: (challenge: Buffer) => string;
  verifyManagedOutput?: (file: string) => Promise<void>;
};

/** Owns cloud credentials, immutable job connections and durable single-submission identities. */
export class CloudVideoService {
  private state: State;
  private readonly filename: string;
  private readonly active = new Set<string>();
  private readonly playbackKey = randomBytes(32);
  private polling = false;
  private closed = false;
  private recoveryIndexError?: string;
  private readonly pendingWithdrawals = new Map<string, string>();
  private withdrawalBackupDirty = false;
  constructor(private readonly options: Options) {
    fs.mkdirSync(options.root, { recursive: true });
    this.filename = path.join(options.root, 'cloud-video.json');
    this.state = fs.existsSync(this.filename)
      ? (JSON.parse(fs.readFileSync(this.filename, 'utf8')) as State)
      : { connections: [], bindings: {}, jobs: [] };
    this.restoreWithdrawals();
    for (const record of this.state.jobs) {
      const { job } = record;
      if ('account' in record && !record.withdrawalReason && job.status === 'failed') {
        // Recover receipts that earlier versions stopped after a single read
        // failure. Never reopen a provider failure, a revoked grant or a timed-out read.
        if (
          job.remoteId &&
          !job.readIssue &&
          ['CLOUD_VIDEO_HTTP_400', 'CLOUD_VIDEO_HTTP_403', 'CLOUD_VIDEO_HTTP_422', 'CLOUD_VIDEO_REMOTE_LOST'].includes(
            job.error ?? ''
          )
        ) {
          const completed = job.downloadBytes !== undefined;
          job.status = completed ? 'running' : 'queued';
          job.stage = completed ? 'downloading' : 'queued';
          delete job.error;
        }
        // Older builds could overwrite a receipt with a local index/write error.
        // Resume only the authenticated status read using the existing receipt.
        if (
          job.remoteId &&
          job.submissionUncertain &&
          (job.error === 'CLOUD_MEDIA_DEFAULT_INVALID' || job.error === 'CLOUD_VIDEO_SUBMISSION_UNCERTAIN')
        ) {
          job.status = 'queued';
          job.stage = 'queued';
          delete job.error;
          delete job.submissionUncertain;
        } else if (
          !job.remoteId &&
          /^(?:CLOUD_CONFLICT|CLOUD_AUTH_REQUIRED|CLOUD_(?:MEDIA|VIDEO)_HTTP_(?:401|409))$/.test(job.error ?? '')
        ) {
          // Older Core versions used these same codes on both sides of dispatch.
          job.submissionUncertain = true;
        }
      }
      if (
        job.remoteId &&
        job.status === 'failed' &&
        !job.readIssue &&
        !job.submissionUncertain &&
        job.error !== 'CLOUD_VIDEO_GENERATION_FAILED'
      ) {
        const authorization = [
          'CLOUD_CONFLICT',
          'CLOUD_AUTH_REQUIRED',
          'CLOUD_MEDIA_ACCOUNT_CHANGED',
          'CLOUD_VIDEO_HTTP_401',
          'CLOUD_VIDEO_HTTP_403',
        ].includes(job.error ?? '');
        job.readIssue = {
          operation: job.downloadBytes === undefined ? 'status' : 'download',
          reason: authorization ? 'authorization' : 'unavailable',
        };
      }
      if (job.status === 'failed' && job.submissionUncertain && job.stage === 'submitting') job.stage = 'failed';
      if (!job.remoteId && ['queued', 'running'].includes(job.status)) {
        Object.assign(job, {
          status: 'failed',
          stage: 'failed',
          submissionUncertain: true,
          error: 'CLOUD_VIDEO_SUBMISSION_UNCERTAIN',
        });
      }
    }
    this.persist();
  }
  private persist(): void {
    persistJson(this.filename, this.state);
    if (this.pendingWithdrawals.size) {
      this.pendingWithdrawals.clear();
      this.withdrawalBackupDirty = false;
      try {
        fs.rmSync(this.withdrawalFile, { force: true });
      } catch {
        // Proof is scoped to a local reservation ID and ignored once terminal.
        console.warn('CLOUD_VIDEO_WITHDRAWAL_CLEANUP_FAILED');
      }
    }
    this.syncRecoveryIndex();
  }
  private get withdrawalFile() {
    return path.join(this.options.root, 'cloud-video-withdrawals.json');
  }
  private restoreWithdrawals(): void {
    if (!fs.existsSync(this.withdrawalFile)) return;
    try {
      const entries: unknown = JSON.parse(fs.readFileSync(this.withdrawalFile, 'utf8'));
      if (!Array.isArray(entries)) throw new Error();
      const proofs = new Map<string, string>();
      for (const entry of entries) {
        // Earlier versions saved only the exact local reservation IDs.
        if (typeof entry === 'string') proofs.set(entry, 'CLOUD_VIDEO_WITHDRAWN');
        else if (Array.isArray(entry) && entry.length === 2 && typeof entry[0] === 'string')
          proofs.set(entry[0], withdrawalReason.parse(entry[1]));
        else throw new Error();
      }
      for (const [id, reason] of proofs) this.pendingWithdrawals.set(id, reason);
      for (const record of this.state.jobs) {
        const { job } = record;
        const reason = proofs.get(job.id);
        if (reason && 'account' in record && job.status === 'queued' && job.stage === 'submitting' && !job.remoteId)
          withdraw(record, reason);
      }
    } catch {
      // Without proof of a local refusal, retain the normal uncertain-submission protection.
      console.warn('CLOUD_VIDEO_WITHDRAWAL_READ_FAILED');
    }
  }
  private retryWithdrawal(): void {
    if (!this.pendingWithdrawals.size) return;
    try {
      // Flush the latest state, including any jobs accepted since the failed write.
      this.persist();
    } catch {
      if (!this.withdrawalBackupDirty) return;
      try {
        // If only the main file is locked, preserve proof across a restart.
        persistJson(this.withdrawalFile, [...this.pendingWithdrawals]);
        this.withdrawalBackupDirty = false;
      } catch {
        // Both writes will be retried on the next poll or shutdown.
      }
    }
  }
  private syncRecoveryIndex(): void {
    // Derive on startup too: existing durable jobs predate the recovery index.
    const recoverable = [
      ...new Set(
        this.state.jobs
          .filter((record) => 'account' in record && record.job.requestId === record.job.conversationId)
          .map(({ job }) => job.conversationId)
      ),
    ];
    let failure = 'CLOUD_MEDIA_RECOVERY_INDEX_READ_FAILED';
    try {
      const markers = this.preferences();
      if (JSON.stringify(markers.recoverableVideoConversations ?? []) !== JSON.stringify(recoverable)) {
        if (recoverable.length) markers.recoverableVideoConversations = recoverable;
        else delete markers.recoverableVideoConversations;
        failure = 'CLOUD_MEDIA_RECOVERY_INDEX_WRITE_FAILED';
        persistJson(this.preferenceFile, markers);
      }
      this.recoveryIndexError = undefined;
    } catch {
      // This derived index never decides whether a paid task was accepted.
      // Retry on the next commit or poll, without logging account data or inputs.
      if (this.recoveryIndexError !== failure) console.warn(failure);
      this.recoveryIndexError = failure;
    }
  }
  connections(): PublicVideoConnection[] {
    return this.state.connections.map(({ apiKey, ...connection }) => ({ ...connection, hasApiKey: Boolean(apiKey) }));
  }
  get accountBroker() {
    if (!this.options.accountBroker) throw new Error('CLOUD_MEDIA_CORE_UNAVAILABLE');
    return this.options.accountBroker;
  }
  challenge(challenge: Buffer) {
    if (!this.options.signChallenge) throw new Error('CLOUD_MEDIA_CORE_UNAVAILABLE');
    return this.options.signChallenge(challenge);
  }
  private get preferenceFile() {
    return path.join(this.options.root, 'account-defaults.json');
  }
  private preferences(): { image?: string; video?: string; recoverableVideoConversations?: string[] } {
    if (!fs.existsSync(this.preferenceFile)) return {};
    try {
      return accountMediaDefaultMarkers.parse(JSON.parse(fs.readFileSync(this.preferenceFile, 'utf8')));
    } catch {
      throw new Error('CLOUD_MEDIA_DEFAULT_INVALID');
    }
  }
  accountDefaults(): Partial<Record<MediaKind, MediaTarget>> {
    const choices = this.preferences();
    const selected: Partial<Record<MediaKind, MediaTarget>> = {};
    for (const kind of ['image', 'video'] as const) {
      if (choices[kind]) {
        const target = this.state.accountTargets?.[choices[kind]];
        if (!target) throw new Error('CLOUD_MEDIA_DEFAULT_INVALID');
        selected[kind] = target;
      }
    }
    return selected;
  }
  setAccountDefault(kind: MediaKind, target: MediaTarget | null) {
    const selected = this.preferences();
    const prior = selected[kind];
    if (target) {
      const id = randomUUID();
      (this.state.accountTargets ??= {})[id] = { ...target };
      this.persist();
      selected[kind] = id;
    } else delete selected[kind];
    // The reference file is the single preference commit. MCP can read selection
    // presence offline without reading account IDs or existing BYOK credentials.
    persistJson(this.preferenceFile, selected);
    if (prior && this.state.accountTargets) {
      delete this.state.accountTargets[prior];
      this.persist();
    }
  }
  bindAccount(kind: MediaKind, target: MediaTarget, requestId: string, conversationId: string) {
    this.state.accountBindings ??= {};
    const prior = this.state.accountBindings[requestId];
    if (
      this.state.bindings[requestId] ||
      (prior &&
        (prior.conversationId !== conversationId ||
          prior.kind !== kind ||
          prior.accountId !== target.accountId ||
          prior.modelId !== target.modelId))
    )
      throw new Error('CLOUD_VIDEO_SCOPE_MISMATCH');
    this.state.accountBindings[requestId] = { ...target, kind, conversationId };
    this.persist();
  }
  accountSelection(kind: MediaKind, scope: AccountScope): MediaTarget | undefined {
    if (!scope.requestId) return this.accountDefaults()[kind];
    const ref = this.state.accountBindings?.[scope.requestId];
    if (ref && (ref.kind !== kind || ref.conversationId !== scope.conversationId))
      throw new Error('CLOUD_VIDEO_SCOPE_MISMATCH');
    return ref;
  }
  /** Validate an invocation's original opaque selection without replacing it. */
  assertAccountDefaultMarker(kind: MediaKind, scope: AccountScope, expectedDefaultMarker?: string): void {
    if (!scope.requestId && expectedDefaultMarker !== undefined && this.preferences()[kind] !== expectedDefaultMarker)
      throw new Error('CLOUD_MEDIA_SELECTION_CHANGED');
  }
  async resolveAccount(
    kind: MediaKind,
    scope: AccountScope,
    runtime: MediaRuntime,
    expectedDefaultMarker?: string
  ): Promise<BoundMediaTarget> {
    if (runtime.conversationId !== scope.conversationId) throw new Error('CLOUD_VIDEO_SCOPE_MISMATCH');
    this.assertAccountDefaultMarker(kind, scope, expectedDefaultMarker);
    const ref = this.accountSelection(kind, scope);
    if (!ref) throw new Error('CLOUD_MEDIA_NOT_SELECTED');
    await this.accountBroker.verify(runtime);
    const target = await this.accountBroker.resolve(
      { accountId: ref.accountId, modelId: ref.modelId },
      kind,
      scope.conversationId,
      scope.requestId
    );
    this.assertAccountDefaultMarker(kind, scope, expectedDefaultMarker);
    if (ref !== this.accountSelection(kind, scope)) throw new Error('CLOUD_MEDIA_SELECTION_CHANGED');
    return target;
  }
  async submitAccount(
    scope: AccountScope,
    runtime: MediaRuntime,
    submissionId: string,
    input: AccountGeneration,
    expectedTarget?: MediaTarget,
    mediaAdjustments: NonNullable<CloudVideoJob['mediaAdjustments']> = [],
    expectedDefaultMarker?: string
  ) {
    const initialSelection = (() => {
      try {
        return { selected: this.accountSelection('video', scope) };
      } catch (error) {
        if (scope.requestId) throw error;
        return { error };
      }
    })();
    const prior = await this.replayAccount(scope, runtime, submissionId);
    if (prior) return prior;
    if ('error' in initialSelection) throw initialSelection.error;
    const selected = initialSelection.selected;
    const assertDefaultMarker = () => {
      this.assertAccountDefaultMarker('video', scope, expectedDefaultMarker);
      if (selected !== this.accountSelection('video', scope)) throw new Error('CLOUD_MEDIA_SELECTION_CHANGED');
    };
    assertDefaultMarker();
    if (selected !== this.accountSelection('video', scope)) throw new Error('CLOUD_MEDIA_SELECTION_CHANGED');
    if (
      expectedTarget &&
      (!selected || expectedTarget.accountId !== selected.accountId || expectedTarget.modelId !== selected.modelId)
    )
      throw new Error('CLOUD_MEDIA_SELECTION_CHANGED');
    const account = await this.resolveAccount('video', scope, runtime, expectedDefaultMarker);
    if (
      (input.mode || expectedTarget) &&
      (!expectedTarget || expectedTarget.accountId !== account.accountId || expectedTarget.modelId !== account.modelId)
    )
      throw new Error('CLOUD_MEDIA_SELECTION_CHANGED');
    if (!input.mode) validateLegacyAccountInput(input);
    // A concurrent request may have reserved this identity during account resolution.
    const duplicate = this.accountJob(scope, submissionId);
    if (duplicate) return this.authorizedAccountJob(duplicate, scope);
    const [width, height] = input.size?.split('x').map(Number) ?? [];
    const { size, seconds, mode, ratio, options } = input;
    if (mediaAdjustments.some(({ field, used, requested }) => used !== input[field] || used === requested))
      throw new Error('CLOUD_MEDIA_INPUT_INVALID');
    assertDefaultMarker();
    return this.startJob(
      {
        requestId: scope.requestId ?? scope.conversationId,
        submissionId,
        conversationId: scope.conversationId,
        connectionId: 'account-media',
        model: account.modelId,
        width,
        height,
        mediaParameters: { size, seconds, mode, ratio, options },
        mediaAdjustments,
      },
      { account },
      (beforeSend) =>
        this.accountBroker.video(account, input, () => {
          assertDefaultMarker();
          beforeSend();
        })
    );
  }
  /** Read by original submission ID. No path through this method can create a job. */
  async recoverVideo(
    scope: AccountScope,
    runtime: MediaRuntime,
    submissionId: string,
    refresh = false,
    disconnected?: () => boolean
  ) {
    const binding = scope.requestId && this.state.bindings[scope.requestId];
    if (!binding) {
      const job = await this.replayAccount(scope, runtime, submissionId);
      if (!refresh || !job?.readIssue) return job;
      const record = this.jobRecord(job.id, scope.requestId ?? scope.conversationId);
      await this.recheckStopped(record, runtime, () => this.assertAccountJob(record, scope), disconnected);
      return disconnected?.() ? job : publicJob(record);
    }
    if (runtime.conversationId !== scope.conversationId || binding.conversationId !== scope.conversationId)
      throw new Error('CLOUD_VIDEO_SCOPE_MISMATCH');
    await this.accountBroker.verify(runtime);
    const prior = findSubmission(
      this.state.jobs,
      submissionId,
      (record) =>
        'connection' in record &&
        record.job.conversationId === scope.conversationId &&
        record.job.requestId === scope.requestId &&
        record.job.connectionId === binding.connectionId
    );
    if (!prior) return;
    const assertCreation = () =>
      this.accountBroker.assertCreation(
        scope.conversationId,
        scope.requestId,
        'video',
        binding.managed ? 'local' : 'cloud',
        binding.managed ? MANAGED_H3_MODEL_ID : 'cloud-video:' + binding.connectionId
      );
    await assertCreation();
    if (refresh) await this.recheckStopped(prior, runtime, assertCreation, disconnected);
    return publicJob(prior);
  }
  private async recheckStopped(
    record: RecordJob,
    runtime: MediaRuntime,
    assertAccess: () => Promise<void>,
    disconnected?: () => boolean
  ) {
    if (
      record.job.status !== 'failed' ||
      !record.job.readIssue ||
      !['limit', 'unavailable'].includes(record.job.readIssue.reason) ||
      disconnected?.()
    )
      return;
    // Authorize active results before restarting automatic reads. Terminal results
    // still need the same final access check after any download has finished.
    let verified = false;
    const verify = async () => {
      await this.accountBroker.verify(runtime);
      if (disconnected?.()) return;
      await assertAccess();
      verified = true;
    };
    await this.readAccepted(record, { verify, disconnected });
    if (!verified && !disconnected?.()) await verify();
  }
  /** Recover a scoped task using its original account, without reading the catalog or attachments. */
  async replayAccount(
    scope: AccountScope,
    runtime: MediaRuntime,
    submissionId: string
  ): Promise<CloudVideoJob | undefined> {
    if (runtime.conversationId !== scope.conversationId) throw new Error('CLOUD_VIDEO_SCOPE_MISMATCH');
    await this.accountBroker.verify(runtime);
    const prior = this.accountJob(scope, submissionId);
    if (prior) return this.authorizedAccountJob(prior, scope);
  }
  private async authorizedAccountJob(record: RecordJob, scope: AccountScope) {
    await this.assertAccountJob(record, scope);
    return publicJob(record);
  }
  private async assertAccountJob(record: RecordJob, scope: AccountScope) {
    if (!('account' in record)) throw new Error('CLOUD_VIDEO_SCOPE_MISMATCH');
    await this.accountBroker.assertCreation(
      scope.conversationId,
      scope.requestId,
      'video',
      'cloud',
      accountMediaId(record.account.accountId, record.account.modelId)
    );
    await this.accountBroker.assertAccount(record.account);
  }
  private accountJob(scope: AccountScope, submissionId: string): RecordJob | undefined {
    const requestId = scope.requestId ?? scope.conversationId;
    if (scope.requestId && this.state.accountBindings?.[requestId]?.conversationId !== scope.conversationId) return;
    return findSubmission(
      this.state.jobs,
      submissionId,
      (r) => 'account' in r && r.job.conversationId === scope.conversationId && r.job.requestId === requestId
    );
  }
  saveConnection(raw: CloudVideoConnectionInput): PublicVideoConnection {
    const input = cloudVideoConnectionSchema.parse(raw);
    const previous = this.state.connections.find((connection) => connection.id === input.id);
    const baseUrl = input.baseUrl.replace(/\/+$/, '');
    const sameEndpoint = previous?.baseUrl === baseUrl && previous.protocol === input.protocol;
    const apiKey = input.apiKey === undefined && sameEndpoint ? previous.apiKey : (input.apiKey?.trim() ?? '');
    if (input.protocol === 'openai-video' && (!apiKey || !input.model))
      throw new Error('CLOUD_VIDEO_MODEL_KEY_REQUIRED');
    const connection: CloudVideoConnection = {
      ...input,
      id: input.id ?? randomUUID(),
      baseUrl,
      apiKey,
      ...(input.protocol === 'vllm-h3' ? { loraPath: input.loraPath ?? H3_CLOUD_LORA_PATH } : {}),
    };
    this.state.connections = [...this.state.connections.filter((item) => item.id !== connection.id), connection];
    this.persist();
    return this.connections().find((item) => item.id === connection.id)!;
  }
  bind(requestId: string, conversationId: string, connectionId: string, managed = false): void {
    if (this.state.accountBindings?.[requestId]) throw new Error('CLOUD_VIDEO_SCOPE_MISMATCH');
    if (!this.state.connections.some((item) => item.id === connectionId))
      throw new Error('CLOUD_VIDEO_CONNECTION_MISSING');
    const prior = this.state.bindings[requestId];
    if (
      prior &&
      (prior.conversationId !== conversationId ||
        prior.connectionId !== connectionId ||
        Boolean(prior.managed) !== managed)
    )
      throw new Error('CLOUD_VIDEO_SCOPE_MISMATCH');
    this.state.bindings[requestId] = { conversationId, connectionId, ...(managed ? { managed } : {}) };
    this.persist();
  }
  async submit(
    requestId: string,
    raw: CloudVideoInput,
    submissionId = requestId,
    expected?: Pick<CloudVideoConnection, 'protocol' | 'baseUrl'>
  ): Promise<CloudVideoJob> {
    const existing = () =>
      findSubmission(
        this.state.jobs,
        submissionId,
        (record) => 'connection' in record && record.job.requestId === requestId
      );
    const prior = existing();
    if (prior) return { ...prior.job };
    const binding = this.state.bindings[requestId];
    if (!binding) throw new Error('CLOUD_VIDEO_BINDING_REQUIRED');
    if (Boolean(binding.managed) !== Boolean(expected)) throw new Error('CLOUD_VIDEO_SCOPE_MISMATCH');
    const connection = this.state.connections.find((item) => item.id === binding.connectionId);
    if (!connection) throw new Error('CLOUD_VIDEO_CONNECTION_MISSING');
    if (expected && (expected.protocol !== connection.protocol || expected.baseUrl !== connection.baseUrl))
      throw new Error('CREATION_CLOUD_CONNECTION_CHANGED');
    const input = cloudVideoInputSchema.parse(raw);
    validateVideoInput(connection, input);
    // Validate every local upload before reserving the submission identity.
    if (!this.options.adapter) await buildVideoForm(connection, input);
    const duplicate = existing();
    if (duplicate) return { ...duplicate.job };
    const snapshot = { ...connection };
    return this.startJob(
      {
        requestId,
        submissionId,
        conversationId: binding.conversationId,
        connectionId: binding.connectionId,
        model: connection.model || connection.name,
        aspectRatio: input.aspectRatio,
        width: input.width,
        height: input.height,
      },
      { connection: snapshot },
      () => (this.options.adapter ?? createVideoAdapter)(snapshot).submit(input)
    );
  }
  private saveReceipt(job: CloudVideoJob, remote: RemoteVideoJob) {
    delete job.submissionUncertain;
    delete job.error;
    job.remoteId = remote.id;
    job.status = remote.status === 'failed' ? 'failed' : remote.status === 'queued' ? 'queued' : 'running';
    job.stage =
      remote.status === 'completed'
        ? 'downloading'
        : remote.status === 'failed'
          ? 'failed'
          : remote.status === 'queued'
            ? 'queued'
            : 'generating';
    job.progressKnown = remote.progress !== undefined;
    job.progress = remote.progress ?? 0;
    job.lastCheckedAt = job.updatedAt = new Date().toISOString();
    if (remote.status === 'failed') job.error = 'CLOUD_VIDEO_GENERATION_FAILED';
    // A storage failure after acceptance must retain the remote receipt in
    // memory for replay/polling, while the durable reservation prevents rebilling.
    this.persist();
  }
  private async submitBeforeDeadline(job: CloudVideoJob, submit: (beforeSend: () => void) => Promise<RemoteVideoJob>) {
    const deadline = Date.parse(job.createdAt) + VIDEO_SUBMISSION_LIMIT_MS;
    let dispatched = false;
    let expired = false;
    const timeout = () => new Error('CLOUD_VIDEO_SUBMISSION_TIMEOUT');
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => {
          expired = true;
          reject(timeout());
        },
        Math.max(0, deadline - Date.now())
      );
    });
    let request: Promise<RemoteVideoJob> | undefined;
    try {
      // A timeout cannot cancel a late continuation. Fence the actual write too.
      request = submit(() => {
        if (expired || Date.now() >= deadline) throw timeout();
        dispatched = true;
      });
      return await Promise.race([limit, request]);
    } catch (error) {
      if (dispatched) {
        if (expired && request) {
          // The caller stops waiting at the deadline. A real receipt can still
          // resolve that same uncertain job while this service owns the store.
          void request.then(
            (receipt) => {
              if (this.closed || !job.submissionUncertain || job.remoteId) return;
              try {
                this.saveReceipt(job, receipt);
              } catch {
                console.warn('CLOUD_VIDEO_RECEIPT_WRITE_FAILED');
              }
            },
            () => {
              /* A lost receipt remains uncertain. */
            }
          );
        }
        throw error;
      }
      // Validation, Core bootstrap and handshake failures before the write
      // fence are as definitive as a local selection refusal.
      const reason =
        withdrawalReason.safeParse(error instanceof Error ? error.message : undefined).data ?? 'CLOUD_VIDEO_WITHDRAWN';
      throw new VideoSubmissionNotice({ state: 'not_sent', reason });
    } finally {
      clearTimeout(timer);
    }
  }
  private async startJob(
    identity: Pick<
      CloudVideoJob,
      | 'requestId'
      | 'submissionId'
      | 'conversationId'
      | 'connectionId'
      | 'model'
      | 'width'
      | 'height'
      | 'aspectRatio'
      | 'mediaParameters'
      | 'mediaAdjustments'
    >,
    route: JobConnection,
    submit: (beforeSend: () => void) => Promise<RemoteVideoJob>
  ) {
    // Scope mismatches must never expose the other job or pay again under its UUID.
    const key = identity.submissionId?.toLowerCase();
    if (key && this.state.jobs.some(({ job }) => (job.submissionId ?? job.requestId).toLowerCase() === key))
      throw new Error('CLOUD_VIDEO_SCOPE_MISMATCH');
    const job: CloudVideoJob = {
      ...identity,
      id: randomUUID(),
      status: 'queued',
      progress: 0,
      progressKnown: false,
      stage: 'submitting',
      createdAt: new Date().toISOString(),
    };
    const record: RecordJob = { job, ...route };
    this.state.jobs.push(record);
    try {
      this.persist();
    } catch (error) {
      // No upstream work is allowed until its identity is durably reserved.
      this.state.jobs.splice(this.state.jobs.indexOf(record), 1);
      throw error;
    }
    this.active.add(job.id);
    try {
      let remote: RemoteVideoJob;
      try {
        remote = 'account' in record ? await this.submitBeforeDeadline(job, submit) : await submit(() => {});
      } catch (error) {
        if (error instanceof VideoSubmissionNotice && error.details.state === 'not_sent') {
          const { reason } = error.details;
          withdraw(record, reason);
          try {
            this.persist();
          } catch {
            this.pendingWithdrawals.set(job.id, reason);
            this.withdrawalBackupDirty = true;
            console.warn('CLOUD_VIDEO_WITHDRAWAL_WRITE_FAILED');
            this.retryWithdrawal();
            if (this.withdrawalBackupDirty) console.warn('CLOUD_VIDEO_WITHDRAWAL_BACKUP_FAILED');
          }
          throw error;
        }
        // Older Core builds used 401 and 409 even after the supplier received
        // the POST. A verified pre-dispatch refusal is handled above.
        const status = (error as { status?: number } | undefined)?.status;
        Object.assign(job, {
          status: 'failed',
          stage: 'failed',
          submissionUncertain: !status || status >= 500 || ('account' in record && (status === 401 || status === 409)),
          error:
            'account' in record && error instanceof Error && /^CLOUD_[A-Z0-9_]+$/.test(error.message)
              ? error.message
              : status
                ? `CLOUD_VIDEO_HTTP_${status}`
                : 'CLOUD_VIDEO_SUBMISSION_UNCERTAIN',
        });
        this.persist();
        return publicJob(record);
      }
      this.saveReceipt(job, remote);
    } finally {
      this.active.delete(job.id);
    }
    return publicJob(record);
  }
  private adapter(record: RecordJob): Pick<VideoAdapter, 'retrieve' | 'download'> {
    if ('account' in record)
      return {
        retrieve: (id) => this.accountBroker.status(record.account, id),
        download: (id) => this.accountBroker.download(record.account, id),
      };
    return (this.options.adapter ?? createVideoAdapter)(record.connection);
  }
  job(id: string, scope: string): CloudVideoJob {
    return publicJob(this.jobRecord(id, scope));
  }
  private jobRecord(id: string, scope: string) {
    const record = this.state.jobs.find((item) => item.job.id === id);
    if (!record) throw new Error('CLOUD_VIDEO_JOB_MISSING');
    if (scope !== record.job.conversationId && scope !== record.job.requestId)
      throw new Error('CLOUD_VIDEO_SCOPE_MISMATCH');
    return record;
  }
  async authorizeJobRead(
    id: string,
    scope: string,
    uiAuthorized: boolean,
    runtime: MediaRuntime,
    playbackToken?: string
  ) {
    const record = this.jobRecord(id, scope);
    if ('connection' in record) return undefined;
    const token = createHmac('sha256', this.playbackKey)
      .update(JSON.stringify([id, record.job.conversationId, record.account.binding]))
      .digest('hex');
    if (playbackToken !== undefined) {
      if (!/^[a-f0-9]{64}$/.test(playbackToken) || !timingSafeEqual(Buffer.from(playbackToken), Buffer.from(token)))
        throw new Error('CLOUD_MEDIA_PLAYBACK_UNAUTHORIZED');
    } else if (!uiAuthorized) {
      if (!runtime.token) throw new Error('CLOUD_MEDIA_RUNTIME_REQUIRED');
      if (record.job.conversationId !== runtime.conversationId) throw new Error('CLOUD_VIDEO_SCOPE_MISMATCH');
      await this.accountBroker.verify(runtime);
    }
    await this.accountBroker.assertAccount(record.account);
    return uiAuthorized && record.job.status === 'succeeded' ? token : undefined;
  }
  artifact(id: string, scope: string): string {
    if (this.job(id, scope).status !== 'succeeded') throw new Error('CLOUD_VIDEO_NOT_COMPLETE');
    return path.join(this.options.root, `${id}.mp4`);
  }
  private async download(record: RecordJob, once: boolean): Promise<void> {
    // A one-off read must not re-enable automatic checks if the app exits mid-transfer.
    if (once) this.stopReading(record, 'download', 'unavailable', 'CLOUD_VIDEO_DOWNLOAD_PAUSED');
    else {
      record.job.status = 'running';
      record.job.stage = 'downloading';
    }
    record.job.downloadBytes = 0;
    record.job.downloadTotalBytes = undefined;
    record.job.updatedAt = new Date().toISOString();
    this.persist();
    const response = await this.adapter(record).download(record.job.remoteId!);
    if (!response.ok || !response.body) throw new Error('CLOUD_VIDEO_DOWNLOAD_FAILED');
    const total = Number(response.headers.get('content-length'));
    if (Number.isSafeInteger(total) && total > 0) record.job.downloadTotalBytes = total;
    const temp = path.join(this.options.root, `${record.job.id}.part`);
    const target = path.join(this.options.root, `${record.job.id}.mp4`);
    const fd = fs.openSync(temp, 'w');
    let size = 0;
    let header = Buffer.alloc(0);
    const reader = response.body.getReader();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.byteLength;
        record.job.downloadBytes = size;
        record.job.updatedAt = new Date().toISOString();
        if (size > 1024 * 1024 * 1024) throw new Error('CLOUD_VIDEO_OUTPUT_TOO_LARGE');
        if (header.length < 12) header = Buffer.concat([header, Buffer.from(value)]).subarray(0, 12);
        fs.writeSync(fd, value);
      }
      if (size < 12 || header.toString('ascii', 4, 8) !== 'ftyp') throw new Error('CLOUD_VIDEO_INVALID_MP4');
    } catch (error) {
      await reader.cancel().catch((): undefined => undefined);
      fs.closeSync(fd);
      fs.rmSync(temp, { force: true });
      throw error;
    }
    fs.closeSync(fd);
    if (this.state.bindings[record.job.requestId]?.managed && this.options.verifyManagedOutput) {
      try {
        await this.options.verifyManagedOutput(temp);
      } catch {
        fs.rmSync(temp, { force: true });
        throw new Error('CLOUD_VIDEO_OUTPUT_VERIFICATION_FAILED');
      }
    }
    fs.renameSync(temp, target);
  }
  /** Advance an accepted job using only its original receipt and binding. */
  private async readAccepted(
    record: RecordJob,
    check?: { verify: () => Promise<void>; disconnected?: () => boolean }
  ): Promise<void> {
    const { job } = record;
    const once = !!check;
    const disconnected = check?.disconnected;
    if (!job.remoteId || this.closed || this.active.has(job.id)) return;
    const operation = job.readIssue?.operation ?? (job.stage === 'downloading' ? 'download' : 'status');
    const retry = record.readRetry;
    if (!once && retry && Date.now() - retry.since >= READ_OUTAGE_LIMIT_MS) {
      this.stopReading(record, operation, 'limit', 'CLOUD_VIDEO_READ_LIMIT');
      this.persist();
      return;
    }
    if (retry?.nextAt && Date.now() < retry.nextAt) return;
    this.active.add(job.id);
    try {
      if (operation === 'status') {
        let remote: RemoteVideoJob;
        try {
          remote = await this.adapter(record).retrieve(job.remoteId);
          if (remote.id !== job.remoteId) throw new Error('CLOUD_VIDEO_REMOTE_ID_MISMATCH');
        } catch (error) {
          if (!disconnected?.()) await this.readFailure(record, 'status', error, once);
          return;
        }
        // A cancelled one-off lookup must not restart polling or start a download.
        // Keep a confirmed completion so a later check can read the content directly.
        if (disconnected?.() && remote.status !== 'failed') {
          if (remote.status === 'completed')
            this.stopReading(record, 'download', 'unavailable', 'CLOUD_VIDEO_DOWNLOAD_PAUSED');
          return;
        }
        if (check && (remote.status === 'queued' || remote.status === 'in_progress')) {
          // Leave the durable receipt paused and locked while the final grant is in flight.
          await check.verify();
          if (disconnected?.() || this.closed) return;
        }
        delete record.readRetry;
        delete job.readIssue;
        delete job.error;
        job.progressKnown = remote.progress !== undefined;
        job.progress = remote.progress ?? 0;
        job.lastCheckedAt = job.updatedAt = new Date().toISOString();
        if (remote.status === 'failed') {
          job.status = 'failed';
          job.stage = 'failed';
          job.error = 'CLOUD_VIDEO_GENERATION_FAILED';
          return;
        }
        if (remote.status !== 'completed') {
          job.status = remote.status === 'queued' ? 'queued' : 'running';
          job.stage = remote.status === 'queued' ? 'queued' : 'generating';
          return;
        }
      }
      // Persist the confirmed completion before any transfer. A retry or
      // restart after this point must never depend on another status GET.
      try {
        await this.download(record, once);
      } catch (error) {
        await this.readFailure(record, 'download', error, once);
        return;
      }
      delete record.readRetry;
      delete job.readIssue;
      delete job.error;
      job.status = 'succeeded';
      job.stage = 'completed';
      job.progressKnown = true;
      job.progress = 100;
    } finally {
      this.active.delete(job.id);
      if (!this.closed) this.persist();
    }
  }

  private stopReading(
    record: RecordJob,
    operation: ReadOperation,
    reason: 'authorization' | 'limit' | 'unavailable',
    code: string
  ) {
    const { job } = record;
    job.status = 'failed';
    job.stage = 'failed';
    job.error = code;
    job.readIssue = { operation, reason };
    job.updatedAt = new Date().toISOString();
    delete record.readRetry;
  }

  private async readFailure(record: RecordJob, operation: ReadOperation, error: unknown, once: boolean) {
    const { job } = record;
    const status = (error as { status?: number } | undefined)?.status;
    const code = error instanceof Error ? error.message : '';
    if ('account' in record) {
      // A supplier 401 becomes CLOUD_POLICY even when Core confirms that the
      // account is valid. Only the original grant can establish loss of access.
      try {
        await this.accountBroker.assertAccount(record.account);
      } catch (check) {
        if (
          check instanceof Error &&
          ['CLOUD_AUTH_REQUIRED', 'CLOUD_CONFLICT', 'CLOUD_MEDIA_ACCOUNT_CHANGED'].includes(check.message)
        ) {
          this.stopReading(record, operation, 'authorization', code === 'CLOUD_CONFLICT' ? code : check.message);
          return;
        }
        // A temporarily unreachable Core does not prove revocation.
      }
    } else if (status === 401 || status === 403) {
      this.stopReading(record, operation, 'authorization', `CLOUD_VIDEO_HTTP_${status}`);
      return;
    } else if (code === 'CLOUD_VIDEO_REMOTE_LOST' && operation === 'status') {
      this.stopReading(record, operation, 'unavailable', 'CLOUD_VIDEO_REMOTE_LOST');
      return;
    }
    if (
      ['CLOUD_VIDEO_INVALID_MP4', 'CLOUD_VIDEO_OUTPUT_TOO_LARGE', 'CLOUD_VIDEO_OUTPUT_VERIFICATION_FAILED'].includes(
        code
      )
    ) {
      this.stopReading(record, operation, 'unavailable', code);
      return;
    }
    const now = Date.now();
    const retry = record.readRetry ?? { since: now, attempts: 0 };
    if (once) {
      this.stopReading(
        record,
        operation,
        'unavailable',
        operation === 'download' ? 'CLOUD_VIDEO_DOWNLOAD_PAUSED' : 'CLOUD_VIDEO_STATUS_PAUSED'
      );
      return;
    }
    if (now - retry.since >= READ_OUTAGE_LIMIT_MS) {
      this.stopReading(record, operation, 'limit', 'CLOUD_VIDEO_READ_LIMIT');
      return;
    }
    // The first retry uses the next regular service tick. Further failures
    // back off across process restarts, with a five-minute ceiling.
    retry.attempts++;
    if (retry.attempts > 1) retry.nextAt = now + Math.min(300_000, 2500 * 2 ** Math.min(retry.attempts - 1, 7));
    record.readRetry = retry;
    job.readIssue = { operation, reason: 'retrying' };
    job.error = operation === 'download' ? 'CLOUD_VIDEO_DOWNLOAD_RETRYING' : 'CLOUD_VIDEO_CONNECTION_RETRYING';
    job.updatedAt = new Date(now).toISOString();
  }

  async poll(): Promise<void> {
    if (this.polling || this.closed) return;
    this.polling = true;
    try {
      this.retryWithdrawal();
      this.syncRecoveryIndex();
      for (const record of this.state.jobs) {
        if (['queued', 'running'].includes(record.job.status)) await this.readAccepted(record);
      }
    } finally {
      this.polling = false;
    }
  }
  updateIdle(): boolean {
    // Remote work survives a client update; only local requests/downloads need to drain.
    return !this.polling && !this.active.size;
  }
  close(): void {
    this.retryWithdrawal();
    this.closed = true;
  }
}
