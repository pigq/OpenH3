import type { AgentStreamErrorInfo, IMessageTips } from '@/common/chat/chatLib';
import { isKnownAgentErrorCode } from '@/renderer/pages/conversation/platforms/acp/buildSendFailureError';
import { managedDiagnostic } from './managedDiagnostic';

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
export const agentErrorDisplayCode = (
  message: IMessageTips,
  diagnostic = managedDiagnostic(message)
): string | undefined => {
  const error = message.content.error;
  if (diagnostic !== undefined) return isKnownAgentErrorCode(error?.code) ? error?.code : undefined;
  return message.model_source?.kind === 'cloud_account' &&
    error?.code === 'USER_LLM_PROVIDER_AUTH_FAILED' &&
    !isManagedAccountAuthRequired(error)
    ? 'USER_LLM_PROVIDER_GATEWAY_ERROR'
    : error?.code;
};
