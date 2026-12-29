/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 *
 * Verifies MessageTips only renders the FeedbackButton on error tips and
 * wires it to module=conversation-session.
 */

import React from 'react';
// Match the desktop bootstrap for Arco's React 19 message portals.
import '@arco-design/web-react/lib/_util/react-19-adapter';
import { Message } from '@arco-design/web-react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const enConversation = JSON.parse(
  readFileSync(
    path.join(process.cwd(), 'packages/desktop/src/renderer/services/i18n/locales/en-US/conversation.json'),
    'utf8'
  )
);

const i18nConfig = JSON.parse(
  readFileSync(path.join(process.cwd(), 'packages/desktop/src/common/config/i18n-config.json'), 'utf8')
) as { supportedLanguages: string[] };

const supportedLocaleNames = i18nConfig.supportedLanguages;

const resolveConversationKey = (key: string): unknown => {
  if (!key.startsWith('conversation.')) return undefined;

  return key
    .replace(/^conversation\./, '')
    .split('.')
    .reduce<unknown>((current, part) => {
      if (!current || typeof current !== 'object') return undefined;
      return (current as Record<string, unknown>)[part];
    }, enConversation);
};

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { defaultValue?: string }) => {
      const value = resolveConversationKey(key);
      return typeof value === 'string' ? value : (options?.defaultValue ?? key);
    },
    i18n: { language: 'en' },
  }),
}));

const openFeedbackMock = vi.fn(() => Promise.resolve());
const recovery = vi.hoisted(() => ({ refreshWallet: vi.fn(), navigate: vi.fn() }));
vi.mock('react-router-dom', () => ({ useNavigate: () => recovery.navigate }));
vi.mock('@/renderer/components/settings/SettingsModal/CloudAccount/Provider', () => ({
  useOptionalCloudAccount: () => ({ session: { state: 'connected' }, refreshWallet: recovery.refreshWallet }),
}));
vi.mock('@/renderer/hooks/context/FeedbackContext', () => ({
  useFeedback: () => ({ openFeedback: openFeedbackMock }),
}));

