import type { WorkSnapshot, WorkStatus, WorkTask } from './workProgress';
import type { TFunction } from 'i18next';
import { MANAGED_ERROR_KEYS } from '@/renderer/components/settings/SettingsModal/CloudAccount/History/managedDiagnostic';

type Overview = {
  status: WorkStatus | 'partial' | 'history';
  task?: WorkTask;
  media: boolean;
  meter?: { value: number; max: number; unit: 'percent' | 'steps' };
};

export const visibleWorkRows = (tasks: WorkTask[]): WorkTask[] =>
  tasks.flatMap((task) => (task.kind === 'plan' && task.children ? task.children : [task]));

/** Keep internal messages, paths and stack traces out of the compact failure summary. */
export function workProgressFailureReason(snapshot: WorkSnapshot, t: TFunction): string {
  if (snapshot.failure?.managedReason) {
    return t(`conversation.agentError.${MANAGED_ERROR_KEYS[snapshot.failure.managedReason]}.title`);
  }
  if (snapshot.failure?.code) {
    return t(`conversation.agentError.codes.${snapshot.failure.code}.title`, {
      defaultValue: t('conversation.agentError.fallbackTitle'),
    });
  }
  const current = snapshot.tasks.filter((task) => !task.historical);
  const failed = current
    .flatMap((task) => (task.children?.length ? task.children : [task]))
    .find((task) => task.status === 'failed');
  if (failed?.diagnosis) return t(`conversation.workProgress.${failed.diagnosis}`);
  const title = failed?.summaryKey
    ? t(`conversation.workProgress.summaries.${failed.summaryKey}`)
    : failed?.kind !== 'background'
      ? failed?.title
      : undefined;
  return title
    ? t('conversation.workProgress.failureTask', { task: title })
    : t(snapshot.failure ? 'conversation.agentError.fallbackTitle' : 'conversation.workProgress.failureUnknown');
}

/** The same current activity and measurement are presented in both progress hosts. */
export function summarizeWorkProgress(snapshot: WorkSnapshot): Overview {
  const current = snapshot.tasks.filter((task) => !task.historical);
  if (snapshot.pendingConfirmations > 0) return { status: 'waiting', media: false };
  if (!current.length)
    return { status: snapshot.failure ? (snapshot.isProcessing ? 'running' : 'failed') : 'history', media: false };
  const leaves = current.flatMap((task) => (task.children?.length ? task.children : [task]));
  const running = leaves.filter((task) => task.status === 'running');
  const generations = current.filter((task) => task.kind === 'generation');
  const runningGeneration = running.find((task) => task.kind === 'generation');
  const task = runningGeneration ?? running[0];
  const plan = current.find((item) => item.kind === 'plan');
  const steps = plan?.children;
  let meter: Overview['meter'];
  const percent = runningGeneration?.progress;
  if (
    typeof percent === 'number' &&
    Number.isFinite(percent) &&
    running.filter((item) => item.kind === 'generation').length === 1
  ) {
    meter = { value: Math.round(Math.min(100, Math.max(0, percent))), max: 100, unit: 'percent' };
  } else if (steps?.length && !generations.length) {
    meter = { value: steps.filter((step) => step.status === 'completed').length, max: steps.length, unit: 'steps' };
  }
  if (task || snapshot.isProcessing) return { status: 'running', task, media: false, meter };
  if (snapshot.failure) return { status: 'failed', media: false, meter };
  const waiting = current.find((item) => item.status === 'waiting');
  if (waiting) return { status: 'waiting', media: false, meter };
  const pending = current.find((item) => item.status === 'pending');
  if (pending) return { status: 'pending', media: pending.kind === 'generation', meter };

  // A completed tool invocation and an actual generation are different units.
  // Label the media outcome explicitly. Tool errors remain on their own rows.
  const outcomes = generations.length ? generations : current;
  const states = new Set(outcomes.map((item) => item.status));
  const status =
    generations.length && states.has('completed') && states.size > 1
      ? 'partial'
      : ((['failed', 'interrupted', 'cancelled', 'completed'] as const).find((state) => states.has(state)) ??
        'pending');
  return { status, media: generations.length > 0, meter };
}
