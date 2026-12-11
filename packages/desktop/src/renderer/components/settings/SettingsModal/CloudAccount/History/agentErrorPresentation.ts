import type { AgentStreamErrorInfo, IMessageTips } from '@/common/chat/chatLib';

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

/** Share the user-facing classification across the message and progress summary. */
export const agentErrorDisplayCode = (message: IMessageTips): string | undefined => {
  const error = message.content.error;
  return message.model_source?.kind === 'cloud_account' &&
    error?.code === 'USER_LLM_PROVIDER_AUTH_FAILED' &&
    !isManagedAccountAuthRequired(error)
    ? 'USER_LLM_PROVIDER_GATEWAY_ERROR'
    : error?.code;
};
