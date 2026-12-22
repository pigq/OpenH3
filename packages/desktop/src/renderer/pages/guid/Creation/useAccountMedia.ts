import useSWR from 'swr';
import { useAccountMediaDirectory } from '@/renderer/hooks/agent/useAccountMediaDirectory';
import { accountMediaRef } from '@/common/chat/document/creation/accountMedia';
import { cloudVideoApi } from '@/common/chat/document/creation/cloudVideoApi';
import type { CreationKind } from '@/common/chat/document/creation/creation';

/** Keep account creation choices separate from the Agent's text catalog and manual API connections. */
export function useAccountMedia(enabled: boolean, cloudMenu: boolean, kind: CreationKind) {
  const { account, desktop, active, catalog, unavailable, refresh } = useAccountMediaDirectory(enabled, cloudMenu);
  const defaults = useSWR(
    desktop ? ['creation.account-media-defaults', account?.scope] : null,
    cloudVideoApi.accountDefaults,
    {
      shouldRetryOnError: false,
      keepPreviousData: false,
    }
  );
  const catalogState =
    !active || !cloudMenu
      ? undefined
      : unavailable
        ? 'unavailable'
        : !catalog
          ? 'checking'
          : catalog.models.some((model) => model.kind === kind)
            ? 'available'
            : 'empty';
  const setDefault = async (selectedKind: CreationKind, id: string): Promise<void> => {
    if (!desktop) return;
    const reference = accountMediaRef(id);
    if (
      reference &&
      (reference.accountId !== catalog?.account_key ||
        !catalog?.models.some((model) => model.kind === selectedKind && model.model_id === reference.modelId))
    ) {
      throw new Error('CLOUD_MEDIA_SELECTION_UNAVAILABLE');
    }
    if (!reference && !defaults.data?.[selectedKind] && (!active || defaults.data)) return;
    const stillCurrent = account?.captureScope();
    const result = await cloudVideoApi.setAccountDefault(selectedKind, reference);
    if (!result.ok || (stillCurrent && !stillCurrent())) throw new Error('CLOUD_MEDIA_SELECTION_CHANGED');
    void defaults.mutate();
  };
  return {
    accountId: catalog?.account_key,
    catalog,
    catalogState,
    setDefault,
    defaultModel: defaults.data?.[kind]?.accountId === catalog?.account_key ? defaults.data?.[kind] : undefined,
    refresh,
  };
}
