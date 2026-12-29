import React, { useContext, useState } from 'react';
import { Button, Collapse } from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import type { CloudQuota, CloudQuotaView, CloudWallet } from '@/common/types/platform/cloudAccount';
import { useCloudAccount } from '../Provider';
import { formatAccountAmount, formatAccountTime } from './format';

import { Help, Plus } from '@icon-park/react';
import { MaskToggle, MoneyVisibility, Sheet } from './Display/Controls';
import { AccountStatusBar } from './Display/StatusBar';
import s from './Display/Billing.module.css';

/** Mask personal funds without changing account data. */
export function useAmount() {
  const { hidden } = useContext(MoneyVisibility);
  return (value?: CloudQuota | null) => (hidden ? '••••' : formatAccountAmount(value));
}
export const Details: React.FC<React.PropsWithChildren<{ title?: string }>> = ({ title = 'details', children }) => {
  const { t } = useTranslation();
  return (
    <Collapse bordered={false} lazyload={false} className='min-w-0'>
      <Collapse.Item name='details' header={t(`settings.cloudAccount.${title}`)}>
        <div className='flex flex-col gap-4px min-w-0'>{children}</div>
      </Collapse.Item>
    </Collapse>
  );
};
const known = new Set([
  'batch_updates_enabled',
  'consume_logging_disabled',
  'unsupported_log_database',
  'native_inference_unavailable',
  'limited',
  'committed_snapshot',
  'reset_pending',
  'not_reconciled',
  'unsupported_verification',
  'none',
  'standard',
  'claude_ttl',
  'openai_ttl',
  'token',
  'request',
  'dynamic_expression',
  'available',
  'unavailable',
  'unlimited',
  'expired',
  'active',
  'revoked',
  'unknown',
  'debit',
  'credit',
  'consume',
  'refund',
  'wallet',
  'subscription',
  'subscription_first',
  'wallet_first',
  'subscription_only',
  'wallet_only',
  'text',
  'image',
  'audio',
  'video',
  'ambiguous_model_protocol',
]);
export const useSafeLabel = () => {
  const { t } = useTranslation();
  return (value?: string) =>
    t(`settings.cloudAccount.${value === 'expired' ? 'deviceExpired' : value && known.has(value) ? value : 'unknown'}`);
};
export const Field: React.FC<{ name: string; children?: React.ReactNode }> = ({ name, children }) => {
  const { t } = useTranslation();
  return (
    <div className={s.field}>
      <span className='text-t-secondary'>{t(`settings.cloudAccount.${name}`)}</span>
      <span>{children ?? t('settings.cloudAccount.unavailable')}</span>
    </div>
  );
};
export const ReadState: React.FC<{ loading: boolean; failed: boolean; hasData: boolean }> = ({
  loading,
  failed,
  hasData,
}) => {
  const { t } = useTranslation();
  if (!loading && !failed) return null;
  return (
    <div role='status' className='text-12px text-t-secondary'>
      {loading
        ? t('settings.cloudAccount.loading')
        : failed
          ? t(`settings.cloudAccount.${hasData ? 'stale' : 'readFailed'}`)
          : null}
    </div>
  );
};
export function Panel({ title, children }: React.PropsWithChildren<{ title: string }>) {
  const { t } = useTranslation();
  return (
    <section data-cloud-panel={title} aria-label={t(`settings.cloudAccount.${title}`)} className={s.panel}>
      {children}
    </section>
  );
}
const QuotaView: React.FC<{ name: string; value?: CloudQuotaView }> = ({ name, value }) => {
  const label = useSafeLabel();
  const amount = useAmount();
  return (
    <Field name={name}>
      {value?.status === 'available' || value?.status === 'limited'
        ? (amount(value.amount) ?? label('unavailable'))
        : label(value?.status)}
    </Field>
  );
};
/**
 * Spendable money is zero or below and nothing else can fund use: wallet-only billing,
 * or a subscription read that succeeded and shows no remaining allowance. Unknown subscriptions make no claim.
 */
