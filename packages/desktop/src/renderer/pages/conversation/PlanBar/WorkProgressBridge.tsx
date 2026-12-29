import type {
  ComfyGenerationJob,
  ComfyInstallPreparation,
  ComfyOperation,
} from '@/common/chat/document/creation/comfy';
import { comfyApi } from '@/common/chat/document/creation/comfyApi';
import type { CloudVideoJob } from '@/common/chat/document/creation/cloudVideo';
import { creationOperationIds, h3ToolJobIds } from '@/common/chat/document/creation/toolResults';
import { h3JobApi } from '@/common/chat/document/h3JobApi';
import type { CreationOperation } from '@/common/chat/document/creation/operation';
import { useMessageList } from '@/renderer/pages/conversation/Messages/hooks';
import { useConversationRuntimeView } from '@/renderer/pages/conversation/runtime/useConversationRuntimeView';
import { useCurrentConversation } from '@/renderer/pages/conversation/explorer/currentConversationStore';
import { useOptionalCloudAccount } from '@/renderer/components/settings/SettingsModal/CloudAccount/Provider';
import { useH3Jobs } from '@/renderer/pages/conversation/runtime/Creation/useH3Jobs';
import { useCloudVideoJob } from '@/renderer/pages/conversation/runtime/useCloudVideoJob';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import useSWR, { unstable_serialize, useSWRConfig } from 'swr';
import { projectWorkProgress, publishWorkProgress, workComfyIds, workCloudVideoResults } from './workProgress';

type VideoObserverProps = {
  id: string;
  conversationId: string;
  accountKey?: string;
  revision?: string;
  report: (id: string, job?: CloudVideoJob | null) => void;
};

function VideoObserver({ id, conversationId, accountKey, revision, report }: VideoObserverProps): null {
  const { data, error, mutate } = useCloudVideoJob(id, conversationId, accountKey);
  const previous = useRef(revision);
  useEffect(() => {
    // A stopped receipt has no polling timer. Refresh the shared card and panel once on a new result.
    if (revision && previous.current !== revision && (!data || data.status === 'failed' || data.submissionUncertain))
      void mutate();
    previous.current = revision;
  }, [revision, data, mutate]);
  useEffect(() => {
    if (!data && !error) return;
    report(id, !error && data?.id === id && data.conversationId === conversationId ? data : null);
    return () => report(id);
  }, [id, conversationId, data, error, report]);
  return null;
}

