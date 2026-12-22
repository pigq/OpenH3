import { useTranslation } from 'react-i18next';
import { formatCurrency } from '@/renderer/services/i18n/format';
import type { AccountMediaPrice } from '@/common/chat/document/creation/accountMedia';
import useSWR from 'swr';
import { useRef } from 'react';
import { useOptionalCloudAccount } from '@/renderer/components/settings/SettingsModal/CloudAccount/Provider';
import { MODEL_CATALOG_REFRESH_SPACING } from '@/renderer/components/settings/SettingsModal/CloudAccount/Panels/freshness';
import { isElectronDesktop } from '@/renderer/utils/platform';
import { accountMediaCatalog, accountMediaCatalogV2 } from '@/common/chat/document/creation/accountMedia';

/** Share the scoped, read-only directory without loading or changing creation preferences. */
export function useAccountMediaDirectory(enabled: boolean, cloudMenu: boolean) {
  const account = useOptionalCloudAccount();
  const accountId = account?.session?.state === 'connected' ? account.session.account.id : undefined;
  const desktop = enabled && isElectronDesktop();
  const active = desktop && !!accountId;
  const lastRead = useRef<{ scope: string; nextAt: number; pending: boolean } | undefined>(undefined);
  const models = useSWR(
    active && cloudMenu ? ['creation.account-media', account.scope] : null,
    async () => {
      if (!account) throw new Error('CLOUD_MEDIA_CATALOG_UNAVAILABLE');
      const read = { scope: account.scope, nextAt: Date.now() + MODEL_CATALOG_REFRESH_SPACING, pending: true };
      lastRead.current = read;
      try {
        const probe = await account.readOwned({ operation: 'mediaModelsV2' });
        const legacy = probe?.success === false && probe.code === 'CLOUD_MEDIA_CATALOG_V2_UNAVAILABLE';
        const result = legacy ? await account.readOwned({ operation: 'mediaModels' }) : probe;
        if (result?.success === false && result.code === 'CLOUD_RATE_LIMITED')
          read.nextAt = Math.max(
            read.nextAt,
            Date.now() + (result.retry_after ?? result.details?.retry_after ?? 60) * 1000
          );
        const parsed = result?.success && (legacy ? accountMediaCatalog : accountMediaCatalogV2).safeParse(result.data);
        if (!parsed || !parsed.success || parsed.data.account_id !== accountId)
          throw new Error('CLOUD_MEDIA_CATALOG_UNAVAILABLE');
        return { catalog: parsed.data, nextAt: read.nextAt };
      } catch {
        // Cache a failed observation too, so new-chat navigation keeps the same retry boundary.
        return { catalog: undefined, nextAt: read.nextAt };
      } finally {
        read.pending = false;
      }
    },
    {
      shouldRetryOnError: false,
      keepPreviousData: false,
      revalidateIfStale: false,
      revalidateOnFocus: false,
      revalidateOnReconnect: false,
      dedupingInterval: MODEL_CATALOG_REFRESH_SPACING,
    }
  );
  const unavailable = !!models.error || (!!models.data && !models.data.catalog);
  const catalog =
    active && !unavailable && models.data?.catalog?.account_id === accountId ? models.data.catalog : undefined;
  return {
    account,
    desktop,
    active,
    catalog,
    unavailable,
    loading: models.isValidating,
    refresh: (deliberate = true): void => {
      if (!active || !cloudMenu || models.isValidating) return;
      const read = lastRead.current;
      if (read?.scope === account.scope && read.pending) return;
      if (
        !deliberate &&
        Date.now() < Math.max(read?.scope === account.scope ? read.nextAt : 0, models.data?.nextAt ?? 0)
      )
        return;
      void models.mutate();
    },
  };
}

/** Keep unit labels, minimum-price hints and sub-cent precision consistent with the creation picker. */
export function useAccountMediaPrice() {
  const { t, i18n } = useTranslation();
  return (price?: AccountMediaPrice): string | undefined => {
    if (!price) return undefined;
    const amount = formatCurrency(price.usd, 'USD', i18n?.language, {
      currencyDisplay: 'narrowSymbol',
      minimumFractionDigits: 0,
      ...(price.usd > 0 && price.usd < 0.000001 ? { maximumSignificantDigits: 3 } : { maximumFractionDigits: 6 }),
    });
    const label = t(`guid.creation.media.price.${price.unit}`, { amount });
    return price.from === true ? t('guid.creation.media.price.from', { price: label }) : label;
  };
}