// CollapsibleContent uses ResizeObserver and runtime theme context — stub it
// so tests don't have to pull in the entire theme provider tree.
vi.mock('@renderer/components/chat/CollapsibleContent', () => ({
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

// MarkdownView pulls in a heavy markdown pipeline — replace with a passthrough.
vi.mock('@renderer/components/Markdown', () => ({
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

import MessageTips from '@/renderer/pages/conversation/Messages/components/MessageTips';
import type { AgentStreamErrorInfo, IMessageTips } from '@/common/chat/chatLib';
import { transformMessage } from '@/common/chat/chatLib';
import { normalizeDbMessage } from '@/renderer/pages/conversation/Messages/hooks';
import { projectWorkProgress } from '@/renderer/pages/conversation/PlanBar/workProgress';
import { workProgressFailureReason } from '@/renderer/pages/conversation/PlanBar/summarizeWorkProgress';
import { MANAGED_ERROR_KEYS } from '@/renderer/components/settings/SettingsModal/CloudAccount/History/managedDiagnostic';
import type { TFunction } from 'i18next';

const requiredAgentErrorCodes = [
  'AIONUI_CONVERSATION_BUSY',
  'USER_AGENT_HANDSHAKE_FAILED',
  'USER_AGENT_HANDSHAKE_TIMEOUT',
  'USER_AGENT_ACP_INIT_FAILED',
  'USER_AGENT_PROTOCOL_PARSE_ERROR',
  'USER_AGENT_INVALID_REQUEST',
  'USER_AGENT_RESOURCE_NOT_FOUND',
  'USER_AGENT_PROTOCOL_ERROR',
  'USER_AGENT_PROTOCOL_MISMATCH',
  'USER_AGENT_NO_PREVIOUS_SESSION',
  'USER_AGENT_OPENCLAW_GATEWAY_UNREACHABLE',
  'USER_AGENT_COMMAND_NOT_FOUND',
  'USER_AGENT_MISSING_ENV',
  'USER_LLM_PROVIDER_AWS_SSO_EXPIRED',
  'USER_LLM_PROVIDER_PERMISSION_DENIED',
  'USER_LLM_PROVIDER_BILLING_REQUIRED',
  'USER_LLM_PROVIDER_UNSUPPORTED_MODEL',
  'USER_LLM_PROVIDER_ENDPOINT_NOT_FOUND',
  'USER_LLM_PROVIDER_INVALID_REQUEST',
  'USER_LLM_PROVIDER_INVALID_TOOL_SCHEMA',
  'USER_LLM_PROVIDER_CONTEXT_TOO_LARGE',
  'USER_LLM_PROVIDER_EMPTY_RESPONSE',
] as const;

const requiredAgentTipCodes = [
  'ACP_EMPTY_TURN',
  'ACP_EMPTY_TURN_MAX_TOKENS',
  'ACP_EMPTY_TURN_MAX_TURN_REQUESTS',
  'ACP_EMPTY_TURN_REFUSAL',
] as const;

const buildTips = (
  type: IMessageTips['content']['type'],
  content = 'boom',
  error?: AgentStreamErrorInfo,
  extra?: Pick<IMessageTips['content'], 'code' | 'params'>
): IMessageTips =>
  ({
    id: 'tip-1',
    type: 'tips',
    content: { type, content, ...(error ? { error } : {}), ...extra },
  }) as IMessageTips;

describe('Managed text error diagnostics', () => {
  const detail = {
    type: 'openh3_managed_v1',
    stage: 'streaming',
    reason: 'interrupted',
    time_ms: 1797305912000,
    model: 'org/model-v2.3:2026+text',
    protocol: 'chat_completions',
    request_id: '20261215062110830652871A3mLn7nA4T9RuP3i',
    status: 200,
  };
  const source = {
    kind: 'cloud_account' as const,
    issuer: 'private-issuer',
    subject: 'private-user',
    provider_id: 'private-provider',
    model: 'private-selection',
    protocol: 'Responses',
  };
  const failure = (data = JSON.stringify(detail)): IMessageTips => ({
    ...buildTips('error', 'private prompt', {
      code: 'USER_LLM_PROVIDER_GATEWAY_ERROR',
      message: 'private message',
      rawError: { message: 'private arguments', stack: 'private reasoning' },
      retryable: true,
      detail: data,
      resolution: { kind: 'check_provider_credentials' },
    }),
    model_source: source,
  });
  beforeEach(() => {
    vi.stubGlobal('__APP_VERSION__', '3.1.8');
    vi.stubGlobal('isSecureContext', true);
  });
  afterEach(() => {
    Message.clear();
    cleanup();
    vi.unstubAllGlobals();
  });

  const routedTip = (row: IMessageTips, route: 'error' | 'tips' | 'history' | 'unbound') => {
    const data =
      route === 'history'
        ? { ...row.content, content: row.content.error!.message }
        : { ...row.content, source: 'send_failed', code: 'BAD_GATEWAY' };
    const message =
      route === 'history' || route === 'unbound'
        ? normalizeDbMessage({
            ...row,
            model_source: route === 'history' ? source : null,
            content: JSON.stringify(data),
          } as unknown as IMessageTips)
        : transformMessage({
            type: route,
            data: route === 'error' ? row.content.error : data,
            model_source: source,
            conversation_id: 'conversation',
            msg_id: 'failure',
          });
    if (message?.type !== 'tips') throw new Error('expected error tip');
    expect(message.model_source).toEqual(route === 'unbound' ? null : source);
    return message;
  };

  it.each(['tips', 'history', 'unbound'] as const)('shows the same safe diagnosis on the %s path', async (route) => {
    const user = userEvent.setup();
    const message = routedTip(failure(), route);
    render(<MessageTips message={message} />);
    expect(screen.getByText('Reply interrupted')).toBeInTheDocument();
    expect(screen.queryByText(/automatically retried|API key/i)).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Copy diagnostics' }));
    expect(JSON.parse(await navigator.clipboard.readText())).toEqual({ ...detail, client_version: '3.1.8' });
    expect(await screen.findByText('messages.copySuccess')).toBeVisible();
    await user.click(screen.getByText('common.technical_details'));
    expect(document.body).toHaveTextContent('USER_LLM_PROVIDER_GATEWAY_ERROR');
    expect(document.body).toHaveTextContent(detail.request_id);
    expect(document.body).not.toHaveTextContent('private');
    const snapshot = projectWorkProgress([message], { isProcessing: false, hydrated: true, pendingConfirmations: 0 });
    expect(workProgressFailureReason(snapshot, resolveConversationKey as TFunction)).toBe('Reply interrupted');
    expect(JSON.stringify(snapshot)).not.toMatch(/private|request_id/);
  });

  const admission = { ...detail, reason: 'history_rejected', stage: 'admission', status: 400 };
  const historyRejection = [
    admission,
    'Conversation history couldn’t be used',
    /conversation is saved.*if you can’t continue here/i,
  ] as const;
  const inputRejection = [
    { ...admission, reason: 'input_rejected', protocol: 'responses', request_id: null },
    'Invalid input',
    /check your message and any attachments/i,
  ] as const;
  const admissionTip = (data: string): IMessageTips => {
    const message = failure(data);
    message.content.error!.code = 'USER_LLM_PROVIDER_INVALID_REQUEST';
    message.content.error!.retryable = false;
    return message;
  };

  it.each([
    ['error', ...historyRejection],
    ['error', ...inputRejection],
    ['history', ...historyRejection],
    ['history', ...inputRejection],
    ['tips', ...historyRejection],
    ['unbound', ...inputRejection],
  ] as const)(
    'explains an admission rejection on the %s path without replay %#',
    async (route, data, title, guidance) => {
      const user = userEvent.setup();
      const message = routedTip(admissionTip(JSON.stringify(data)), route);
      const onClick = vi.fn();
      render(
        <MessageTips message={message} recoveryAction={{ kind: 'resend', onClick, disabled: false, loading: false }} />
      );
      expect(screen.getByText(title)).toBeVisible();
      expect(screen.getByText(guidance)).toBeVisible();
      expect(document.body).toHaveTextContent(
        'This request didn’t reach the model service, so you weren’t charged for it.'
      );
      expect(screen.queryByRole('button', { name: /Send again|settings.cloudAccount/ })).toBeNull();
      await user.click(screen.getByText('common.technical_details'));
      expect(document.body).toHaveTextContent(data.reason);
      expect(document.body).toHaveTextContent('"stage": "admission"');
      expect(document.body).not.toHaveTextContent(/private|USER_LLM_PROVIDER|provider rejected|API key|balance/i);
      await user.click(screen.getByRole('button', { name: 'Copy diagnostics' }));
      expect(JSON.parse(await navigator.clipboard.readText())).toEqual({ ...data, client_version: '3.1.8' });
      expect(onClick).not.toHaveBeenCalled();
      const snapshot = projectWorkProgress([message], { isProcessing: false, hydrated: true, pendingConfirmations: 0 });
      expect(workProgressFailureReason(snapshot, resolveConversationKey as TFunction)).toBe(title);
      expect(JSON.stringify(snapshot)).not.toMatch(/private|request_id/);
    }
  );

  it.each([
    { stage: 'request' },
    { stage: 'projection', reason: 'input_rejected' },
    { reason: 'history_incompatible' },
    { reason: 'invalid' },
    { status: 401 },
    { status: null, reason: 'input_rejected' },
    { request_id: undefined },
    { model: 'sk-private' },
    { model: 'org/mytoken:private' },
  ])('rejects inconsistent or incomplete admission metadata %#', (fields) => {
    render(<MessageTips message={admissionTip(JSON.stringify({ ...admission, ...fields }))} />);
    expect(screen.queryByRole('button', { name: 'Copy diagnostics' })).toBeNull();
    fireEvent.click(screen.getByText('common.technical_details'));
    expect(document.body).not.toHaveTextContent(/weren’t charged|private|openh3_managed_v1/);
  });

  it('does not claim a free request for BYOK, conflicting codes, duplicate fields or other managed 400s', () => {
    const data = JSON.stringify(admission);
    const byok = admissionTip(data);
    byok.model_source = { kind: 'byok', provider_id: 'own', provider: 'own', model: 'own', protocol: 'Responses' };
    const view = render(<MessageTips message={byok} />);
    expect(screen.getByText(enConversation.agentError.codes.USER_LLM_PROVIDER_INVALID_REQUEST.title)).toBeVisible();
    for (const message of [failure(data), admissionTip(data.replace('{', '{"status":500,'))]) {
      view.rerender(<MessageTips message={message} />);
      expect(screen.queryByRole('button', { name: 'Copy diagnostics' })).toBeNull();
      expect(document.body).not.toHaveTextContent(/weren’t charged/);
    }
    view.rerender(
      <MessageTips message={admissionTip(JSON.stringify({ ...admission, stage: 'request', reason: 'invalid' }))} />
    );
    expect(screen.getByText('Invalid request or response')).toBeVisible();
    expect(document.body).not.toHaveTextContent(/weren’t charged/);
  });

  it.each([
    ['image_invalid', 'Image attachment unavailable', /20 MiB/],
    ['image_unavailable', 'Image input no longer available', /conversation history is preserved/i],
  ] as const)('shows safe guidance for %s without a resend action', async (reason, title, guidance) => {
    const user = userEvent.setup();
    const data = { ...detail, stage: 'binding', reason, request_id: null, status: null };
    const message = failure(JSON.stringify(data));
    const onClick = vi.fn();
    render(
      <MessageTips message={message} recoveryAction={{ kind: 'resend', onClick, disabled: false, loading: false }} />
    );
    expect(screen.getByText(title)).toBeVisible();
    expect(screen.getByText(guidance)).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Send again' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Copy diagnostics' }));
    expect(JSON.parse(await navigator.clipboard.readText())).toEqual({ ...data, client_version: '3.1.8' });
    expect(onClick).not.toHaveBeenCalled();
    expect(document.body).not.toHaveTextContent('private');
  });

  it('distinguishes a managed output limit from a long prompt and does not offer replay', () => {
    const message = failure(JSON.stringify({ ...detail, reason: 'output_limit' }));
    message.content.error!.code = 'USER_LLM_PROVIDER_CONTEXT_TOO_LARGE';
    render(
      <MessageTips
        message={message}
        recoveryAction={{ kind: 'resend', onClick: vi.fn(), disabled: false, loading: false }}
      />
    );
    expect(screen.getByText('Model output limit reached')).toBeVisible();
    expect(screen.getByText(/ask the model to continue/i)).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Send again' })).toBeNull();
    const snapshot = projectWorkProgress([message], { isProcessing: false, hydrated: true, pendingConfirmations: 0 });
    expect(workProgressFailureReason(snapshot, resolveConversationKey as TFunction)).toBe('Model output limit reached');
  });

  it('keeps unknown metadata empty and offers account recovery on a verified sign-in failure', async () => {
    const user = userEvent.setup();
    const data = {
      ...detail,
      reason: 'login_required',
      stage: 'catalog',
      model: null,
      protocol: null,
      status: null,
      request_id: null,
    };
    const message = failure(JSON.stringify(data));
    message.content.error!.code = 'USER_LLM_PROVIDER_AUTH_FAILED';
    render(<MessageTips message={message} />);
    expect(screen.getByRole('button', { name: 'settings.cloudAccount.login' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Copy diagnostics' }));
    expect(JSON.parse(await navigator.clipboard.readText())).toEqual({ ...data, client_version: '3.1.8' });
  });

  it('offers sign-in guidance on unbound preflight errors without enabling resend or wallet actions', () => {
    const message = failure(JSON.stringify({ ...detail, reason: 'login_required', stage: 'binding', protocol: null }));
    message.model_source = null;
    message.content.error!.code = 'USER_LLM_PROVIDER_AUTH_FAILED';
    render(<MessageTips message={message} />);
    expect(screen.getByText('Sign in again')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'settings.cloudAccount.refreshWallet' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Send again' })).not.toBeInTheDocument();
  });

  it('reports clipboard denial without exposing the exception or modifying the message', async () => {
    const user = userEvent.setup();
    const write = vi
      .spyOn(navigator.clipboard, 'writeText')
      .mockRejectedValueOnce(new Error('private clipboard error'));
    try {
      render(<MessageTips message={failure()} />);
      await user.click(screen.getByRole('button', { name: 'Copy diagnostics' }));
      expect(await screen.findByText('messages.copyFailed')).toBeVisible();
      expect(document.body).not.toHaveTextContent('private');
      expect(screen.getByText('Reply interrupted')).toBeVisible();
    } finally {
      write.mockRestore();
    }
  });

  it.each([
    { reason: 'private' },
    { stage: 'private' },
    { protocol: 'Responses' },
    { request_id: 'private' },
    { request_id: detail.request_id + 'x' },
    { request_id: 'x' + detail.request_id.slice(1) },
    { status: '403' },
    { status: 600 },
    { status: 200.5 },
    { time_ms: -1 },
    { time_ms: 1.5 },
    { time_ms: Number.MAX_SAFE_INTEGER + 1 },
    { model: 'private prompt' },
    { model: 'sk-private-key' },
    { model: 'org/sk-proj-private' },
    { model: 'eyJprivate' },
    { model: 'Bearer:private' },
    { model: 'https://private' },
    { model: 'a'.repeat(161) },
    { model: undefined },
    { channel: 'private' },
  ])('suppresses malformed or unsafe managed diagnostics %#', (fields) => {
    render(<MessageTips message={failure(JSON.stringify({ ...detail, ...fields }))} />);
    expect(screen.queryByRole('button', { name: 'Copy diagnostics' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('common.technical_details'));
    expect(document.body).not.toHaveTextContent(/private|openh3_managed_v1/);
  });

  it('never promotes BYOK errors or free-form text to a managed diagnosis', () => {
    const message = failure();
    message.model_source = { kind: 'byok', provider_id: 'own', provider: 'own', model: 'own', protocol: 'Responses' };
    const view = render(<MessageTips message={message} />);
    expect(screen.getByText(enConversation.agentError.codes.USER_LLM_PROVIDER_GATEWAY_ERROR.title)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Copy diagnostics' })).not.toBeInTheDocument();
    view.rerender(<MessageTips message={{ ...buildTips('error', JSON.stringify(detail)), model_source: source }} />);
    expect(screen.queryByRole('button', { name: 'Copy diagnostics' })).not.toBeInTheDocument();
    // Legacy history classification may repeat arbitrary message text in error.detail.
    const legacy = normalizeDbMessage({
      ...message,
      model_source: null,
      content: JSON.stringify({
        type: 'error',
        source: 'send_failed',
        code: 'BAD_GATEWAY',
        content: JSON.stringify(detail),
      }),
    } as unknown as IMessageTips);
    if (legacy.type !== 'tips') throw new Error('expected error tip');
    view.rerender(<MessageTips message={legacy} />);
    expect(screen.queryByRole('button', { name: 'Copy diagnostics' })).not.toBeInTheDocument();
    expect(screen.getByText(enConversation.agentError.codes.UNKNOWN_UPSTREAM_ERROR.title)).toBeInTheDocument();
  });

  it('does not suppress a custom error mentioning the diagnostic version', () => {
    const providerText = 'Vendor rejected openh3_managed_v1';
    render(<MessageTips message={{ ...failure(providerText), model_source: null }} />);
    fireEvent.click(screen.getByText('common.technical_details'));
    expect(document.body).toHaveTextContent(providerText);
    expect(screen.queryByRole('button', { name: 'Copy diagnostics' })).not.toBeInTheDocument();
  });

  it('only exposes validated metadata even if the raw error code contains a secret', async () => {
    const message = failure();
    message.content.error!.code = 'private tool payload';
    const user = userEvent.setup();
    render(<MessageTips message={message} />);
    await user.click(screen.getByText('common.technical_details'));
    expect(document.body).not.toHaveTextContent('private');
    await user.click(screen.getByText('settings.oneClickFeedback'));
    expect(JSON.stringify(openFeedbackMock.mock.lastCall)).not.toContain('private');
    expect(
      JSON.stringify(projectWorkProgress([message], { isProcessing: false, hydrated: true, pendingConfirmations: 0 }))
    ).not.toContain('private');
  });

  it('keeps malformed managed data out of feedback and the copy action', async () => {
    const user = userEvent.setup();
    render(<MessageTips message={failure('{"type":"openh3_managed_v1","model":"private')} />);
    expect(screen.queryByRole('button', { name: 'Copy diagnostics' })).not.toBeInTheDocument();
    await user.click(screen.getByText('common.technical_details'));
    expect(document.body).not.toHaveTextContent(/private|openh3_managed_v1/);
    await user.click(screen.getByText('settings.oneClickFeedback'));
    expect(JSON.stringify(openFeedbackMock.mock.lastCall)).not.toContain('private');
  });
});

describe('MessageTips — FeedbackButton wiring', () => {
  it('shows the trusted native balance refusal as an actionable account error', () => {
    const message = buildTips('error', 'Cloud account balance is insufficient', {
      message: 'Cloud account balance is insufficient',
      code: 'CLOUD_ACCOUNT_INSUFFICIENT_BALANCE',
      ownership: 'user_llm_provider',
      retryable: false,
      feedback_recommended: false,
      resolution: { kind: 'check_provider_billing' },
    });
    message.model_source = {
      kind: 'cloud_account',
      issuer: 'fixture',
      subject: '42',
      provider_id: 'official',
      model: 'original',
      protocol: 'chat_completions',
    };
    render(<MessageTips message={message} />);
    expect(screen.getByText('Cloud account balance is insufficient')).toBeInTheDocument();
    expect(
      screen.getByText(
        'Check your account balance and top up if a payment method is available. Send the request again manually after adding funds.'
      )
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'settings.cloudAccount.refreshWallet' })).toBeInTheDocument();
    expect(screen.queryByText('settings.cloudAccount.failureUnknown')).not.toBeInTheDocument();
  });

  it('shows an actionable tool capability reason without inferring any official charge', () => {
    const message = buildTips('error', 'safe capability refusal', {
      message: 'safe capability refusal',
      code: 'USER_LLM_PROVIDER_TOOL_CAPABILITY',
      ownership: 'user_llm_provider',
      retryable: false,
      resolution: { kind: 'change_model', target: 'provider_settings' },
    });
    message.model_source = {
      kind: 'cloud_account',
      issuer: 'fixture',
      subject: '42',
      provider_id: 'official',
      model: 'text',
      protocol: 'Responses',
    };
    render(<MessageTips message={message} />);
    expect(
      screen.getByText(
        'This text-only model cannot continue tool history, or its verified tool support changed. Choose a tools-capable model or start a new conversation.'
      )
    ).toBeInTheDocument();
    expect(screen.queryByText('settings.cloudAccount.failureUnknown')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'settings.cloudAccount.refreshWallet' })).not.toBeInTheDocument();
    expect(screen.queryByText('Model provider billing is required')).not.toBeInTheDocument();
  });

  it.each([
    ['USER_LLM_PROVIDER_AUTH_FAILED', false, 'check_provider_credentials'],
    ['USER_LLM_PROVIDER_PERMISSION_DENIED', false, 'check_provider_credentials'],
    ['USER_LLM_PROVIDER_INVALID_REQUEST', false, 'send_feedback'],
    ['USER_LLM_PROVIDER_MODEL_NOT_FOUND', false, 'change_model'],
    ['USER_LLM_PROVIDER_CONTEXT_TOO_LARGE', false, 'reduce_context'],
    ['USER_LLM_PROVIDER_CONFIG_ERROR', false, 'check_provider_base_url'],
    ['USER_LLM_PROVIDER_ENDPOINT_NOT_FOUND', false, 'check_provider_base_url'],
    ['USER_LLM_PROVIDER_RATE_LIMITED', true, 'retry'],
    ['USER_LLM_PROVIDER_TIMEOUT', true, 'retry'],
    ['USER_LLM_PROVIDER_NETWORK_ERROR', true, 'check_provider_base_url'],
    ['USER_LLM_PROVIDER_GATEWAY_ERROR', true, 'retry'],
  ] as const)('shows the classified managed %s after retries finish', (code, retryable, resolution) => {
    const message = buildTips('error', 'Managed provider request failed', {
      message: 'Managed provider request failed',
      code,
      ownership: 'user_llm_provider',
      retryable,
      feedback_recommended: false,
      resolution: { kind: resolution },
    });
    message.model_source = {
      kind: 'cloud_account',
      issuer: 'fixture',
      subject: '42',
      provider_id: 'official',
      model: 'original',
      protocol: 'Responses',
    };
    render(<MessageTips message={message} />);

    const displayCode = code === 'USER_LLM_PROVIDER_AUTH_FAILED' ? 'USER_LLM_PROVIDER_GATEWAY_ERROR' : code;
    expect(
      screen.getByText(
        retryable && code !== 'USER_LLM_PROVIDER_TIMEOUT'
          ? 'Could not finish the reply'
          : enConversation.agentError.codes[displayCode].title
      )
    ).toBeInTheDocument();
    expect(screen.queryByText('Retryable')).not.toBeInTheDocument();
    expect(screen.queryByText('settings.cloudAccount.failureUnknown')).not.toBeInTheDocument();
    expect(screen.queryByText(/Check the model provider API key/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Base URL/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'settings.cloudAccount.refreshWallet' })).not.toBeInTheDocument();
    if (code === 'USER_LLM_PROVIDER_TIMEOUT') {
      expect(screen.getByText(enConversation.agentError.codes.USER_LLM_PROVIDER_TIMEOUT.body)).toBeInTheDocument();
      expect(screen.queryByText(enConversation.agentError.managedRecovery.body)).not.toBeInTheDocument();
    }
    if (code === 'USER_LLM_PROVIDER_AUTH_FAILED') {
      expect(screen.queryByText('settings.cloudAccount.reauthRequired')).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'settings.cloudAccount.login' })).not.toBeInTheDocument();
      expect(
        screen.queryByText(enConversation.agentError.codes.USER_LLM_PROVIDER_AUTH_FAILED.title)
      ).not.toBeInTheDocument();
      expect(
        screen.getByText(enConversation.agentError.codes.USER_LLM_PROVIDER_GATEWAY_ERROR.body)
      ).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'settings.cloudAccount.title' }));
      expect(recovery.navigate).toHaveBeenCalledWith('/settings/cloud-account');
    }
  });

  it('offers one manual resend for the latest retryable managed failure and disables it during a turn', async () => {
    const message = buildTips('error', 'Provider failed', {
      message: 'Provider failed',
      code: 'USER_LLM_PROVIDER_GATEWAY_ERROR',
      retryable: true,
    });
    message.model_source = {
      kind: 'cloud_account',
      issuer: 'fixture',
      subject: '42',
      provider_id: 'official',
      model: 'original',
      protocol: 'Responses',
    };
    const resend = vi.fn();
    const action = { kind: 'resend' as const, onClick: resend, disabled: true, loading: false };
    const { rerender } = render(<MessageTips message={message} recoveryAction={action} />);
    expect(screen.getByRole('button', { name: 'Send again' })).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'Send again' }));
    expect(resend).not.toHaveBeenCalled();

    rerender(<MessageTips message={message} recoveryAction={{ ...action, disabled: false }} />);
    await userEvent.click(screen.getByRole('button', { name: 'Send again' }));
    expect(resend).toHaveBeenCalledTimes(1);

    rerender(<MessageTips message={{ ...message, model_source: null }} recoveryAction={action} />);
    expect(screen.queryByRole('button', { name: 'Send again' })).not.toBeInTheDocument();
    rerender(
      <MessageTips
        message={{ ...message, content: { ...message.content, error: { message: 'Permanent', retryable: false } } }}
        recoveryAction={action}
      />
    );
    expect(screen.queryByRole('button', { name: 'Send again' })).not.toBeInTheDocument();
  });

  it.each([
    'Managed account authentication required',
    'Managed account binding changed',
    'Managed account invocation cancelled',
  ])('uses sign-in recovery for trusted local account evidence: %s', (messageText) => {
    const message = buildTips('error', messageText, {
      message: messageText,
      code: 'USER_LLM_PROVIDER_AUTH_FAILED',
      retryable: false,
      feedback_recommended: false,
      resolution: { kind: 'check_provider_credentials', target: 'provider_settings' },
    });
    message.model_source = {
      kind: 'cloud_account',
      issuer: 'fixture',
      subject: '42',
      provider_id: 'official',
      model: 'original',
      protocol: 'Responses',
    };
    render(<MessageTips message={message} />);
    expect(screen.getByText(enConversation.agentError.codes.USER_LLM_PROVIDER_AUTH_FAILED.title)).toBeInTheDocument();
    expect(screen.getByText('settings.cloudAccount.reauthRequired')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'settings.cloudAccount.login' }));
    expect(recovery.navigate).toHaveBeenCalledWith('/settings/cloud-account');
    expect(screen.queryByText('Retryable')).not.toBeInTheDocument();
  });

  it('does not infer a local account expiry from a phrase embedded in upstream diagnostics', () => {
    const message = buildTips('error', 'The model provider rejected the request', {
      message: 'The model provider rejected the request',
      code: 'USER_LLM_PROVIDER_AUTH_FAILED',
      detail: 'API error 401: Managed account authentication required by the supplier',
      retryable: false,
    });
    message.model_source = {
      kind: 'cloud_account',
      issuer: 'fixture',
      subject: '42',
      provider_id: 'official',
      model: 'original',
      protocol: 'Responses',
    };
    render(<MessageTips message={message} />);
    expect(screen.queryByText('settings.cloudAccount.reauthRequired')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'settings.cloudAccount.login' })).not.toBeInTheDocument();
  });
  beforeEach(() => {
    openFeedbackMock.mockClear();
    recovery.navigate.mockClear();
  });

  afterEach(() => {
    cleanup();
  });
  it.each(['plain', 'json', 'structured'] as const)(
    'keeps the %s managed failure separate from authoritative wallet refusals',
    (shape) => {
      recovery.refreshWallet.mockClear();
      recovery.navigate.mockClear();
      const message = buildTips(
        'error',
        shape === 'json' ? '{"error":"insufficient funds"}' : 'insufficient funds',
        shape === 'structured'
          ? {
              message: 'insufficient funds',
              code: 'USER_LLM_PROVIDER_BILLING_REQUIRED',
              ownership: 'user_llm_provider',
              resolution: { kind: 'check_provider_billing', target: 'provider_settings' },
            }
          : undefined
      );
      message.model_source = {
        kind: 'cloud_account',
        issuer: 'fixture',
        subject: '42',
        provider_id: 'official',
        model: 'original',
        protocol: 'Responses',
      };
      const view = render(<MessageTips message={message} />);
      expect(screen.queryByText('settings.cloudAccount.failureUnknown')).not.toBeInTheDocument();
      expect(screen.queryByText('settings.cloudAccount.manualByok')).not.toBeInTheDocument();
      if (shape === 'structured') {
        expect(screen.getByText('Model provider billing is required')).toBeInTheDocument();
        expect(screen.getByText(/needs active billing, credits, or quota/)).toBeInTheDocument();
      } else {
        expect(screen.getByText('The agent could not reply')).toBeInTheDocument();
      }
      expect(screen.getByText('common.technical_details').closest('.arco-collapse-item')).not.toHaveClass(
        'arco-collapse-item-active'
      );
      fireEvent.click(screen.getByText('common.technical_details'));
      expect(screen.getAllByText(/insufficient funds/).length).toBeGreaterThan(0);
      expect(screen.queryByRole('button', { name: 'settings.cloudAccount.refreshWallet' })).not.toBeInTheDocument();
      view.rerender(<MessageTips message={{ ...message, model_source: null }} />);
      expect(screen.queryByText('settings.cloudAccount.failureUnknown')).not.toBeInTheDocument();
      expect(recovery.refreshWallet).not.toHaveBeenCalled();
    }
  );
  it('preserves ordinary BYOK billing diagnosis and resolution', () => {
    const message = buildTips('error', 'supplier said insufficient balance', {
      message: 'supplier said insufficient balance',
      code: 'USER_LLM_PROVIDER_BILLING_REQUIRED',
      ownership: 'user_llm_provider',
      resolution: { kind: 'check_provider_billing', target: 'provider_settings' },
    });
    message.model_source = { kind: 'byok', provider_id: 'own', provider: 'Own', model: 'own', protocol: 'Responses' };
    render(<MessageTips message={message} />);
    expect(screen.getByText('Model provider billing is required')).toBeInTheDocument();
    expect(
      screen.getByText(
        'The selected provider needs active billing, credits, or quota before it can complete this request.'
      )
    ).toBeInTheDocument();
    expect(screen.getByText(/Check the model provider balance, credits, or quota/)).toBeInTheDocument();
    expect(screen.queryByText('settings.cloudAccount.failureUnknown')).not.toBeInTheDocument();
  });

  it('does not render FeedbackButton on success tips', () => {
    render(<MessageTips message={buildTips('success')} />);
    expect(screen.queryByText('settings.oneClickFeedback')).not.toBeInTheDocument();
  });

  it('does not render FeedbackButton on warning tips', () => {
    render(<MessageTips message={buildTips('warning')} />);
    expect(screen.queryByText('settings.oneClickFeedback')).not.toBeInTheDocument();
  });

  it('does not render FeedbackButton on info tips', () => {
    render(<MessageTips message={buildTips('info')} />);
    expect(screen.queryByText('settings.oneClickFeedback')).not.toBeInTheDocument();
  });

  it('renders FeedbackButton when tip type is error', () => {
    render(<MessageTips message={buildTips('error')} />);
    expect(screen.getByText('settings.oneClickFeedback')).toBeInTheDocument();
  });

  it('click opens feedback with module=conversation-session', async () => {
    const user = userEvent.setup();
    render(<MessageTips message={buildTips('error')} />);
    await user.click(screen.getByText('settings.oneClickFeedback'));

    expect(openFeedbackMock).toHaveBeenCalledTimes(1);
    expect(openFeedbackMock).toHaveBeenCalledWith({
      module: 'conversation-session',
      autoScreenshot: true,
    });
  });

  it('renders FeedbackButton on JSON-formatted error content too', async () => {
    const user = userEvent.setup();
    render(<MessageTips message={buildTips('error', '{"code":500}')} />);
    await user.click(screen.getByText('settings.oneClickFeedback'));
    expect(openFeedbackMock).toHaveBeenCalledWith({
      module: 'conversation-session',
      autoScreenshot: true,
    });
  });

  it('click opens feedback with structured agent error metadata', async () => {
    const user = userEvent.setup();
    render(
      <MessageTips
        message={buildTips('error', 'raw provider 401', {
          message: 'raw provider 401',
          code: 'USER_LLM_PROVIDER_AUTH_FAILED',
          ownership: 'user_llm_provider',
          detail: 'Provider returned 401.',
          retryable: false,
          feedback_recommended: true,
          resolution: {
            kind: 'check_provider_credentials',
            target: 'provider_settings',
          },
        })}
      />
    );

    await user.click(screen.getByText('settings.oneClickFeedback'));

    expect(openFeedbackMock).toHaveBeenCalledWith({
      module: 'conversation-session',
      autoScreenshot: true,
      tags: {
        agent_error_code: 'USER_LLM_PROVIDER_AUTH_FAILED',
        agent_error_ownership: 'user_llm_provider',
        agent_error_retryable: 'false',
        agent_error_resolution: 'check_provider_credentials',
      },
      extra: {
        agent_error: {
          code: 'USER_LLM_PROVIDER_AUTH_FAILED',
          ownership: 'user_llm_provider',
          retryable: false,
          feedback_recommended: true,
          resolution: {
            kind: 'check_provider_credentials',
            target: 'provider_settings',
          },
        },
      },
    });
  });

  it('hides FeedbackButton but keeps ButlerDiagnoseButton when structured error opts out of feedback', () => {
    render(
      <MessageTips
        message={buildTips('error', 'raw provider 401', {
          message: 'raw provider 401',
          code: 'USER_LLM_PROVIDER_AUTH_FAILED',
          ownership: 'user_llm_provider',
          detail: 'Provider returned 401.',
          retryable: false,
          feedback_recommended: false,
          resolution: {
            kind: 'check_provider_credentials',
            target: 'provider_settings',
          },
        })}
      />
    );

    // User-environment errors don't funnel to the report modal…
    expect(screen.queryByText('settings.oneClickFeedback')).not.toBeInTheDocument();
    // …but the Butler chip stays: these are exactly what it diagnoses best.
    expect(screen.getByText('settings.talkToButler.solveWithButler')).toBeInTheDocument();
  });

  it('carries the rawError diagnostic summary into the feedback extra for internal errors', async () => {
    const user = userEvent.setup();
    render(
      <MessageTips
        message={buildTips('error', 'Something went wrong, please try again.', {
          message: 'Something went wrong, please try again.',
          code: 'AIONUI_INTERNAL_ERROR',
          ownership: 'aionui',
          detail: 'Something went wrong, please try again.',
          retryable: true,
          feedback_recommended: true,
          rawError: {
            name: 'Error',
            message: 'connect ECONNREFUSED 127.0.0.1:8080',
            code: 'ECONNREFUSED',
            stack: 'Error: connect ECONNREFUSED\n    at frame',
          },
        })}
      />
    );

    await user.click(screen.getByText('settings.oneClickFeedback'));

    const call = openFeedbackMock.mock.calls[0][0] as { extra: { agent_error: { rawError?: unknown } } };
    expect(call.extra.agent_error.rawError).toEqual({
      name: 'Error',
      message: 'connect ECONNREFUSED 127.0.0.1:8080',
      code: 'ECONNREFUSED',
      stack: 'Error: connect ECONNREFUSED\n    at frame',
    });
  });

  it('renders HTML-like error text as literal text', () => {
    const { container } = render(<MessageTips message={buildTips('error', '<strong>boom</strong>')} />);

    expect(container.querySelector('strong')).not.toBeInTheDocument();
    expect(screen.queryByText('<strong>boom</strong>')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /common.technical_details/ }));
    expect(screen.getByText('<strong>boom</strong>')).toBeInTheDocument();
  });

  it('renders localized info tips as plain text without icon or feedback', () => {
    const { container } = render(
      <MessageTips
        message={buildTips('info', '', undefined, {
          code: 'ACP_EMPTY_TURN',
          params: { provider: 'OpenCode' },
        })}
      />
    );

    expect(screen.getByText('This request produced no visible reply.')).toBeInTheDocument();
    expect(screen.queryByText('settings.oneClickFeedback')).not.toBeInTheDocument();
    expect(container.querySelector('svg')).not.toBeInTheDocument();
  });

  it('renders the same localized copy for command empty turns', () => {
    render(
      <MessageTips
        message={buildTips('info', '', undefined, {
          code: 'ACP_EMPTY_TURN',
        })}
      />
    );

    expect(screen.getByText('This request produced no visible reply.')).toBeInTheDocument();
  });

  it('renders localized warning tips from code-only payloads', () => {
    render(
      <MessageTips
        message={buildTips('warning', '', undefined, {
          code: 'ACP_EMPTY_TURN_MAX_TOKENS',
        })}
      />
    );

    expect(
      screen.getByText("This request hit the model's output token limit before any visible reply was produced.")
    ).toBeInTheDocument();
  });

  it('renders classified provider errors with friendly copy and feedback', () => {
    render(
      <MessageTips
        message={buildTips('error', 'raw provider 401', {
          message: 'raw provider 401',
          code: 'USER_LLM_PROVIDER_AUTH_FAILED',
          ownership: 'user_llm_provider',
          detail: 'Provider returned 401.',
          retryable: false,
          feedback_recommended: false,
        })}
      />
    );

    expect(screen.getByText('Model provider authentication failed')).toBeInTheDocument();
    expect(screen.getByText(/rejected the API key or account credentials/)).toBeInTheDocument();
    expect(screen.getByText('Model provider')).toBeInTheDocument();
    expect(screen.queryByText('Needs configuration')).not.toBeInTheDocument();
    expect(screen.queryByText('settings.oneClickFeedback')).not.toBeInTheDocument();
  });

  it('renders AWS SSO provider auth code as localized user guidance', () => {
    render(
      <MessageTips
        message={buildTips('error', 'The model provider rejected the request', {
          message: 'The model provider rejected the request',
          code: 'USER_LLM_PROVIDER_AWS_SSO_EXPIRED',
          ownership: 'user_llm_provider',
          retryable: false,
          feedback_recommended: false,
          resolution: {
            kind: 'check_provider_credentials',
            target: 'provider_settings',
          },
        })}
      />
    );

    expect(
      screen.getByText(
        "Your AWS SSO session has expired. Run 'aws sso login' for the matching profile, then send the message again."
      )
    ).toBeInTheDocument();
    expect(screen.queryByText('settings.oneClickFeedback')).not.toBeInTheDocument();
  });

  it('renders structured error resolution guidance', () => {
    render(
      <MessageTips
        message={buildTips('error', 'raw provider billing error', {
          message: 'raw provider billing error',
          code: 'USER_LLM_PROVIDER_BILLING_REQUIRED',
          ownership: 'user_llm_provider',
          detail: 'Provider billing limit exceeded.',
          retryable: false,
          feedback_recommended: false,
          resolution: {
            kind: 'check_provider_billing',
            target: 'provider_settings',
          },
        })}
      />
    );

    expect(screen.getByText('Suggestion: Check the model provider balance, credits, or quota.')).toBeInTheDocument();
  });

  it('renders billing-required provider errors from i18n instead of backend fallback text', () => {
    render(
      <MessageTips
        message={buildTips('error', 'backend billing required fallback', {
          message: 'backend billing required fallback',
          code: 'USER_LLM_PROVIDER_BILLING_REQUIRED',
          ownership: 'user_llm_provider',
          detail: 'Provider billing check failed.',
          retryable: false,
          feedback_recommended: false,
        })}
      />
    );

    expect(screen.getByText('Model provider billing is required')).toBeInTheDocument();
    expect(screen.getByText(/needs active billing, credits, or quota/)).toBeInTheDocument();
    expect(screen.queryByText('backend billing required fallback')).not.toBeInTheDocument();
  });

  it('renders OpenClaw Gateway unreachable errors with localized recovery guidance', () => {
    render(
      <MessageTips
        message={buildTips('error', 'backend fallback should not be primary copy', {
          message: 'OpenClaw Gateway is not reachable',
          code: 'USER_AGENT_OPENCLAW_GATEWAY_UNREACHABLE',
          ownership: 'user_agent',
          detail:
            'OpenClaw Gateway is not running or cannot be reached at 127.0.0.1:18789.\n\nStart OpenClaw Gateway and try again. You can run:\nopenclaw gateway status\nopenclaw gateway start',
          retryable: true,
          feedback_recommended: false,
          resolution: {
            kind: 'check_agent_installation',
            target: 'agent_settings',
          },
        })}
      />
    );

    expect(screen.getByText('OpenClaw Gateway is not reachable')).toBeInTheDocument();
    expect(screen.getAllByText(/OpenClaw Gateway is not running/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/openclaw gateway status/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/openclaw gateway start/).length).toBeGreaterThan(0);
    expect(screen.getByText('Agent')).toBeInTheDocument();
    expect(screen.getByText('Retryable')).toBeInTheDocument();
    expect(
      screen.getByText('Suggestion: Check the agent installation and local command configuration.')
    ).toBeInTheDocument();
    expect(screen.queryByText('backend fallback should not be primary copy')).not.toBeInTheDocument();
  });

  it('keeps generic startup failures on the existing startup copy', () => {
    render(
      <MessageTips
        message={buildTips('error', 'backend startup fallback', {
          message: 'Agent process exited before initialize handshake completed',
          code: 'USER_AGENT_STARTUP_FAILED',
          ownership: 'user_agent',
          detail: 'Agent process exited before initialize handshake completed (exit code 1)',
          retryable: true,
          feedback_recommended: false,
          resolution: {
            kind: 'check_agent_installation',
            target: 'agent_settings',
          },
        })}
      />
    );

    expect(screen.getByText('The selected agent failed to start')).toBeInTheDocument();
    expect(screen.queryByText('OpenClaw Gateway is not reachable')).not.toBeInTheDocument();
    expect(screen.queryByText(/openclaw gateway start/)).not.toBeInTheDocument();
  });

  it('renders ACP protocol errors with agent attribution and technical details only', () => {
    render(
      <MessageTips
        message={buildTips('error', 'backend protocol fallback', {
          message: 'Agent protocol parse error',
          code: 'USER_AGENT_PROTOCOL_PARSE_ERROR',
          ownership: 'user_agent',
          detail: 'Agent protocol parse error: Parse error',
          retryable: false,
          feedback_recommended: false,
        })}
      />
    );

    expect(screen.getByText('Agent')).toBeInTheDocument();
    expect(screen.getByText('An agent message could not be read')).toBeInTheDocument();
    expect(
      screen.getByText(
        'One message from the agent could not be read. Try again; if it keeps happening, update the agent.'
      )
    ).toBeInTheDocument();
    expect(screen.queryByText(/Suggestion:/)).not.toBeInTheDocument();
    expect(screen.queryByText('settings.oneClickFeedback')).not.toBeInTheDocument();
    expect(screen.queryByText(/USER_AGENT_PROTOCOL_PARSE_ERROR/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /common.technical_details/ }));
    expect(screen.getByText(/USER_AGENT_PROTOCOL_PARSE_ERROR/)).toBeVisible();
    expect(screen.queryByText('backend protocol fallback')).not.toBeInTheDocument();
  });

  it('keeps classified error technical details collapsed until requested', () => {
    render(
      <MessageTips
        message={buildTips('error', 'raw provider 401', {
          message: 'raw provider 401',
          code: 'USER_LLM_PROVIDER_AUTH_FAILED',
          ownership: 'user_llm_provider',
          detail: 'Provider returned 401.',
          retryable: false,
          feedback_recommended: false,
        })}
      />
    );

    const detailsToggle = screen.getByRole('button', { name: /common.technical_details/ });
    expect(detailsToggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText(/Provider returned 401/)).not.toBeInTheDocument();
    fireEvent.click(detailsToggle);
    expect(screen.getByText(/Provider returned 401/)).toBeInTheDocument();
  });

  it.each(['{"error":"private raw diagnostic"}', 'private raw diagnostic'])(
    'keeps unstructured error diagnostics collapsed: %s',
    (content) => {
      render(<MessageTips message={buildTips('error', content)} />);
      expect(screen.getByText(enConversation.agentError.fallbackTitle)).toBeVisible();
      expect(screen.queryByText(/private raw diagnostic/)).not.toBeInTheDocument();
      const toggle = screen.getByRole('button', { name: /common.technical_details/ });
      expect(toggle).toHaveAttribute('aria-expanded', 'false');
      fireEvent.click(toggle);
      expect(screen.getByText(/private raw diagnostic/)).toBeVisible();
    }
  );
});

