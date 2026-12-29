import { cloudVideoAccessLost, type CloudVideoJob } from '@/common/chat/document/creation/cloudVideo';
import { cloudVideoApi } from '@/common/chat/document/creation/cloudVideoApi';
import { useOptionalCloudAccount } from '@/renderer/components/settings/SettingsModal/CloudAccount/Provider';
import { useEffect, useState } from 'react';
import useSWR, { unstable_serialize, useSWRConfig } from 'swr';

const accountRequired = new Error('CLOUD_AUTH_REQUIRED');

/** Share a scoped receipt read between the result card and the work panel. */
export function useCloudVideoJob(id: string, conversationId: string, revision?: string | null) {
  const account = useOptionalCloudAccount();
  const accountKey = account?.accountKey;
  const { cache, mutate } = useSWRConfig();
  const [polling, setPolling] = useState(false);
  const {
    data: receipt,
    error: failure,
    isValidating,
    mutate: refresh,
  } = useSWR<CloudVideoJob, Error>(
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
  // Startup and logout can have the same unresolved account key. Never expose
  // cached account media in that state. Manual connections need no account.
  const blocked = account && account.session?.state !== 'connected' && receipt?.connectionId === 'account-media';
  const data = blocked ? undefined : receipt;
  const error = blocked ? accountRequired : failure;
  const active = !error && !!data && !data.submissionUncertain && ['queued', 'running'].includes(data.status);
  useEffect(() => setPolling(active), [active]);
  useEffect(() => {
    // Only the work observer records tool updates. Keep its last revision across
    // remounts, including a return within SWR's request deduplication window.
    if (revision === undefined) return;
    const key = ['cloud-video.revision', conversationId, id, accountKey];
    const previous = cache.get(unstable_serialize(key))?.data;
    // Record the initial baseline immediately. A later update must wait for
    // the current GET, which can still turn a cached running job into a paused one.
    if (previous === revision || (previous !== undefined && isValidating)) return;
    void mutate(key, revision, { revalidate: false });
    if (
      revision &&
      previous !== undefined &&
      !blocked &&
      (error || !data || data.status === 'failed' || data.submissionUncertain)
    )
      void refresh();
  }, [revision, conversationId, id, accountKey, cache, mutate, isValidating, blocked, error, data, refresh]);
  return { data, error };
}
