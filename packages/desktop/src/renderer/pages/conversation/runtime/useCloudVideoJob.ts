import { cloudVideoAccessLost, type CloudVideoJob } from '@/common/chat/document/creation/cloudVideo';
import { cloudVideoApi } from '@/common/chat/document/creation/cloudVideoApi';
import { useEffect, useState } from 'react';
import useSWR from 'swr';

/** Share a scoped receipt read between the result card and the work panel. */
export function useCloudVideoJob(id: string, conversationId: string, accountKey?: string) {
  const [polling, setPolling] = useState(false);
  const { data, error, mutate } = useSWR<CloudVideoJob, Error>(
    ['cloud-video.job', conversationId, id, accountKey],
    () => cloudVideoApi.job(id, conversationId),
    {
      // A new interval callback on every elapsed-time tick would postpone the next read indefinitely.
      refreshInterval: polling ? 2500 : 0,
      shouldRetryOnError: (cause) => !cloudVideoAccessLost(cause),
      errorRetryInterval: 2500,
      revalidateOnFocus: false,
    }
  );
  const active = !error && !!data && !data.submissionUncertain && ['queued', 'running'].includes(data.status);
  useEffect(() => setPolling(active), [active]);
  return { data, error, mutate };
}