describe('agent error locale copy', () => {
  it('resolves every managed failure to a distinct title and guidance in each supported language', () => {
    const localeDir = path.join(process.cwd(), 'packages/desktop/src/renderer/services/i18n/locales');
    for (const language of supportedLocaleNames) {
      const { agentError } = JSON.parse(readFileSync(path.join(localeDir, language, 'conversation.json'), 'utf8'));
      expect(agentError.managed.copyDiagnostics?.trim(), language).toBeTruthy();
      const titles = new Set<string>();
      for (const key of Object.values(MANAGED_ERROR_KEYS)) {
        const [group, name] = key.split('.');
        const copy = agentError[group][name];
        expect(copy?.title?.trim(), `${language} ${key}`).toBeTruthy();
        expect(copy?.body?.trim(), `${language} ${key}`).toBeTruthy();
        titles.add(copy.title);
      }
      expect(titles.size, language).toBe(Object.keys(MANAGED_ERROR_KEYS).length);
    }
  });

  it('uses actionable, plain protocol error copy and complete failure summaries in every locale', () => {
    const localeDir = path.join(process.cwd(), 'packages/desktop/src/renderer/services/i18n/locales');
    for (const localeName of supportedLocaleNames) {
      const locale = JSON.parse(readFileSync(path.join(localeDir, localeName, 'conversation.json'), 'utf8'));
      expect(locale.workProgress.failure, localeName).toContain('{{reason}}');
      expect(locale.workProgress.failureTask, localeName).toContain('{{task}}');
      expect(locale.workProgress.failureUnknown?.trim(), localeName).toBeTruthy();
      expect(locale.agentError.fallbackBody?.trim(), localeName).toBeTruthy();
      for (const [code, copy] of Object.entries<Record<string, string>>(locale.agentError.codes)) {
        expect(`${copy.title}\n${copy.body}`, `${localeName} ${code}`).not.toMatch(
          /ACP|JSON-RPC|Agent Client Protocol|\bTCP\b|assistant_id|\bbackend\b/
        );
      }
    }
    const zh = JSON.parse(readFileSync(path.join(localeDir, 'zh-CN', 'conversation.json'), 'utf8'));
    expect(zh.workProgress.failure).toBe('本轮未完成：{{reason}}');
    expect(zh.agentError.codes.USER_AGENT_PROTOCOL_MISMATCH.body).toBe(
      '所选 Agent 版本与 OpenH3 不兼容，请更新 Agent 后重试。'
    );
    expect(zh.agentError.codes.USER_AGENT_PROTOCOL_PARSE_ERROR.body).toBe(
      'Agent 返回的一条消息无法识别。请重试；反复出现请更新 Agent。'
    );
  });

  it('defines empty-turn info tip copy in every locale', () => {
    const localeDir = path.join(process.cwd(), 'packages/desktop/src/renderer/services/i18n/locales');

    for (const localeName of supportedLocaleNames) {
      const locale = JSON.parse(readFileSync(path.join(localeDir, localeName, 'conversation.json'), 'utf8'));

      for (const code of requiredAgentTipCodes) {
        expect(locale.agentTip.codes[code]?.body, `${localeName} ${code} body`).toEqual(expect.any(String));
        expect(locale.agentTip.codes[code]?.body.trim(), `${localeName} ${code} body`).not.toBe('');
      }
    }
  });

  it('defines title and body copy for newly classified agent error codes in every locale', () => {
    const localeDir = path.join(process.cwd(), 'packages/desktop/src/renderer/services/i18n/locales');

    for (const localeName of supportedLocaleNames) {
      const locale = JSON.parse(readFileSync(path.join(localeDir, localeName, 'conversation.json'), 'utf8'));

      expect(locale.agentError.resolutionPrefix, `${localeName} resolution prefix`).toEqual(expect.any(String));
      expect(locale.agentError.resolutionPrefix.trim(), `${localeName} resolution prefix`).not.toBe('');

      for (const code of requiredAgentErrorCodes) {
        expect(locale.agentError.codes[code]?.title, `${localeName} ${code} title`).toEqual(expect.any(String));
        expect(locale.agentError.codes[code]?.title.trim(), `${localeName} ${code} title`).not.toBe('');
        expect(locale.agentError.codes[code]?.body, `${localeName} ${code} body`).toEqual(expect.any(String));
        expect(locale.agentError.codes[code]?.body.trim(), `${localeName} ${code} body`).not.toBe('');
      }
    }
  });

  it('keeps agent error copy localized outside English and Chinese locales', () => {
    const localeDir = path.join(process.cwd(), 'packages/desktop/src/renderer/services/i18n/locales');
    const localeNames = supportedLocaleNames.filter((localeName) => !['en-US', 'zh-CN', 'zh-TW'].includes(localeName));

    for (const localeName of localeNames) {
      const locale = JSON.parse(readFileSync(path.join(localeDir, localeName, 'conversation.json'), 'utf8'));
      const agentError = locale.agentError;

      expect(agentError.fallbackTitle, localeName).not.toBe('The agent could not reply');
      expect(agentError.errorCode, localeName).not.toBe('Error code');
      expect(agentError.resolutionPrefix, localeName).not.toBe('Suggestion: ');
      expect(agentError.codes.USER_AGENT_ACP_INIT_FAILED.title, localeName).not.toBe(
        'Agent protocol initialization failed'
      );
      expect(agentError.codes.USER_LLM_PROVIDER_BILLING_REQUIRED.title, localeName).not.toBe(
        'Model provider billing is required'
      );
    }
  });

  it('does not label app-side errors as direct AionUi ownership', () => {
    const localeDir = path.join(process.cwd(), 'packages/desktop/src/renderer/services/i18n/locales');

    for (const localeName of supportedLocaleNames) {
      const locale = JSON.parse(readFileSync(path.join(localeDir, localeName, 'conversation.json'), 'utf8'));
      const agentError = locale.agentError;

      expect(agentError.ownership.aionui, localeName).not.toMatch(/AionUi/);

      for (const [code, copy] of Object.entries<Record<string, string>>(agentError.codes)) {
        if (!code.startsWith('AIONUI_')) continue;

        expect(copy.title, `${localeName} ${code} title`).not.toMatch(/AionUi/);
        expect(copy.body, `${localeName} ${code} body`).not.toMatch(/AionUi/);
      }
    }
  });

  it('does not describe ACP protocol fallback errors as app recognition bugs', () => {
    const localeDir = path.join(process.cwd(), 'packages/desktop/src/renderer/services/i18n/locales');

    for (const localeName of supportedLocaleNames) {
      const locale = JSON.parse(readFileSync(path.join(localeDir, localeName, 'conversation.json'), 'utf8'));
      const body = locale.agentError.codes.USER_AGENT_PROTOCOL_ERROR.body;

      expect(body, `${localeName} USER_AGENT_PROTOCOL_ERROR body`).not.toMatch(/app does not recognize/i);
      expect(body, `${localeName} USER_AGENT_PROTOCOL_ERROR body`).not.toMatch(/应用暂未识别/);
      expect(body, `${localeName} USER_AGENT_PROTOCOL_ERROR body`).not.toMatch(/應用暫未識別/);
    }
  });

  it('does not add speculative remediation to ACP protocol error copy', () => {
    const localeDir = path.join(process.cwd(), 'packages/desktop/src/renderer/services/i18n/locales');
    const protocolCodes = [
      'USER_AGENT_SESSION_NOT_FOUND',
      'USER_AGENT_UNSUPPORTED_METHOD',
      'USER_AGENT_INVALID_PARAMS',
      'USER_AGENT_ACP_INIT_FAILED',
      'USER_AGENT_INVALID_REQUEST',
      'USER_AGENT_RESOURCE_NOT_FOUND',
      'USER_AGENT_PROTOCOL_ERROR',
    ];
    const speculativeFragments = [
      /update/i,
      /switch/i,
      /reconnect/i,
      /feedback/i,
      /technical detail/i,
      /升级/,
      /切换/,
      /重新连接/,
      /重连/,
      /反馈/,
      /技术详情/,
      /技術詳情/,
      /回饋/,
    ];

    for (const localeName of ['en-US', 'zh-CN', 'zh-TW']) {
      const locale = JSON.parse(readFileSync(path.join(localeDir, localeName, 'conversation.json'), 'utf8'));

      for (const code of protocolCodes) {
        const copy = locale.agentError.codes[code];
        const text = `${copy.title}\n${copy.body}`;

        for (const fragment of speculativeFragments) {
          expect(text, `${localeName} ${code}`).not.toMatch(fragment);
        }
      }
    }
  });
});