function isEmptyBalance(wallet: CloudWallet): boolean {
  const balance = wallet.wallet_balance;
  if (wallet.billing_preference === 'subscription_only') return false;
  if (balance.status !== 'available' && balance.status !== 'limited') return false;
  const money = Number(balance.amount?.display_amount?.amount);
  if (!Number.isFinite(money) || money > 0) return false;
  if (wallet.billing_preference === 'wallet_only') return true;
  if (wallet.subscriptions.status !== 'available') return false;
  return wallet.subscriptions.items.every((item) => {
    const remaining = Number(item.remaining?.display_amount?.amount);
    return !item.unlimited && Number.isFinite(remaining) && remaining <= 0;
  });
}
const waves = (
  <svg
    className={s.waves}
    viewBox='0 0 740 192'
    preserveAspectRatio='none'
    aria-hidden='true'
    fill='none'
    stroke='currentColor'
  >
    {Array.from({ length: 42 }, (_, index) => {
      const t = index / 41;
      return (
        <path
          key={index}
          opacity={0.24 + 0.3 * Math.sin(Math.PI * t)}
          d={`M0 ${195 - 63 * t} C160 ${26 + 98 * t} 212 ${11 + 196 * t} 389 ${80 + 82 * t} S585 ${185 - 225 * t} 776 ${-30 + 121 * t}`}
        />
      );
    })}
  </svg>
);
/** Display the server balance and keep subscriptions and device limits separate. */
export function WalletPanel({ onTopUp }: { onTopUp: () => void }) {
  const cloud = useCloudAccount();
  const { t, i18n } = useTranslation();
  const label = useSafeLabel();
  const { hidden } = useContext(MoneyVisibility);
  const amount = useAmount();
  const [details, setDetails] = useState(false);
  const wallet = cloud.wallet;
  const balance = wallet?.wallet_balance;
  const value =
    balance?.status === 'available' || balance?.status === 'limited' ? balance.amount?.display_amount : undefined;
  return (
    <Panel title='wallet'>
      <div className={s.hero}>
        {waves}
        <div className={s.toolbar}>
          <div className={s.inline}>
            {t('settings.cloudAccount.walletBalance')} (USD) <MaskToggle />
          </div>
          <AccountStatusBar />
        </div>
        <div className={s.balance}>
          {value ? (
            hidden ? (
              '••••'
            ) : (
              <bdi>{value.amount.startsWith('-') ? '−$' + value.amount.slice(1) : '$' + value.amount}</bdi>
            )
          ) : (
            <span>
              {cloud.walletLoading
                ? '—'
                : label(
                    balance?.status === 'available' || balance?.status === 'limited' ? 'unavailable' : balance?.status
                  )}
            </span>
          )}
        </div>
        <ReadState loading={cloud.walletLoading} failed={cloud.walletFailed} hasData={!!wallet} />
        {balance?.reason && <span className={s.note}>{label(balance.reason)}</span>}
        {wallet && isEmptyBalance(wallet) && (
          <span className='text-12px text-warning'>{t('settings.cloudAccount.emptyBalance')}</span>
        )}
        <div className={s.inline}>
          <Button type='primary' size='large' icon={<Plus size={16} />} onClick={onTopUp}>
            {t('settings.cloudAccount.topUp')}
          </Button>
          <Button type='text' icon={<Help size={16} />} onClick={() => setDetails(true)}>
            {t('settings.cloudAccount.billingHelp')}
          </Button>
        </div>
      </div>
      {wallet &&
        (wallet.device_limit.status === 'limited' ||
          wallet.device_limit.reason ||
          wallet.subscriptions.items.length > 0 ||
          wallet.billing_preference === 'subscription_only') && (
          <div className={s.inline}>
            {wallet.device_limit.status === 'limited' && <QuotaView name='deviceLimit' value={wallet.device_limit} />}
            {wallet.device_limit.reason && <span>{label(wallet.device_limit.reason)}</span>}
            {(wallet.subscriptions.items.length > 0 || wallet.billing_preference === 'subscription_only') && (
              <Button type='text' onClick={() => setDetails(true)}>
                {t('settings.cloudAccount.subscriptions')} · {label(wallet.billing_preference)}
              </Button>
            )}
          </div>
        )}
      {details && (
        <Sheet title={t('settings.cloudAccount.billingHelp')} onClose={() => setDetails(false)}>
          <div>{t('settings.cloudAccount.quotaExplanation')}</div>
          <div>{t('settings.cloudAccount.noTaskAccounting')}</div>
          <div>{t('settings.cloudAccount.settlementNotice')}</div>
          {wallet && (
            <>
              <Field name='billingPreference'>{label(wallet.billing_preference)}</Field>
              <QuotaView name='deviceLimit' value={wallet.device_limit} />
              <h3 className={s.title}>{t('settings.cloudAccount.subscriptions')}</h3>
              {wallet.subscriptions.status !== 'available'
                ? label(wallet.subscriptions.status)
                : wallet.subscriptions.items.length === 0 && t('settings.cloudAccount.noSubscriptions')}
              {wallet.subscriptions.items.map((item) => (
                <div key={item.id} className={s.block}>
                  <Field name='allowance'>{item.unlimited ? label('unlimited') : amount(item.remaining)}</Field>
                  <Field name='used'>{amount(item.used)}</Field>
                  <Field name='walletOverflow'>
                    {t(`settings.cloudAccount.${item.allow_wallet_overflow ? 'yes' : 'no'}`)}
                  </Field>
                  <Field name='allowanceState'>{label(item.allowance_state)}</Field>
                  <Field name='expiresAt'>{formatAccountTime(item.expires_at, i18n?.language)}</Field>
                  <Field name='nextResetAt'>{formatAccountTime(item.next_reset_at, i18n?.language)}</Field>
                  <Field name='subscriptionId'>{item.id}</Field>
                </div>
              ))}
              <Details title='supportDetails'>
                <Field name='asOf'>{formatAccountTime(wallet.as_of, i18n?.language)}</Field>
                <Field name='readStartedAt'>{formatAccountTime(wallet.read_started_at, i18n?.language)}</Field>
              </Details>
            </>
          )}
        </Sheet>
      )}
    </Panel>
  );
}
