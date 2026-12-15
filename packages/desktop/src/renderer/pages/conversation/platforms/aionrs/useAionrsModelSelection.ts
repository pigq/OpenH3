/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { useOptionalCloudAccount } from '@/renderer/components/settings/SettingsModal/CloudAccount/Provider';
import type { ManagedReason } from '@/renderer/components/settings/SettingsModal/CloudAccount/History/managedDiagnostic';

import type { IProvider, TProviderWithModel } from '@/common/config/storage';
import { chatModelChoice, rememberChatModel } from '@/renderer/pages/guid/utils/chatModelPreference';
import { useModelProviderList, useProvidersQuery } from '@/renderer/hooks/agent/useModelProviderList';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

export type AionrsModelSelection = {
  current_model?: TProviderWithModel;
  managedBlock?: ManagedReason;
  providers: IProvider[];
  getAvailableModels: (provider: IProvider) => string[];
  handleSelectModel: (provider: IProvider, modelName: string) => Promise<void>;
  getDisplayModelName: (modelName?: string) => string;
};

export type UseAionrsModelSelectionOptions = {
  initialModel: TProviderWithModel | undefined;
  onSelectModel: (provider: IProvider, modelName: string) => Promise<boolean>;
};

function managedBlockReason(
  cloud: NonNullable<ReturnType<typeof useOptionalCloudAccount>>,
  model: string
): ManagedReason {
  if (cloud.session?.state !== 'connected' || cloud.catalogError === 'CLOUD_AUTH_REQUIRED') return 'login_required';
  if (cloud.catalogError === 'CLOUD_RATE_LIMITED') return 'rate_limited';
  if (cloud.catalogError === 'CLOUD_POLICY') return 'permission_denied';
  if (cloud.catalogFailed) return 'catalog_unavailable';
  const entry = cloud.catalog?.models.find((item) => item.model_id === model);
  if (!entry) return 'model_unavailable';
  if (entry.selection_unavailable_reason === 'ambiguous_model_protocol') return 'model_ambiguous';
  if (entry.protocol !== 'Responses' && entry.protocol !== 'ChatCompletions') return 'protocol_unsupported';
  return entry.selection_unavailable_reason ? 'capability_unsupported' : 'catalog_unavailable';
}

