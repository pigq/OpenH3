import React, { useState } from 'react';
import { Button, Modal } from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import type { CloudAccountData } from '@/common/types/platform/cloudAccount';
import { useCloudAccount } from '../Provider';
import { ProofForm } from '../ProofForm';
import { Computer, Refresh } from '@icon-park/react';
import { Sheet, Identifier } from './Display/Controls';
import s from './Display/Billing.module.css';
import { Field, Panel, ReadState, useSafeLabel } from './Wallet';
import { useCloudRead } from './useCloudRead';
import { formatAccountTime } from './format';
type Devices = Extract<NonNullable<CloudAccountData>, { items: { current: boolean }[] }>;
const isDevices = (data: CloudAccountData): data is Devices =>
  !!data && 'items' in data && Array.isArray(data.items) && data.items.every((item) => 'current' in item);
/** Share the current account’s device labels between usage and device settings. */
export function useDevices() {
  return useCloudRead({ operation: 'devices' }, isDevices);
}
/** Inspect signed-in devices and request explicit confirmation before removal. */
export function DevicesPanel() {
  const cloud = useCloudAccount();
  const devices = useDevices();
  const [selected, setSelected] = useState<string>();
  const current = devices.data?.items.find((d) => d.id === selected);
  const { t, i18n } = useTranslation();
  const label = useSafeLabel();
  const target = cloud.deviceTarget;
  return (
    <Panel title='devices'>
      <div className={s.toolbar}>
        <span className={s.note}>{t('settings.cloudAccount.devicesNotice')}</span>
        <Button type='text' size='small' icon={<Refresh />} onClick={devices.refresh}>
          {t('settings.cloudAccount.refreshDevices')}
        </Button>
      </div>
      <ReadState loading={devices.loading} failed={devices.failed} hasData={!!devices.data} />
      {!!devices.data?.items.length && (
        <div className={s.table}>
          {devices.data.items.map((device) => (
            <div className={s.deviceRow} key={device.id}>
              <span className={s.deviceIcon}>
                <Computer size={20} />
              </span>
              <div className={s.grow}>
                <div className={s.inline}>
                  <strong className={s.ellipsis} title={device.label}>
                    {device.label}
                  </strong>
                  {device.current && <span className={s.tag}>{t('settings.cloudAccount.currentDevice')}</span>}
                  {device.status !== 'active' && <span>{label(device.status)}</span>}
                </div>
                <div className={s.note}>
                  {t('settings.cloudAccount.lastActiveAt')} ·{' '}
                  {formatAccountTime(device.last_active_at, i18n?.language) ?? '—'}
                </div>
              </div>
              <div className={s.inline}>
                <Button size='small' type='text' onClick={() => setSelected(device.id)}>
                  {t('settings.cloudAccount.details')}
                </Button>
                <Button
                  size='small'
                  type='text'
                  status='danger'
                  disabled={device.status !== 'active' || cloud.busy}
                  aria-label={`${t('settings.cloudAccount.revoke')} ${device.label}`}
                  onClick={() => cloud.chooseDevice(device)}
                >
                  {t('settings.cloudAccount.revoke')}
                </Button>
              </div>
            </div>
          ))}
        </div>
      )}
      {current && (
        <Sheet title={current.label} onClose={() => setSelected(undefined)}>
          <Field name='deviceKind'>
            {t(`settings.cloudAccount.${current.current ? 'currentDevice' : 'otherDevice'}`)}
          </Field>
          <Field name='status'>{label(current.status)}</Field>
          <Field name='lastActiveAt'>{formatAccountTime(current.last_active_at, i18n?.language)}</Field>
          <Field name='expiresAt'>{formatAccountTime(current.expires_at, i18n?.language)}</Field>
          <Field name='createdAt'>{formatAccountTime(current.created_at, i18n?.language)}</Field>
          <Identifier label={t('settings.cloudAccount.deviceId')} value={current.id} />
        </Sheet>
      )}
      <Modal
        visible={!!target}
        title={t('settings.cloudAccount.revoke')}
        footer={null}
        onCancel={cloud.cancel}
        unmountOnExit
      >
        {target && (
          <>
            <div className='mb-16px [overflow-wrap:anywhere]'>
              {target.label} · {target.id}
            </div>
            {cloud.challenge && cloud.proofPurpose === 'device_revocation' ? (
              <ProofForm
                key={`${cloud.scope}:${cloud.challenge.challenge_id}`}
                challenge={cloud.challenge}
                purpose='device_revocation'
                busy={cloud.busy}
                retryAt={cloud.retryAt}
                onVerify={cloud.run}
                onCancel={cloud.cancel}
              />
            ) : (
              <div className='flex gap-8px'>
                <Button
                  status='danger'
                  loading={cloud.busy}
                  onClick={() => {
                    void cloud.run({ operation: 'revokeDevice', input: { device_id: target.id } });
                  }}
                >
                  {t('settings.cloudAccount.confirmRevoke')}
                </Button>
                <Button onClick={cloud.cancel}>{t('settings.cloudAccount.cancel')}</Button>
              </div>
            )}
          </>
        )}
      </Modal>
    </Panel>
  );
}
