import React, { useEffect, useState } from 'react';
import { Alert, Button, Spin } from '@arco-design/web-react';
import { ArrowLeft } from '@icon-park/react';
import { useTranslation } from 'react-i18next';
import { useCloudAccount } from './Provider';
import { AccountForm } from './AccountForm';
import { ProofForm } from './ProofForm';
import { ConnectedPanels } from './Panels';
import { CloudAccountAvatar, CloudAccountHeading } from './Identity';
import styles from './AccountSurface.module.css';

export const CloudAccount: React.FC<{ variant?: 'page' | 'modal'; balanceRequest?: string }> = ({
  variant = 'page',
  balanceRequest,
}) => {
  const cloud = useCloudAccount();
  const { t } = useTranslation();
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (cloud.retryAt <= Date.now()) return;
    setNow(Date.now());
    const timer = window.setInterval(() => {
      const current = Date.now();
      setNow(current);
      if (current >= cloud.retryAt) window.clearInterval(timer);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [cloud.retryAt]);
  useEffect(() => cloud.cancel, [cloud.cancel]);
  const session = cloud.session;
  const authPage = variant === 'page' && session?.state !== 'connected';
  const unavailable = session?.state === 'disabled' || session?.state === 'unconfigured';
  const error =
    cloud.error === 'CLOUD_RATE_LIMITED'
      ? 'rateLimited'
      : cloud.error === 'CLOUD_POLICY'
        ? 'unsupported'
        : cloud.error === 'CLOUD_VERIFICATION_FAILED'
          ? 'verificationFailed'
          : 'requestFailed';
  return (
    <section
      className={authPage ? `${styles.body} ${styles.pageAuth}` : 'w-full min-w-0 text-t-primary'}
      aria-label={t('settings.cloudAccount.title')}
    >
      {authPage && <CloudAccountHeading>{t('settings.cloudAccount.loginModalTitle')}</CloudAccountHeading>}
      {cloud.registered && session?.state !== 'connected' && (
        <Alert type='success' content={t('settings.cloudAccount.registered')} className='mb-16px' />
      )}
      {cloud.notice && (
        <Alert
          type={cloud.notice === 'catalogFailed' || cloud.notice === 'logoutUnconfirmed' ? 'warning' : 'info'}
          content={t(`settings.cloudAccount.${cloud.notice}`)}
          className='mb-16px'
        />
      )}
      {cloud.error && <Alert type='error' content={t(`settings.cloudAccount.${error}`)} className='mb-16px' />}
      {cloud.retryAt > now && (
        <div role='status' className='mb-16px text-t-secondary'>
          {t('settings.cloudAccount.retryAfter', { seconds: Math.ceil((cloud.retryAt - now) / 1000) })}
        </div>
      )}
      {!cloud.available ? (
        <Alert content={t('settings.cloudAccount.localOwnerPending')} />
      ) : unavailable ? (
        <Alert content={t(`settings.cloudAccount.${session.state}`)} />
      ) : session?.state === 'connected' ? (
        <>
          <div className='flex flex-wrap items-center justify-between gap-12px mb-16px'>
            {variant === 'page' && (
              <h2 className='m-0 text-22px font-600'>{t('settings.cloudAccount.accountBilling')}</h2>
            )}
            <div className='flex items-center gap-10px min-w-0'>
              <CloudAccountAvatar size={34} />
              <div className='min-w-0'>
                <div className='truncate font-500'>{session.account.display_name || session.account.username}</div>
                {session.account.email && (
                  <div className='truncate text-12px text-t-secondary'>{session.account.email}</div>
                )}
              </div>
              {variant === 'page' && (
                <Button
                  type='text'
                  size='small'
                  loading={cloud.busy}
                  onClick={() => void cloud.run({ operation: 'logout' })}
                >
                  {t('settings.cloudAccount.logout')}
                </Button>
              )}
            </div>
          </div>
          {variant === 'modal' ? (
            <div role='status' className='text-t-secondary'>
              {t('settings.cloudAccount.signingIn')}
            </div>
          ) : (
            <ConnectedPanels key={cloud.accountKey} balanceRequest={balanceRequest} />
          )}
        </>
      ) : (
        <>
          {session?.state === 'reauth_required' && (
            <Alert type='warning' content={t('settings.cloudAccount.reauthRequired')} className='mb-16px' />
          )}
          {cloud.capabilities?.anti_bot === 'unsupported_required' && (
            <Alert type='warning' content={t('settings.cloudAccount.antiBotRequired')} className='mb-16px' />
          )}
          {cloud.capabilities ? (
            <>
              {cloud.view === 'login' || cloud.view === 'register' ? (
                <div data-account-navigation='switch' role='group' aria-label={t('settings.cloudAccount.title')}>
                  {(['login', 'register'] as const).map((view) => (
                    <Button
                      key={view}
                      type='text'
                      aria-pressed={cloud.view === view}
                      onClick={() => {
                        if (cloud.view !== view) cloud.switchView(view);
                      }}
                    >
                      {t(`settings.cloudAccount.${view}`)}
                    </Button>
                  ))}
                </div>
              ) : (
                <div data-account-navigation='back'>
                  <Button
                    type='text'
                    size='small'
                    icon={<ArrowLeft size={14} />}
                    onClick={() => cloud.switchView('login')}
                  >
                    {t('settings.cloudAccount.backToLogin')}
                  </Button>
                </div>
              )}
              {cloud.view === 'proof' && cloud.challenge ? (
                <ProofForm
                  key={`${cloud.revision}:${cloud.challenge.challenge_id}`}
                  challenge={cloud.challenge}
                  purpose={cloud.proofPurpose ?? 'login'}
                  busy={cloud.busy}
                  retryAt={cloud.retryAt}
                  onVerify={cloud.run}
                  onCancel={cloud.cancel}
                />
              ) : (
                <AccountForm key={cloud.revision} />
              )}
            </>
          ) : (
            <Spin />
          )}
        </>
      )}
      {authPage && (
        <Button className='self-center mt-4px' size='small' type='text' onClick={cloud.reload}>
          {t('settings.cloudAccount.refresh')}
        </Button>
      )}
    </section>
  );
};
export default CloudAccount;