/** Mounted inside each chat's message provider; publishes to both right-panel hosts above that provider. */
export default function WorkProgressBridge({ conversationId }: { conversationId: string }) {
  const accountKey = useOptionalCloudAccount()?.accountKey;
  const { cache, mutate } = useSWRConfig();
  const messages = useMessageList();
  const runtime = useConversationRuntimeView(conversationId);
  const activeConversation = useCurrentConversation();
  const ids = useMemo(() => workComfyIds(messages), [messages]);
  const creationIds = useMemo(() => creationOperationIds(messages), [messages]);
  const { data: creationData } = useSWR(
    activeConversation === conversationId && creationIds.length ? ['work.creation', conversationId, creationIds] : null,
    async () => {
      const operations: CreationOperation[] = [];
      const unavailable: string[] = [];
      await Promise.all(
        creationIds.map(async (id) => {
          try {
            const operation = await h3JobApi.creationOperation(id);
            if (operation.id === id && operation.conversationId === conversationId) operations.push(operation);
            else unavailable.push(id);
          } catch {
            unavailable.push(id);
          }
        })
      );
      return { operations, unavailable };
    },
    {
      refreshInterval: (current) =>
        !current ||
        current.unavailable.length ||
        current.operations.some(
          (operation) => !['submitted', 'failed', 'paused', 'cancelled'].includes(operation.state)
        )
          ? 1500
          : 5000,
    }
  );
  const cloudJobs = useMemo(() => {
    const results = workCloudVideoResults(messages, conversationId);
    for (const { cloudJobId } of creationData?.operations ?? [])
      if (cloudJobId && !results.has(cloudJobId)) results.set(cloudJobId, undefined);
    return [...results];
  }, [messages, conversationId, creationData]);
  const scope = JSON.stringify([conversationId, accountKey]);
  const [videos, setVideos] = useState<{ scope: string; jobs: CloudVideoJob[]; unavailable: string[] }>();
  const reportVideo = useCallback<VideoObserverProps['report']>(
    (id, job) => {
      setVideos((previous) => {
        const current = previous?.scope === scope ? previous : undefined;
        const jobs = current?.jobs.filter((item) => item.id !== id) ?? [];
        const unavailable = current?.unavailable.filter((item) => item !== id) ?? [];
        if (job) jobs.push(job);
        if (job === null) unavailable.push(id);
        return { scope, jobs, unavailable };
      });
    },
    [scope]
  );
  const cloudData = videos?.scope === scope ? videos : undefined;
  const h3Ids = useMemo(
    () => [
      ...new Set([
        ...h3ToolJobIds(messages),
        ...(creationData?.operations ?? []).flatMap((operation) => (operation.jobId ? [operation.jobId] : [])),
      ]),
    ],
    [messages, creationData]
  );
  const h3Snapshots = useH3Jobs(activeConversation === conversationId ? h3Ids : []);
  const { data } = useSWR(
    activeConversation === conversationId ? ['comfy.activity', conversationId] : null,
    async () => {
      try {
        const activity = await comfyApi.activity(conversationId);
        return {
          operations: activity.operations.filter((operation) => operation.conversationId === conversationId),
          jobs: activity.jobs,
          preparations: (activity.preparations ?? []).filter((item) => item.conversationId === conversationId),
          unavailable: [] as string[],
        };
      } catch (error) {
        // Older hosts may only support lookup by ids persisted in tool cards.
        if (!ids.operations.length && !ids.jobs.length) throw error;
      }
      const operations: ComfyOperation[] = [];
      const jobs: ComfyGenerationJob[] = [];
      const unavailable: string[] = [];
      await Promise.all([
        ...ids.operations.map(async (id) => {
          try {
            const operation = await comfyApi.operation(id, conversationId);
            if (operation.conversationId === conversationId) operations.push(operation);
            else unavailable.push(id);
          } catch {
            unavailable.push(id);
          }
        }),
        ...ids.jobs.map(async (id) => {
          try {
            jobs.push(await comfyApi.job(id, conversationId));
          } catch {
            unavailable.push(id);
          }
        }),
      ]);
      return { operations, jobs, unavailable, preparations: [] as ComfyInstallPreparation[] };
    },
    {
      refreshInterval: (current) =>
        !current ||
        current.unavailable.length ||
        current.preparations.some((item) => item.status === 'detecting') ||
        current.operations.some((item) => !['completed', 'cancelled', 'failed', 'paused'].includes(item.state)) ||
        current.jobs.some((item) => ['queued', 'running'].includes(item.status))
          ? 1500
          : 5000,
      revalidateOnFocus: true,
    }
  );
  useEffect(() => {
    if (activeConversation !== conversationId) return;
    for (const job of data?.jobs ?? []) {
      if (job.status !== 'failed' || job.submissionUncertain || job.observationOnly || !job.recoveredBy) continue;
      const success = data?.jobs.find((candidate) => candidate.id === job.recoveredBy);
      if (
        success?.status !== 'succeeded' ||
        success.submissionUncertain ||
        success.observationOnly ||
        !success.artifacts.length
      )
        continue;
      const key = ['comfy.job', conversationId, job.id];
      const previous = cache.get(unstable_serialize(key))?.data as ComfyGenerationJob | undefined;
      if (
        previous?.id !== job.id ||
        previous.status !== 'failed' ||
        previous.submissionUncertain ||
        previous.observationOnly ||
        previous.updatedAt !== job.updatedAt ||
        previous.recoveredBy === job.recoveredBy
      )
        continue;
      // Adoption may follow the successful output. Apply only its authoritative association to the exact cached failure.
      void mutate(key, { ...previous, recoveredBy: job.recoveredBy }, { revalidate: false }).catch(
        (): undefined => undefined
      );
    }
  }, [activeConversation, conversationId, data?.jobs, cache, mutate]);
  useEffect(() => {
    publishWorkProgress(
      conversationId,
      projectWorkProgress(
        messages,
        {
          isProcessing: runtime.isProcessing,
          pendingConfirmations: runtime.view.pendingConfirmations,
          hydrated: runtime.hydrated,
          activeTurnId: runtime.activeTurnId,
        },
        data?.operations,
        data?.jobs,
        data?.unavailable,
        data?.preparations,
        {
          jobs: h3Snapshots.flatMap((snapshot) => (snapshot.job ? [snapshot.job] : [])),
          unavailable: h3Ids.filter((_id, index) => h3Snapshots[index]?.unavailable),
          operations: creationData?.operations,
          unavailableOperations: creationData?.unavailable,
        },
        cloudData
      )
    );
  }, [
    conversationId,
    messages,
    runtime.isProcessing,
    runtime.view.pendingConfirmations,
    runtime.hydrated,
    runtime.activeTurnId,
    data,
    h3Snapshots,
    h3Ids,
    creationData,
    cloudData,
  ]);
  return activeConversation === conversationId
    ? cloudJobs.map(([id, revision]) => (
        <VideoObserver
          key={scope + id}
          id={id}
          conversationId={conversationId}
          accountKey={accountKey}
          revision={revision}
          report={reportVideo}
        />
      ))
    : null;
}