export const useAionrsModelSelection = ({
  initialModel,
  onSelectModel,
}: UseAionrsModelSelectionOptions): AionrsModelSelection => {
  const cloud = useOptionalCloudAccount();
  const [storedModel, setCurrentModel] = useState<TProviderWithModel | undefined>(initialModel);

  useEffect(() => {
    setCurrentModel(initialModel);
  }, [initialModel?.id, initialModel?.use_model]);

  const { providers: allProviders, getAvailableModels, formatModelLabel } = useModelProviderList();
  const { data: configuredProviders } = useProvidersQuery();
  // Conversation rehydration deliberately contains only provider ID + model.
  // Resolve management from the same providers SWR key, including tombstones,
  // and retain that classification for this selection when logout clears cache.
  const managedSelection = useRef<{ id: string; accountKey?: string } | undefined>(undefined);
  const connected = cloud?.session?.state === 'connected';
  if (
    storedModel &&
    managedSelection.current?.id !== storedModel.id &&
    (storedModel.managed_by === 'cloud_account' ||
      configuredProviders?.some(
        (provider) => provider.id === storedModel.id && provider.managed_by === 'cloud_account'
      ))
  )
    managedSelection.current = { id: storedModel.id };

  const managed = !!storedModel && managedSelection.current?.id === storedModel.id;
  if (managed && connected && managedSelection.current) managedSelection.current.accountKey ??= cloud.accountKey;
  const changedAccount = connected && managedSelection.current?.accountKey !== cloud.accountKey;
  const refreshCatalog = cloud?.refreshCatalog;
  const [checkedAccount, setCheckedAccount] = useState<string>();
  useEffect(() => {
    if (!managed || !connected || !refreshCatalog) return;
    let live = true;
    void refreshCatalog(false).then(() => {
      if (live) setCheckedAccount(cloud?.accountKey);
    });
    return () => {
      live = false;
    };
  }, [managed, connected, refreshCatalog, cloud?.accountKey]);

  // AionCore does not support Google Auth — filter it out
  const providers = useMemo(
    () =>
      allProviders.filter(
        (p) =>
          !p.platform?.toLowerCase().includes('gemini-with-google-auth') &&
          (p.managed_by !== 'cloud_account' || (connected && !cloud?.catalogFailed))
      ),
    [allProviders, connected, cloud?.catalogFailed]
  );

  // Refresh metadata for this exact selection without calling onSelectModel:
  // an explicit switch would stop the active turn and rewrite the conversation.
  const current_model = useMemo(() => {
    if (!storedModel || !managed) return storedModel;
    if (changedAccount) return;
    const provider = providers.find((p) => p.id === storedModel.id && p.managed_by === 'cloud_account');
    if (!provider || !getAvailableModels(provider).includes(storedModel.use_model)) return;
    return { ...provider, use_model: storedModel.use_model };
  }, [storedModel, managed, changedAccount, providers, getAvailableModels]);
  // Keep the ID while disabled. Only the same grant and verified provider can
  // make this conversation ready again, without a selection mutation.
  let managedBlock: ManagedReason | undefined;
  if (managed && storedModel && !current_model && cloud?.session) {
    if (changedAccount) managedBlock = 'permission_denied';
    else if (!connected || (checkedAccount === cloud.accountKey && configuredProviders && !cloud.catalogPending))
      managedBlock = managedBlockReason(cloud, storedModel.use_model);
  }

  const authority = { owner: cloud?.ownerId, scope: cloud?.scope, providers };
  const selectionAuthority = useRef(authority);
  selectionAuthority.current = authority;
  const lastRequest = useRef(0);
  const handleSelectModel = useCallback(
    async (provider: IProvider, modelName: string) => {
      const request = ++lastRequest.current;
      const scope = cloud?.scope;
      const owner = cloud?.ownerId;
      if (
        provider.managed_by === 'cloud_account' &&
        (cloud?.session?.state !== 'connected' ||
          !providers.some((p) => p.id === provider.id && getAvailableModels(p).includes(modelName)))
      )
        return;
      const selected = {
        ...(provider as unknown as TProviderWithModel),
        use_model: modelName,
      } as TProviderWithModel;
      const ok = await onSelectModel(provider, modelName);
      if (
        ok &&
        request === lastRequest.current &&
        owner === selectionAuthority.current.owner &&
        (provider.managed_by !== 'cloud_account' ||
          (selectionAuthority.current.scope === scope &&
            selectionAuthority.current.providers.some(
              (p) => p.id === provider.id && getAvailableModels(p).includes(modelName)
            )))
      ) {
        if (owner) rememberChatModel(owner, chatModelChoice(provider, modelName, cloud?.accountKey));
        managedSelection.current =
          provider.managed_by === 'cloud_account' ? { id: provider.id, accountKey: cloud?.accountKey } : undefined;
        setCurrentModel(selected);
      }
    },
    [
      onSelectModel,
      cloud?.scope,
      cloud?.accountKey,
      cloud?.ownerId,
      cloud?.session?.state,
      providers,
      getAvailableModels,
    ]
  );

  const getDisplayModelName = useCallback(
    (modelName?: string) => {
      if (!modelName) return '';
      const label = formatModelLabel(current_model, modelName);
      const maxLength = 20;
      return label.length > maxLength ? `${label.slice(0, maxLength)}...` : label;
    },
    [current_model, formatModelLabel]
  );

  return {
    current_model,
    managedBlock,
    providers,
    getAvailableModels,
    handleSelectModel,
    getDisplayModelName,
  };
};
