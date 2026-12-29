import {
  isManagedAccountAuthRequired,
  OfficialFailure,
} from '@/renderer/components/settings/SettingsModal/CloudAccount/History/Failure';
import { agentErrorDisplayCode } from '@/renderer/components/settings/SettingsModal/CloudAccount/History/agentErrorPresentation';
import {
  diagnosticText,
  MANAGED_ERROR_KEYS,
  managedDiagnostic,
} from '@/renderer/components/settings/SettingsModal/CloudAccount/History/managedDiagnostic';
/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import type { IMessageTips } from '@/common/chat/chatLib';
import { Button, Collapse, Message, Tag } from '@arco-design/web-react';
import { Attention, CheckOne, Copy, Info } from '@icon-park/react';
import { copyText } from '@/renderer/utils/ui/clipboard';
import classNames from 'classnames';
import React, { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import MarkdownView from '@renderer/components/Markdown';
import ButlerDiagnoseButton from '@renderer/components/base/ButlerDiagnoseButton';
import FeedbackButton from '@renderer/components/base/FeedbackButton';
import CollapsibleContent from '@renderer/components/chat/CollapsibleContent';
import { iconColors } from '@/renderer/styles/colors';

// One entry per `IMessageTips['type']`. `info` was missing, and the render
// falls back to `warning`, so every informational tip was drawn with the alarm
// icon — a backend that deliberately downgrades a notice to Info still reached
// the user as a warning.
export const icon = {
  success: <CheckOne theme='filled' size='16' fill={iconColors.success} className='m-t-2px' />,
  info: <Info theme='filled' size='16' strokeLinejoin='bevel' className='m-t-2px' fill={iconColors.brand} />,
  warning: <Attention theme='filled' size='16' strokeLinejoin='bevel' className='m-t-2px' fill={iconColors.warning} />,
  error: <Attention theme='filled' size='16' strokeLinejoin='bevel' className='m-t-2px' fill={iconColors.danger} />,
};

const useFormatContent = (content: string) => {
  return useMemo(() => {
    try {
      const json = JSON.parse(content);
      return {
        json: true,
        data: json,
      };
    } catch {
      return { data: content };
    }
  }, [content]);
};

const ownershipColor = {
  aionui: 'red',
  user_agent: 'orange',
  user_llm_provider: 'arcoblue',
  unknown_upstream: 'gray',
};

const transientManagedErrorCodes = new Set([
  'USER_LLM_PROVIDER_RATE_LIMITED',
  'USER_LLM_PROVIDER_TIMEOUT',
  'USER_LLM_PROVIDER_NETWORK_ERROR',
  'USER_LLM_PROVIDER_GATEWAY_ERROR',
  'USER_LLM_PROVIDER_EMPTY_RESPONSE',
  'UNKNOWN_UPSTREAM_ERROR',
]);

export const isRetryableManagedTip = (message: IMessageTips): boolean => {
  const error = message.content.error;
  const diagnostic = managedDiagnostic(message);
  // Retained images require a compatible selection, and invalid attachments
  // need user edits. Never replay either failure with the original files.
  if (diagnostic?.reason === 'image_unavailable' || diagnostic?.reason === 'image_invalid') return false;
  // A timeout or broken stream does not establish that a request was rejected.
  // Only preflight failures can offer the existing manual resend action.
  if (diagnostic !== undefined && diagnostic?.stage !== 'catalog' && diagnostic?.stage !== 'binding') return false;
  return (
    message.content.type === 'error' &&
    message.model_source?.kind === 'cloud_account' &&
    error?.retryable === true &&
    transientManagedErrorCodes.has(error.code ?? '')
  );
};

export type ManagedRecoveryAction = {
  kind: 'resend' | 'prefill';
  disabled: boolean;
  loading: boolean;
  onClick: () => void;
};

const resolveAgentTipBody = (
  content: string,
  code: IMessageTips['content']['code'],
  params: IMessageTips['content']['params'],
  t: ReturnType<typeof useTranslation>['t']
) => {
  if (!code) return content;
  return t(`conversation.agentTip.codes.${code}.body`, {
    ...params,
    defaultValue: content,
  });
};

type MessageTipsProps = { message: IMessageTips; recoveryAction?: ManagedRecoveryAction };

const MessageTipsBody: React.FC<MessageTipsProps> = ({ message, recoveryAction }) => {
  const { t } = useTranslation();
  const { content, type, code, params } = message.content;
  const structuredError = type === 'error' ? message.content.error : undefined;
  const localizedTipBody = resolveAgentTipBody(content, code, params, t);
  const { json, data } = useFormatContent(localizedTipBody);

  const displayContent = json ? '' : localizedTipBody;
  // The report chip stays hidden for errors that opt out via
  // feedback_recommended=false (user-environment problems the team can't fix),
  // but the Butler chip shows on every error — environment issues are exactly
  // what the Butler diagnoses best.
  const shouldShowButler = type === 'error';
  const shouldShowFeedback = type === 'error' && structuredError?.feedback_recommended !== false;
  const diagnostic = managedDiagnostic(message);
  const managedAccount =
    type === 'error' && (message.model_source?.kind === 'cloud_account' || diagnostic !== undefined);

  if (type === 'error') {
    const diagnosis = diagnostic ? MANAGED_ERROR_KEYS[diagnostic.reason] : undefined;
    const safeDetails = diagnostic ? diagnosticText(diagnostic) : undefined;
    const managedRetryable = isRetryableManagedTip(message);
    const action = managedRetryable ? recoveryAction : undefined;
    const displayErrorCode = agentErrorDisplayCode(message, diagnostic);
    const errorCode = diagnostic === undefined ? structuredError?.code : displayErrorCode;
    const managedAuthRequired = managedAccount && isManagedAccountAuthRequired(structuredError);
    const managedSettingsRequired =
      managedAccount &&
      (errorCode === 'USER_LLM_PROVIDER_CONFIG_ERROR' ||
        errorCode === 'USER_LLM_PROVIDER_ENDPOINT_NOT_FOUND' ||
        errorCode === 'USER_LLM_PROVIDER_PERMISSION_DENIED');
    const managedNetworkError = managedAccount && errorCode === 'USER_LLM_PROVIDER_NETWORK_ERROR';
    const managedTimeout = managedRetryable && errorCode === 'USER_LLM_PROVIDER_TIMEOUT';
    const ownership = structuredError?.ownership;
    const title = diagnosis
      ? t(`conversation.agentError.${diagnosis}.title`)
      : managedRetryable && !managedTimeout
        ? t('conversation.agentError.managedRecovery.title')
        : displayErrorCode
          ? t(`conversation.agentError.codes.${displayErrorCode}.title`, {
              defaultValue: t('conversation.agentError.fallbackTitle'),
            })
          : t('conversation.agentError.fallbackTitle');
    const body = diagnosis
      ? t(`conversation.agentError.${diagnosis}.body`)
      : managedTimeout
        ? t('conversation.agentError.codes.USER_LLM_PROVIDER_TIMEOUT.body')
        : managedRetryable
          ? t(
              action?.kind === 'resend'
                ? 'conversation.agentError.managedRecovery.resendBody'
                : 'conversation.agentError.managedRecovery.body'
            )
          : managedAuthRequired
            ? t('settings.cloudAccount.reauthRequired')
            : managedSettingsRequired
              ? t('settings.cloudAccount.managedNotice')
              : managedNetworkError
                ? t('conversation.agentError.resolution.retry')
                : displayErrorCode
                  ? t(
                      structuredError?.workspacePath
                        ? `conversation.agentError.codes.${displayErrorCode}.bodyWithPath`
                        : `conversation.agentError.codes.${displayErrorCode}.body`,
                      {
                        workspacePath: structuredError?.workspacePath,
                        defaultValue: t('conversation.agentError.fallbackBody'),
                      }
                    )
                  : t('conversation.agentError.fallbackBody');
    const ownershipLabel =
      ownership && !managedAccount
        ? t(`conversation.agentError.ownership.${ownership}`, {
            defaultValue: t('conversation.agentError.ownership.unknown_upstream'),
          })
        : null;
    // Permanent failures have distinct recovery steps (sign-in, model, context,
    // parameters); a generic "needs configuration" chip obscures those steps.
    const retryHint =
      diagnostic === undefined && !managedRetryable && structuredError?.retryable === true
        ? t('conversation.agentError.retryable')
        : null;
    const providerConfigurationResolution =
      managedAccount &&
      (structuredError?.resolution?.kind === 'check_provider_credentials' ||
        structuredError?.resolution?.kind === 'check_provider_base_url');
    const resolutionHint =
      diagnostic === undefined &&
      structuredError?.resolution &&
      !managedRetryable &&
      !managedAuthRequired &&
      !providerConfigurationResolution &&
      !managedNetworkError
        ? `${t('conversation.agentError.resolutionPrefix')}${t(
            `conversation.agentError.resolution.${structuredError.resolution.kind}`
          )}`
        : null;
    const detailParts = [
      errorCode && diagnostic?.stage !== 'admission' ? `${t('conversation.agentError.errorCode')}: ${errorCode}` : '',
      diagnostic !== undefined
        ? safeDetails
        : structuredError?.detail || structuredError?.message || (json ? JSON.stringify(data, null, 2) : content),
    ].filter(Boolean);
    const feedbackTags: Record<string, string> = {};
    if (errorCode) {
      feedbackTags.agent_error_code = errorCode;
    }
    if (ownership) {
      feedbackTags.agent_error_ownership = ownership;
    }
    if (structuredError?.retryable !== undefined) {
      feedbackTags.agent_error_retryable = String(structuredError.retryable);
    }
    if (structuredError?.resolution?.kind) {
      feedbackTags.agent_error_resolution = structuredError.resolution.kind;
    }
    const feedbackExtra = {
      agent_error: {
        ...(errorCode ? { code: errorCode } : {}),
        ...(ownership ? { ownership } : {}),
        ...(structuredError?.retryable !== undefined ? { retryable: structuredError.retryable } : {}),
        ...(structuredError?.feedback_recommended !== undefined
          ? { feedback_recommended: structuredError.feedback_recommended }
          : {}),
        ...(structuredError?.resolution ? { resolution: structuredError.resolution } : {}),
        ...(diagnostic === undefined && structuredError?.rawError ? { rawError: structuredError.rawError } : {}),
      },
    };

    return (
      <div className='w-full'>
        <div className='bg-message-tips rd-8px p-x-12px p-y-10px flex flex-col gap-8px'>
          <div className='flex items-start gap-6px'>
            {icon.error}
            <div className='flex-1 min-w-0 flex flex-col gap-6px'>
              {(ownershipLabel || retryHint) && (
                <div className='flex flex-wrap items-center gap-6px'>
                  {ownershipLabel && (
                    <Tag size='small' color={ownership ? ownershipColor[ownership] : 'gray'}>
                      {ownershipLabel}
                    </Tag>
                  )}
                  {retryHint && (
                    <Tag size='small' color={structuredError?.retryable ? 'green' : 'gray'}>
                      {retryHint}
                    </Tag>
                  )}
                </div>
              )}
              <div className='font-500 text-t-primary [word-break:break-word]'>{title}</div>
              {body && <div className='text-t-secondary whitespace-break-spaces [word-break:break-word]'>{body}</div>}
              {action && (
                <div>
                  <Button
                    type='primary'
                    size='small'
                    disabled={action.disabled}
                    loading={action.loading}
                    onClick={action.onClick}
                  >
                    {t(
                      action.kind === 'resend'
                        ? 'conversation.agentError.managedRecovery.resend'
                        : 'conversation.agentError.managedRecovery.prefill'
                    )}
                  </Button>
                </div>
              )}
              {resolutionHint && (
                <div className='text-t-secondary whitespace-break-spaces [word-break:break-word]'>{resolutionHint}</div>
              )}
              {detailParts.length > 0 && (
                <Collapse bordered={false} className='bg-transparent' defaultActiveKey={[]}>
                  <Collapse.Item
                    name='technical-details'
                    header={<span className='text-12px text-t-tertiary'>{t('common.technical_details')}</span>}
                  >
                    <div className='text-t-tertiary text-12px whitespace-break-spaces [word-break:break-word]'>
                      {detailParts.join('\n')}
                    </div>
                  </Collapse.Item>
                </Collapse>
              )}
            </div>
          </div>
          {shouldShowButler && (
            <div className='flex flex-wrap justify-end items-center gap-4px'>
              {safeDetails && (
                <Button
                  type='text'
                  size='small'
                  icon={<Copy size={14} />}
                  onClick={async (event) => {
                    event.stopPropagation();
                    try {
                      await copyText(safeDetails);
                      Message.success(t('messages.copySuccess'));
                    } catch {
                      Message.error(t('messages.copyFailed'));
                    }
                  }}
                >
                  {t('conversation.agentError.managed.copyDiagnostics')}
                </Button>
              )}
              <ButlerDiagnoseButton errorText={[title, body, ...detailParts].filter(Boolean).join('\n')} />
              {shouldShowFeedback && (
                <FeedbackButton
                  module='conversation-session'
                  feedbackTags={structuredError ? feedbackTags : undefined}
                  feedbackExtra={structuredError ? feedbackExtra : undefined}
                />
              )}
            </div>
          )}
        </div>
      </div>
    );
  }

  if (type === 'info') {
    return (
      <div className='w-full'>
        <div className='p-x-12px p-y-4px'>
          <div className='text-center text-13px text-t-secondary whitespace-break-spaces [word-break:break-word]'>
            {localizedTipBody}
          </div>
        </div>
      </div>
    );
  }

  if (json)
    return (
      <div className='w-full'>
        <div className={classNames('bg-message-tips rd-8px p-x-12px p-y-8px flex flex-col gap-4px')}>
          <div className='flex items-start gap-4px'>
            {icon[type] || icon.warning}
            <div className='flex-1 min-w-0'>
              <MarkdownView>{`\`\`\`json\n${JSON.stringify(data, null, 2)}\n\`\`\``}</MarkdownView>
            </div>
          </div>
        </div>
      </div>
    );
  return (
    <div className='w-full'>
      <div className={classNames('bg-message-tips rd-8px  p-x-12px p-y-8px flex flex-col gap-4px')}>
        <div className='flex items-start gap-4px'>
          {icon[type] || icon.warning}
          <div className='flex-1 min-w-0'>
            <CollapsibleContent maxHeight={48} defaultCollapsed={true} useMask={true}>
              <span className='whitespace-break-spaces text-t-primary [word-break:break-word]'>{displayContent}</span>
            </CollapsibleContent>
          </div>
        </div>
        {shouldShowButler && (
          <div className='flex justify-end'>
            <ButlerDiagnoseButton errorText={displayContent} />
            {shouldShowFeedback && <FeedbackButton module='conversation-session' />}
          </div>
        )}
      </div>
    </div>
  );
};

const MessageTips: React.FC<MessageTipsProps> = ({ message, recoveryAction }) => (
  <div className='min-w-0 w-full'>
    <MessageTipsBody message={message} recoveryAction={recoveryAction} />
    <OfficialFailure message={message} />
  </div>
);
export default MessageTips;
