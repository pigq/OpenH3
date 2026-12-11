import type { IProvider } from '@/common/config/storage';
import { isImageGenSupported } from '@/common/utils/imageModelAllowlist';
import type { CreationKind, CreationModel } from './creation';
import type { PublicVideoConnection } from './cloudVideo';
import { H3_CLOUD_BASE_URL } from './cloudVideo';
import { accountMediaId, type AccountMediaCatalog, type AccountMediaCatalogV2 } from './accountMedia';

/** Merge the author's public directory with enabled user providers. */
export function cloudCreationModels(
  providers: IProvider[],
  kind: CreationKind,
  videoConnections: PublicVideoConnection[] = [],
  account?: AccountMediaCatalog | AccountMediaCatalogV2
): CreationModel[] {
  const accountModels: CreationModel[] = account
    ? account.models
        .filter((model) => model.kind === kind)
        .map((model) => ({
          id: accountMediaId(account.account_key, model.model_id),
          name: model.display_name,
          ...('modes' in model ? { accountMedia: model } : { capabilities: model.capabilities }),
          kind,
          source: 'cloud',
          state: 'configured',
          available: true,
        }))
    : [];
  if (kind === 'video')
    return [
      ...accountModels,
      ...videoConnections.map(
        (connection): CreationModel => ({
          id: `cloud-video:${connection.id}`,
          name: connection.name,
          kind,
          source: 'cloud',
          state: 'configured',
          available: true,
        })
      ),
      ...(!videoConnections.some(
        (connection) =>
          connection.protocol === 'vllm-h3' && connection.baseUrl.replace(/\/+$/, '') === H3_CLOUD_BASE_URL
      )
        ? [
            {
              id: 'preset::cloud-video',
              name: 'MiniMax H3',
              kind: 'video' as const,
              source: 'cloud' as const,
              state: 'not-configured' as const,
              available: false,
            },
          ]
        : []),
    ];
  const configured = providers
    .filter((provider) => provider.enabled !== false && provider.managed_by !== 'cloud_account')
    .flatMap((provider) =>
      provider.models
        .filter((model) => provider.model_enabled?.[model] !== false && isImageGenSupported(provider, model))
        .map(
          (model): CreationModel => ({
            id: `${provider.id}::${model}`,
            name: model,
            kind,
            source: 'cloud',
            state: provider.api_key?.trim() ? 'configured' : 'not-configured',
            available: Boolean(provider.api_key?.trim()),
            provider: { ...provider, use_model: model },
          })
        )
    );
  return [...accountModels, ...configured];
}
