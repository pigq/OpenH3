/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { useOptionalCloudAccount } from '@/renderer/components/settings/SettingsModal/CloudAccount/Provider';

import type { IProvider, TProviderWithModel } from '@/common/config/storage';
import { chatModelChoice, rememberChatModel } from '@/renderer/pages/guid/utils/chatModelPreference';
import { useModelProviderList, useProvidersQuery } from '@/renderer/hooks/agent/useModelProviderList';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

export type AionrsModelSelection = {
  current_model?: TProviderWithModel;
  providers: IProvider[];
  getAvailableModels: (provider: IProvider) => string[];
  handleSelectModel: (provider: IProvider, modelName: string) => Promise<void>;
  getDisplayModelName: (modelName?: string) => string;
};

export type UseAionrsModelSelectionOptions = {
  initialModel: TProviderWithModel | undefined;
  onSelectModel: (provider: IProvider, modelName: string) => Promise<boolean>;
};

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
  const managedSelection = useRef<string | undefined>(undefined);
  if (
    storedModel &&
    (storedModel.managed_by === 'cloud_account' ||
      configuredProviders?.some(
        (provider) => provider.id === storedModel.id && provider.managed_by === 'cloud_account'
      ))
  )
    managedSelection.current = storedModel.id;

  const managed = !!storedModel && managedSelection.current === storedModel.id;
  const connected = cloud?.session?.state === 'connected';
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
    const provider = providers.find((p) => p.id === storedModel.id && p.managed_by === 'cloud_account');
    if (!provider || !getAvailableModels(provider).includes(storedModel.use_model)) return;
    return { ...provider, use_model: storedModel.use_model };
  }, [storedModel, managed, providers, getAvailableModels]);
  useEffect(() => {
    if (!managed || current_model || !cloud?.session) return;
    // On reopen, the first provider snapshot can precede the catalog check.
    if (
      connected &&
      (checkedAccount !== cloud.accountKey ||
        configuredProviders === undefined ||
        cloud.catalogPending ||
        cloud.catalogFailed)
    )
      return;
    setCurrentModel(undefined);
  }, [
    managed,
    current_model,
    connected,
    checkedAccount,
    cloud?.accountKey,
    configuredProviders,
    cloud?.session,
    cloud?.catalogPending,
    cloud?.catalogFailed,
  ]);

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
    providers,
    getAvailableModels,
    handleSelectModel,
    getDisplayModelName,
  };
};
