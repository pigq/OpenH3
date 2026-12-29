import type { TMessage } from '@/common/chat/chatLib';
import type {
  ComfyGenerationJob,
  ComfyInstallPreparation,
  ComfyOperation,
} from '@/common/chat/document/creation/comfy';
import { creationOperationIds, h3ToolJobIds, toolResultRecords } from '@/common/chat/document/creation/toolResults';
import type { H3Job } from '@/common/chat/document/h3Job';
import type { CreationOperation } from '@/common/chat/document/creation/operation';
import type { CloudVideoJob } from '@/common/chat/document/creation/cloudVideo';
import {
  comfyJobRatio,
  ratioFromAspect,
  ratioFromSize,
} from '@/renderer/pages/conversation/runtime/GenerationCard/generationRatio';
import { useSyncExternalStore } from 'react';
import { isManagedQuestionTool } from '../platforms/aionrs/managedQuestions';
import { agentErrorDisplayCode } from '@/renderer/components/settings/SettingsModal/CloudAccount/History/agentErrorPresentation';
import {
  managedDiagnostic,
  type ManagedReason,
} from '@/renderer/components/settings/SettingsModal/CloudAccount/History/managedDiagnostic';

export type WorkStatus = 'pending' | 'running' | 'completed' | 'failed' | 'interrupted' | 'waiting' | 'cancelled';
export type WorkKind = 'plan' | 'task' | 'subagent' | 'background' | 'workflow' | 'install' | 'generation';
/** Localized summary used when an agent only reports a tool identifier. */
export type WorkSummaryKey =
  | 'checkEnvironment'
  | 'confirmModel'
  | 'installModel'
  | 'generateVideo'
  | 'generateMedia'
  | 'waitForGeneration';
export type WorkTask = {
  id: string;
  title: string;
  summaryKey?: WorkSummaryKey;
  kind: WorkKind;
  status: WorkStatus;
  /** Retained for inspection, excluded from the current turn's overview. */
  historical?: boolean;
  detail?: string;
  children?: WorkTask[];
  operationId?: string;
  preparing?: boolean;
  diagnosis?: 'deviceInsufficient' | 'detectionIncomplete';
  generationWarning?: 'disconnected' | 'remoteUncertain';
  /** 0-100, present only while the backend reports real progress for an active generation. */
  progress?: number;
  /** Requested output width / height, present when the job recorded a size. */
  ratio?: number;
};
export type WorkSnapshot = {
  tasks: WorkTask[];
  isProcessing: boolean;
  pendingConfirmations: number;
  /** Classification only; raw error diagnostics stay in the message details. */
  failure?: { tipId: string; code?: string; managedReason?: ManagedReason };
};
export type WorkRuntime = {
  isProcessing: boolean;
  pendingConfirmations: number;
  hydrated: boolean;
  activeTurnId?: string | null;
};
/** Spreads a numeric field only when it has a value, so tasks without it stay unchanged. */
const withValue = <K extends string>(key: K, value: number | undefined): Partial<Record<K, number>> =>
  value === undefined ? {} : ({ [key]: value } as Record<K, number>);
const EMPTY: WorkSnapshot = { tasks: [], isProcessing: false, pendingConfirmations: 0 };
const snapshots = new Map<string, WorkSnapshot>();
const listeners = new Set<() => void>();

