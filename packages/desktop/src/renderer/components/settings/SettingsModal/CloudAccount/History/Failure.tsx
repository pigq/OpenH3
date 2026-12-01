import React from 'react';
import { Button } from '@arco-design/web-react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import type { AgentStreamErrorInfo, TMessage } from '@/common/chat/chatLib';
import { useOptionalCloudAccount } from '../Provider';

const LOCAL_ACCOUNT_AUTH_MESSAGES = new Set([
  'Managed account authentication required',
  'Managed account binding changed',
  'Managed account invocation cancelled',
]);

/** Native account failures use fixed messages; a supplier 401 carries no login evidence. */
export const isManagedAccountAuthRequired = (error: AgentStreamErrorInfo | undefined): boolean =>
  error?.code === 'USER_LLM_PROVIDER_AUTH_FAILED' &&
  (LOCAL_ACCOUNT_AUTH_MESSAGES.has(error.message) ||
    (typeof error.detail === 'string' && LOCAL_ACCOUNT_AUTH_MESSAGES.has(error.detail)));

export const OfficialFailure: React.FC<{ message: TMessage }> = ({ message }) => {
  if (message.model_source?.kind !== 'cloud_account' || message.type !== 'tips' || message.content.type !== 'error')
    return null;
  if (message.content.error?.code === 'CLOUD_ACCOUNT_INSUFFICIENT_BALANCE') return <RecoveryActions />;
  if (isManagedAccountAuthRequired(message.content.error)) return <AccountAction signIn />;
  if (
    message.content.error?.code === 'USER_LLM_PROVIDER_AUTH_FAILED' ||
    message.content.error?.code === 'USER_LLM_PROVIDER_PERMISSION_DENIED' ||
    message.content.error?.code === 'USER_LLM_PROVIDER_CONFIG_ERROR' ||
    message.content.error?.code === 'USER_LLM_PROVIDER_ENDPOINT_NOT_FOUND'
  )
    return <AccountAction />;
  return null;
};
export const RecoveryActions: React.FC = () => {
  const cloud = useOptionalCloudAccount();
  const { t } = useTranslation();
  return (
    <div className='text-12px text-t-secondary mt-8px'>
      <div className='flex flex-wrap gap-8px'>
        {cloud?.session?.state === 'connected' && (
          <Button size='small' onClick={cloud.refreshWallet}>
            {t('settings.cloudAccount.refreshWallet')}
          </Button>
        )}
        <AccountAction />
      </div>
    </div>
  );
};
const AccountAction: React.FC<{ signIn?: boolean }> = ({ signIn }) => {
  const navigate = useNavigate();
  const { t } = useTranslation();
  return (
    <Button
      size='small'
      onClick={() => {
        void navigate('/settings/cloud-account');
      }}
    >
      {t(signIn ? 'settings.cloudAccount.login' : 'settings.cloudAccount.title')}
    </Button>
  );
};
