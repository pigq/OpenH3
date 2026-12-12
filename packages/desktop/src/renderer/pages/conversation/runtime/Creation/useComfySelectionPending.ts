import { useSyncExternalStore } from 'react';
import type { CreationRequest } from '@/common/chat/document/creation/creation';

const pending = new Map<string, number>();
const versions = new Map<string, number>();
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((listener) => listener());
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** Freeze sends until the snapshot and the media-service binding agree. */
export function beginComfySelectionChange(id: string): () => void {
  pending.set(id, (pending.get(id) ?? 0) + 1);
  versions.set(id, (versions.get(id) ?? 0) + 1);
  notify();
  let finished = false;
  return () => {
    if (finished) return;
    finished = true;
    const count = (pending.get(id) ?? 1) - 1;
    if (count) pending.set(id, count);
    else pending.delete(id);
    notify();
  };
}

export const getComfySelectionVersion = (id: string): number => versions.get(id) ?? 0;
export const isComfySelectionPending = (id: string): boolean => pending.has(id);

export function useComfySelectionVersion(id: string): number {
  return useSyncExternalStore(
    subscribe,
    () => getComfySelectionVersion(id),
    () => 0
  );
}

/** Compare the selected request and constraint, independently of object property order. */
export function creationSelectionKey(request: CreationRequest | undefined): string {
  if (!request) return 'null';
  const constraint = request.modelConstraint;
  return JSON.stringify([
    request.requestId,
    request.id,
    request.name,
    request.kind,
    request.source,
    request.state,
    request.profileId,
    request.family,
    request.intent,
    constraint?.modelSetId ?? request.modelSetId,
    constraint?.workflowMode ?? request.workflowMode,
    constraint?.fixedWorkflowId ?? request.fixedWorkflowId,
    constraint?.selectionRevision,
    request.templateSnapshot,
    request.installContext,
    request.installationMode,
    request.installationInput,
    request.installationError,
  ]);
}

export type CreationRetrySnapshot = { key: string; changeVersion: number };
export const captureCreationRetrySnapshot = (
  id: string,
  request: CreationRequest | undefined
): CreationRetrySnapshot => ({
  key: creationSelectionKey(request),
  changeVersion: getComfySelectionVersion(id),
});

export function useComfySelectionPending(id: string): boolean {
  return useSyncExternalStore(
    subscribe,
    () => pending.has(id),
    () => false
  );
}