/** Publishes only display state; the durable source remains the persisted conversation messages. */
export function publishWorkProgress(conversationId: string, snapshot: WorkSnapshot): void {
  snapshots.set(conversationId, snapshot);
  if (snapshots.size > 100) {
    const oldest = snapshots.keys().next().value;
    if (oldest) snapshots.delete(oldest);
  }
  for (const listener of listeners) listener();
}
export function useWorkProgress(conversationId?: string | null): WorkSnapshot {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => (conversationId ? (snapshots.get(conversationId) ?? EMPTY) : EMPTY),
    () => EMPTY
  );
}
export function resetWorkProgressForTest(): void {
  snapshots.clear();
  for (const listener of listeners) listener();
}
const uuid = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value);
export function workComfyIds(messages: TMessage[]): { operations: string[]; jobs: string[] } {
  const records = messages.flatMap(toolResultRecords);
  return {
    operations: [...new Set(records.map((item) => item.comfyOperationId).filter(uuid))],
    jobs: [...new Set(records.map((item) => item.comfyJobId).filter(uuid))],
  };
}
/** Tool snapshots only signal changes. Playback and status always come from the scoped job API. */
export function workCloudVideoResults(messages: TMessage[], conversationId?: string) {
  const results = new Map<string, string | undefined>();
  const collect = (output: { type: string; content: unknown }, callId?: string) => {
    for (const { cloudVideoJobId: id, job } of toolResultRecords(output)) {
      if (!uuid(id)) continue;
      if (!results.has(id)) results.set(id, undefined);
      if (!callId) continue;
      const receipt = job as Partial<CloudVideoJob> | undefined;
      if (receipt?.id === id && receipt.conversationId === conversationId && typeof receipt.status === 'string')
        results.set(id, JSON.stringify([callId, receipt.updatedAt, receipt.status, receipt.readIssue?.reason]));
    }
  };
  for (const message of messages) {
    if (!conversationId) collect(message);
    else if (message.conversation_id !== conversationId) continue;
    else if (message.type === 'tool_call') {
      const { content } = message;
      collect(message, content.status === 'completed' ? content.call_id || message.id : undefined);
    } else if (message.type === 'acp_tool_call') {
      const { update } = message.content;
      collect(message, update?.status === 'completed' ? update.tool_call_id || message.id : undefined);
    } else if (message.type === 'tool_group') {
      for (const entry of message.content)
        if (entry.status === 'Success')
          collect({ type: message.type, content: entry.result_display }, entry.call_id || message.id);
    }
  }
  return results;
}
export function workCloudVideoIds(messages: TMessage[]): string[] {
  return [...workCloudVideoResults(messages).keys()];
}

function status(value: string | undefined): WorkStatus {
  if (['completed', 'Success', 'succeeded'].includes(value ?? '')) return 'completed';
  if (['error', 'Error', 'failed'].includes(value ?? '')) return 'failed';
  if (['cancelled', 'canceled', 'Canceled'].includes(value ?? '')) return 'cancelled';
  if (['Confirming', 'awaiting-consent'].includes(value ?? '')) return 'waiting';
  if (['running', 'in_progress', 'Executing'].includes(value ?? '')) return 'running';
  return 'pending';
}
function kind(name: string, description: string, input: Record<string, unknown>): WorkKind {
  if (/workflow/i.test(name)) return 'workflow';
  if (/^(Task|Agent)$|spawn_agent|delegate/i.test(name) || description.includes(' · subagent ')) return 'subagent';
  if (
    /bash|exec|shell|terminal/i.test(name) ||
    description.includes(' · bg task ') ||
    input.run_in_background ||
    input.type === 'commandExecution' ||
    detachedExec(input)
  )
    return 'background';
  return 'task';
}
const text = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);
// Same provenance predicate as core session_agent::is_detached_exec_call. The
// codex adapter passes the entire commandExecution item through as tool input.
const detachedExec = (input: Record<string, unknown>): boolean =>
  typeof input.source === 'string' && input.source.startsWith('unifiedExec');
function aggregateStatus(children: WorkTask[]): WorkStatus {
  for (const candidate of ['failed', 'waiting', 'running', 'interrupted', 'pending', 'cancelled'] as const) {
    if (children.some((child) => child.status === candidate)) return candidate;
  }
  return 'completed';
}

const normalizedToolName = (name: string): string =>
  name
    .trim()
    .toLowerCase()
    .replace(/^aionui_/, 'openh3_');

/**
 * Tool identifiers are useful for diagnostics but are not a user-facing plan.
 * Keep this mapping at the projection boundary so all backends (native and ACP)
 * get the same summaries without requiring every agent to emit a Plan event.
 */
function summaryKeyForTool(name: string): WorkSummaryKey | undefined {
  const normalized = normalizedToolName(name);
  if (/openh3_(?:comfy_)?environment$/.test(normalized)) return 'checkEnvironment';
  if (/openh3_(?:comfy_)?profiles?$/.test(normalized) || normalized === 'openh3_comfy_revalidate')
    return 'confirmModel';
  if (/openh3_(?:comfy_)?install(?:_model)?$/.test(normalized) || normalized === 'openh3_h3_install_video_model')
    return 'installModel';
  if (
    /openh3_(?:h3|video)_generate_video$/.test(normalized) ||
    normalized === 'openh3_video_process' ||
    normalized === 'openh3_comfy_generate'
  )
    return normalized === 'openh3_comfy_generate' ? 'generateMedia' : 'generateVideo';
  if (/openh3_(?:h3_|video_|comfy_)?job_status$/.test(normalized)) return 'waitForGeneration';
  if (/openh3_h3_(?:runtime|free_memory)(?:_status)?$/.test(normalized)) return 'checkEnvironment';
  if (/openh3_h3_(?:queue|acceleration)_status$/.test(normalized)) return 'confirmModel';
  if (normalized === 'openh3_image_generation') return 'generateMedia';
  return undefined;
}

const looksLikeToolIdentifier = (value: string, name: string): boolean => {
  const candidate = value.trim();
  if (!candidate || candidate === name.trim()) return true;
  return /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)+$/i.test(candidate);
};

function resolveToolSummary(
  name: string,
  description: string | undefined,
  input: Record<string, unknown>
): Pick<WorkTask, 'title' | 'summaryKey'> {
  const summaryKey =
    summaryKeyForTool(name) === 'generateMedia' &&
    (input.kind === 'video' || input.mediaType === 'video' || input.media_type === 'video')
      ? 'generateVideo'
      : summaryKeyForTool(name);
  if (summaryKey) return { title: '', summaryKey };
  const candidate = description?.trim() || text(input.description)?.trim();
  return candidate && !looksLikeToolIdentifier(candidate, name) ? { title: candidate } : { title: '' };
}

/** A deterministic projection of existing persisted tool/plan records, never a second execution queue. */
export function projectWorkProgress(
  messages: TMessage[],
  runtime: WorkRuntime,
  operations: ComfyOperation[] = [],
  jobs: ComfyGenerationJob[] = [],
  unavailableIds: string[] = [],
  preparations: ComfyInstallPreparation[] = [],
  h3Activity: {
    jobs: H3Job[];
    unavailable: string[];
    operations?: CreationOperation[];
    unavailableOperations?: string[];
  } = { jobs: [], unavailable: [] },
  cloudActivity: { jobs: CloudVideoJob[]; unavailable: string[] } = { jobs: [], unavailable: [] }
): WorkSnapshot {
  const tasks = new Map<string, WorkTask>();
  const lastUser = messages.findLastIndex((message) => message.position === 'right');
  const currentMessages = lastUser < 0 ? messages : messages.slice(lastUser + 1);
  const latestReply = currentMessages.findLast(
    (message) =>
      !message.hidden && (message.type === 'text' || (message.type === 'tips' && message.content.type === 'error'))
  );
  const diagnostic = latestReply?.type === 'tips' ? managedDiagnostic(latestReply) : undefined;
  const failureCode = latestReply?.type === 'tips' ? agentErrorDisplayCode(latestReply, diagnostic) : undefined;
  const managedReason = diagnostic?.reason;
  const currentRefs = new Set<string>();
  if (lastUser >= 0) {
    const comfy = workComfyIds(currentMessages);
    for (const id of [
      ...comfy.jobs,
      ...comfy.operations,
      ...h3ToolJobIds(currentMessages),
      ...workCloudVideoIds(currentMessages),
      ...creationOperationIds(currentMessages),
    ])
      currentRefs.add(id);
    for (const operation of h3Activity.operations ?? []) {
      if (!currentRefs.has(operation.id)) continue;
      if (operation.jobId) currentRefs.add(operation.jobId);
      if (operation.cloudJobId) currentRefs.add(operation.cloudJobId);
    }
  }
  // Durable activities can be discovered before the tool writes its result, or
  // after restarting the app. Prefer a message reference to a timestamp. Live
  // backend work can outlast the assistant turn that submitted it.
  const history = (id: string, referenced: boolean, at: string | undefined, live: boolean) =>
    lastUser >= 0 &&
    !live &&
    !currentRefs.has(id) &&
    (referenced || (at !== undefined && Date.parse(at) < (messages[lastUser].created_at ?? 0)))
      ? { historical: true }
      : {};
  const latestPlan = messages.findLast((message) => message.type === 'plan');
  const stale = (value: WorkStatus): WorkStatus => {
    if (value !== 'running') return value;
    if (runtime.pendingConfirmations > 0) return 'waiting';
    return runtime.hydrated && !runtime.isProcessing ? 'interrupted' : value;
  };
  if (
    latestPlan?.type === 'plan' &&
    (latestPlan.content.entries.length > 1 || latestPlan.content.entries.some((entry) => entry.status !== 'completed'))
  ) {
    const entries = latestPlan.content.entries;
    const belongsToOlderTurn =
      messages.indexOf(latestPlan) < lastUser ||
      Boolean(
        latestPlan.content.turn_id && runtime.activeTurnId && latestPlan.content.turn_id !== runtime.activeTurnId
      );
    const following = messages.slice(messages.indexOf(latestPlan) + 1);
    const nextUser = following.findIndex((message) => message.position === 'right');
    const failed = (nextUser < 0 ? following : following.slice(0, nextUser)).some(
      (message) => message.type === 'tips' && message.content.type === 'error'
    );
    const unfinishedStatus = failed ? 'failed' : belongsToOlderTurn ? 'interrupted' : stale('running');
    tasks.set('plan', {
      id: `plan:${latestPlan.id}`,
      title: '',
      kind: 'plan',
      status: entries.every((entry) => entry.status === 'completed') ? 'completed' : unfinishedStatus,
      ...(belongsToOlderTurn && { historical: true }),
      children: entries.map((entry, index) => ({
        id: `plan:${index}`,
        title: entry.content,
        kind: 'task',
        status: entry.status === 'pending' ? 'pending' : entry.status === 'completed' ? 'completed' : unfinishedStatus,
      })),
    });
  }
  const ids = workComfyIds(messages);
  const creationIds = creationOperationIds(messages);
  const creationOperations = (h3Activity.operations ?? []).filter((operation) => creationIds.includes(operation.id));
  const h3Ids = [
    ...new Set([...h3ToolJobIds(messages), ...creationOperations.map((operation) => operation.jobId).filter(uuid)]),
  ];
  const recentTools = currentMessages.filter(
    (message) => (message.type === 'tool_call' || message.type === 'acp_tool_call') && !isManagedQuestionTool(message)
  );
  for (const [index, message] of messages.entries()) {
    if (message.type === 'tool_group') {
      const entries = message.content.filter(
        (entry) =>
          !h3ToolJobIds([{ type: 'tool_group', content: [entry] }]).length &&
          !workCloudVideoIds([{ ...message, content: [entry] }]).length &&
          !creationOperationIds([{ type: 'tool_group', content: [entry] }]).length
      );
      if (!entries.length) continue;
      // Workflow roster entries are namespaced by their container call id in
      // core workflow_progress.rs. A single finished ordinary tool is not a plan.
      if (
        entries.length === 1 &&
        !entries[0].call_id.includes(':') &&
        ['Success', 'Canceled'].includes(entries[0].status)
      )
        continue;
      const children = entries.map((entry) => ({
        id: entry.call_id,
        ...(summaryKeyForTool(entry.name)
          ? { title: '', summaryKey: summaryKeyForTool(entry.name) }
          : !looksLikeToolIdentifier(entry.name, '')
            ? { title: entry.name }
            : resolveToolSummary(entry.name, entry.description, {})),
        detail: entry.description,
        kind: 'task' as const,
        status: stale(status(entry.status)),
      }));
      tasks.set(message.id, {
        id: message.id,
        title: '',
        kind: 'workflow',
        status: aggregateStatus(children),
        ...(index < lastUser && { historical: true }),
        children,
      });
      continue;
    }
    if (message.type === 'acp_terminal_output') {
      const exit = message.content.exit_status;
      tasks.set(message.content.terminal_id, {
        id: message.content.terminal_id,
        title: message.content.command,
        kind: 'background',
        status: exit ? (exit.exit_code === 0 ? 'completed' : 'failed') : stale('running'),
        ...(index < lastUser && exit && { historical: true }),
      });
      continue;
    }
    if (message.type !== 'tool_call' && message.type !== 'acp_tool_call') continue;
    if (isManagedQuestionTool(message)) continue;
    if (h3ToolJobIds([message]).length || creationOperationIds([message]).length || workCloudVideoIds([message]).length)
      continue;
    if (toolResultRecords(message).some((record) => uuid(record.comfyOperationId) || uuid(record.comfyJobId))) continue;
    const native = message.type === 'tool_call' ? message.content : undefined;
    const acp = message.type === 'acp_tool_call' ? message.content.update : undefined;
    const name = native?.name ?? acp?.title ?? '';
    if (/TodoWrite|TaskCreate|TaskUpdate|update_plan/i.test(name)) continue;
    const input = native?.input ?? native?.args ?? acp?.rawInput ?? {};
    const description = native?.description ?? text(input.description);
    const toolKind = kind(name, description ?? '', input);
    const detached =
      / · (?:bg task|subagent) /.test(description ?? '') ||
      input.run_in_background === true ||
      detachedExec(input) ||
      detachedExec(native?.args ?? {});
    if (index <= lastUser && !detached) continue;
    const toolStatus = status(native?.status ?? acp?.status);
    const summary = resolveToolSummary(name, description, input);
    if (summary.summaryKey === 'waitForGeneration' && h3Ids.includes(text(input.jobId) ?? text(input.job_id) ?? ''))
      continue;
    const plan = tasks.get('plan');
    if (plan && !plan.historical && toolKind === 'task') continue;
    const terminal = ['completed', 'failed', 'cancelled'].includes(toolStatus);
    const hasMeaningfulSummary = Boolean(summary.summaryKey || summary.title);
    // A single completed ordinary tool is not a multi-step task. Known ComfyUI
    // tools, active/failed work, and explicitly described tool sequences remain
    // visible immediately so the panel does not wait for a second completion.
    if (toolKind === 'task' && terminal && !hasMeaningfulSummary && recentTools.length < 2) continue;
    if (
      toolKind === 'background' &&
      !detached &&
      toolStatus === 'completed' &&
      (index <= lastUser || recentTools.length < 2)
    )
      continue;
    const id = native?.call_id ?? acp?.tool_call_id ?? message.id;
    const trackedId =
      summary.summaryKey === 'waitForGeneration'
        ? `generation-status:${text(input.jobId) ?? text(input.job_id) ?? 'latest'}`
        : id;
    tasks.set(trackedId, {
      id: trackedId,
      ...summary,
      kind: toolKind,
      status: detached ? toolStatus : stale(toolStatus),
      ...(index < lastUser && terminal && { historical: true }),
      detail: native?.error,
    });
  }
  // A workflow's launch tool and its roster share the container call id. Keep
  // one tree rather than counting the launch card as an extra completed task.
  for (const task of tasks.values()) {
    const firstChild = task.children?.[0];
    if (task.kind !== 'workflow' || !firstChild) continue;
    const parentId = firstChild.id.slice(0, firstChild.id.lastIndexOf(':'));
    const parent = tasks.get(parentId);
    if (!parent || parent.kind !== 'workflow' || parent.id === task.id) continue;
    tasks.set(parentId, { ...parent, status: task.status, children: task.children });
    tasks.delete(task.id);
  }
  for (const id of new Set([...ids.operations, ...operations.map((item) => item.id)])) {
    const operation = operations.find((item) => item.id === id);
    tasks.set(id, {
      id,
      title: operation?.plan.name ?? '',
      kind: 'install',
      ...history(
        id,
        ids.operations.includes(id),
        operation?.updatedAt,
        Boolean(operation && ['running', 'authorized', 'awaiting-consent'].includes(operation.state))
      ),
      status: unavailableIds.includes(id)
        ? 'interrupted'
        : operation?.state === 'paused'
          ? 'interrupted'
          : status(operation?.state),
      detail:
        [operation?.progress, operation?.error, operation?.diagnosis?.action].filter(Boolean).join('\n') || undefined,
      operationId: id,
    });
  }
  for (const id of new Set([...ids.jobs, ...jobs.map((item) => item.id)])) {
    const job = jobs.find((item) => item.id === id);
    const recovered =
      job?.status === 'failed' &&
      !job.submissionUncertain &&
      job.recoveredBy &&
      jobs.some(
        (success) => success.id === job.recoveredBy && success.status === 'succeeded' && !success.submissionUncertain
      );
    tasks.set(id, {
      id,
      title: job?.profileId ?? '',
      kind: 'generation',
      ...history(
        id,
        ids.jobs.includes(id),
        job?.createdAt,
        Boolean(job && (['running', 'queued'].includes(job.status) || job.submissionUncertain))
      ),
      ...(recovered && { historical: true }),
      status: unavailableIds.includes(id) || job?.submissionUncertain ? 'interrupted' : status(job?.status),
      ...withValue(
        'progress',
        job && ['queued', 'running'].includes(job.status) && !job.observationOnly ? job.progress : undefined
      ),
      ...withValue('ratio', comfyJobRatio(job)),
      detail: [job?.error, job?.diagnosis?.action].filter(Boolean).join('\n') || undefined,
    });
  }
  const operationRequests = new Set(operations.map((operation) => operation.requestId));
  for (const preparation of preparations) {
    if (operationRequests.has(preparation.requestId)) continue;
    tasks.set(`prepare:${preparation.requestId}`, {
      id: `prepare:${preparation.requestId}`,
      title: preparation.family,
      kind: 'install',
      ...history(preparation.requestId, false, preparation.updatedAt, preparation.status === 'detecting'),
      status:
        preparation.status === 'detecting' ? 'running' : preparation.status === 'failed' ? 'failed' : 'interrupted',
      preparing: preparation.status === 'detecting',
      detail: preparation.error,
      diagnosis: preparation.error?.includes('COMFY_DEVICE_CONDITIONS_INSUFFICIENT')
        ? 'deviceInsufficient'
        : preparation.error?.includes('DETECTION_INCOMPLETE')
          ? 'detectionIncomplete'
          : undefined,
    });
  }
  for (const id of creationIds) {
    const operation = creationOperations.find((item) => item.id === id);
    tasks.set(`creation:${id}`, {
      id: `creation:${id}`,
      title: '',
      summaryKey: 'installModel',
      kind: 'install',
      ...history(
        id,
        true,
        operation?.updatedAt,
        Boolean(operation && !['submitted', 'failed', 'paused', 'cancelled'].includes(operation.state))
      ),
      status:
        h3Activity.unavailableOperations?.includes(id) || operation?.state === 'paused'
          ? 'interrupted'
          : operation?.state === 'submitted'
            ? 'completed'
            : operation?.state === 'installing' || operation?.state === 'cancelling'
              ? 'running'
              : status(operation?.state),
      detail: operation?.error,
    });
  }
  for (const id of h3Ids) {
    const job = h3Activity.jobs.find((item) => item.id === id);
    const unavailable = h3Activity.unavailable.includes(id);
    tasks.set(`h3:${id}`, {
      id: `h3:${id}`,
      title: '',
      summaryKey: 'generateVideo',
      kind: 'generation',
      ...history(
        id,
        true,
        job?.startedAt,
        Boolean(job && (['queued', 'running'].includes(job.status) || job.remoteUncertain))
      ),
      // Completing the submit tool is not completing the remote GPU job. Only
      // the authoritative job API may transition this task to a terminal state.
      status: unavailable || job?.remoteUncertain ? 'interrupted' : status(job?.status),
      generationWarning: job?.remoteUncertain ? 'remoteUncertain' : unavailable ? 'disconnected' : undefined,
      detail: [job?.error, job?.diagnosis?.action].filter(Boolean).join('\n') || undefined,
    });
  }
  const cloudReferences = [
    ...workCloudVideoIds(messages),
    ...creationOperations.flatMap((operation) => (operation.cloudJobId ? [operation.cloudJobId] : [])),
  ];
  for (const id of new Set([...cloudReferences, ...cloudActivity.jobs.map((job) => job.id)])) {
    const job = cloudActivity.jobs.find((item) => item.id === id);
    const unavailable = cloudActivity.unavailable.includes(id);
    tasks.set('cloud:' + id, {
      id: 'cloud:' + id,
      title: job?.model ?? '',
      summaryKey: 'generateVideo',
      kind: 'generation',
      ...history(
        id,
        cloudReferences.includes(id),
        job?.createdAt,
        Boolean(job && (['queued', 'running'].includes(job.status) || job.submissionUncertain))
      ),
      status:
        unavailable || job?.submissionUncertain || (job?.readIssue && job.readIssue.reason !== 'retrying')
          ? 'interrupted'
          : status(job?.status),
      ...withValue(
        'progress',
        job && ['queued', 'running'].includes(job.status) && job.progressKnown === true && job.progress > 0
          ? Math.min(99, job.progress)
          : undefined
      ),
      ...withValue('ratio', ratioFromSize(job?.width, job?.height) ?? ratioFromAspect(job?.aspectRatio)),
      generationWarning: job?.submissionUncertain
        ? 'remoteUncertain'
        : unavailable || job?.readIssue?.reason === 'retrying' || job?.error === 'CLOUD_VIDEO_CONNECTION_RETRYING'
          ? 'disconnected'
          : undefined,
      detail: job?.status === 'failed' && !job.readIssue ? job.error : undefined,
    });
  }
  return {
    tasks: [...tasks.values()],
    isProcessing: runtime.isProcessing,
    pendingConfirmations: runtime.pendingConfirmations,
    ...(latestReply?.type === 'tips' && {
      failure: {
        tipId: latestReply.id,
        ...(failureCode ? { code: failureCode } : {}),
        ...(managedReason ? { managedReason } : {}),
      },
    }),
  };
}
