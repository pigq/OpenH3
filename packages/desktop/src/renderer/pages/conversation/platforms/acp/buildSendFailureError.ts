/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { isBackendHttpError } from '@/common/adapter/httpBridge';
import { getWorkspacePathFromErrorDetails, normalizeWorkspacePathErrorCode } from '../../utils/conversationCreateError';
import { classifyConversationBusyError } from '../conversationBusyError';
import { buildRawErrorSummary } from './errorDiagnostics';
import type { AgentStreamErrorInfo } from '@/common/chat/chatLib';
import { normalizeAgentStreamError } from '@/common/chat/chatLib';

// Only known codes have default retry semantics. Prefixes alone cannot tell a
// temporary provider outage from invalid credentials or an invalid request.
const AGENT_ERROR_RETRYABLE: Record<string, boolean> = {
  AIONUI_CONVERSATION_BUSY: false,
  AIONUI_STREAM_BROKEN: true,
  AIONUI_STATE_INCONSISTENT: false,
  AIONUI_PERMISSION_ERROR: false,
  AIONUI_INTERNAL_ERROR: true,
  WORKSPACE_PATH_RUNTIME_UNAVAILABLE: false,
  USER_AGENT_HANDSHAKE_FAILED: true,
  USER_AGENT_HANDSHAKE_TIMEOUT: true,
  USER_AGENT_ACP_INIT_FAILED: false,
  USER_AGENT_PROTOCOL_MISMATCH: false,
  USER_AGENT_NOT_INSTALLED: false,
  USER_AGENT_STARTUP_FAILED: false,
  USER_AGENT_OPENCLAW_GATEWAY_UNREACHABLE: true,
  USER_AGENT_DISCONNECTED: true,
  USER_AGENT_AUTH_REQUIRED: false,
  USER_AGENT_SESSION_NOT_FOUND: true,
  USER_AGENT_NO_PREVIOUS_SESSION: false,
  USER_AGENT_PROTOCOL_PARSE_ERROR: false,
  USER_AGENT_INVALID_REQUEST: false,
  USER_AGENT_RESOURCE_NOT_FOUND: false,
  USER_AGENT_PROTOCOL_ERROR: false,
  USER_AGENT_COMMAND_NOT_FOUND: false,
  USER_AGENT_MISSING_ENV: false,
  USER_AGENT_UNSUPPORTED_METHOD: false,
  USER_AGENT_INVALID_PARAMS: false,
  USER_LLM_PROVIDER_AUTH_FAILED: false,
  USER_LLM_PROVIDER_AWS_SSO_EXPIRED: false,
  USER_LLM_PROVIDER_PERMISSION_DENIED: false,
  USER_LLM_PROVIDER_BILLING_REQUIRED: false,
  CLOUD_ACCOUNT_INSUFFICIENT_BALANCE: false,
  USER_LLM_PROVIDER_CONFIG_ERROR: false,
  USER_LLM_PROVIDER_MODEL_NOT_FOUND: false,
  USER_LLM_PROVIDER_UNSUPPORTED_MODEL: false,
  USER_LLM_PROVIDER_ENDPOINT_NOT_FOUND: false,
  USER_LLM_PROVIDER_INVALID_REQUEST: false,
  USER_LLM_PROVIDER_TOOL_CAPABILITY: false,
  USER_LLM_PROVIDER_INVALID_TOOL_SCHEMA: false,
  USER_LLM_PROVIDER_CONTEXT_TOO_LARGE: false,
  USER_LLM_PROVIDER_RATE_LIMITED: true,
  USER_LLM_PROVIDER_TIMEOUT: true,
  USER_LLM_PROVIDER_NETWORK_ERROR: true,
  USER_LLM_PROVIDER_EMPTY_RESPONSE: true,
  USER_LLM_PROVIDER_GATEWAY_ERROR: true,
  UNKNOWN_UPSTREAM_ERROR: true,
};

/** Only fixed agent codes can be displayed alongside redacted diagnostics. */
export const isKnownAgentErrorCode = (code: unknown): boolean =>
  typeof code === 'string' && Object.hasOwn(AGENT_ERROR_RETRYABLE, code);

/** Restore metadata for known legacy codes without replacing explicit data. */
export const classifyAgentErrorCode = (code: string | undefined, message: string): AgentStreamErrorInfo | undefined => {
  if (
    !code ||
    (!isKnownAgentErrorCode(code) &&
      !code.startsWith('AIONUI_') &&
      !code.startsWith('USER_AGENT_') &&
      !code.startsWith('USER_LLM_PROVIDER_'))
  )
    return undefined;
  const ownership = code.startsWith('USER_AGENT_')
    ? 'user_agent'
    : code.startsWith('USER_LLM_PROVIDER_') || code === 'CLOUD_ACCOUNT_INSUFFICIENT_BALANCE'
      ? 'user_llm_provider'
      : code === 'UNKNOWN_UPSTREAM_ERROR'
        ? 'unknown_upstream'
        : 'aionui';
  return {
    message,
    code,
    ownership,
    detail: message,
    ...(isKnownAgentErrorCode(code) ? { retryable: AGENT_ERROR_RETRYABLE[code] } : {}),
    feedback_recommended: ownership === 'aionui' || ownership === 'unknown_upstream',
  };
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const AIONUI_TRANSPORT_ERROR_CODES = new Set([
  'MCP_HTTP_RESPONSE_READ_FAILED',
  'MCP_TOOL_REMOTE_ERROR',
  'MCP_TOOL_RESPONSE_UNEXPECTED',
  'MCP_TCP_READ_FAILED',
  'TEAM_SERVICE_UNAVAILABLE',
]);

const TEAM_ASSISTANT_ERROR_CODES = new Set([
  'TEAM_ASSISTANT_ID_REQUIRED',
  'TEAM_ASSISTANT_NOT_FOUND',
  'TEAM_ASSISTANT_FIELD_UNSUPPORTED',
]);

const isAgentDisconnectedError = (error: unknown): boolean => {
  if (!isBackendHttpError(error)) return false;
  const backendMessage = error.backendMessage.toLowerCase();
  return (
    backendMessage.includes('acp protocol is not connected') || backendMessage.includes('acp protocol not connected')
  );
};

export const buildSendFailureError = (error: unknown, message: string): AgentStreamErrorInfo => {
  const workspacePathErrorCode = normalizeWorkspacePathErrorCode(error);
  if (workspacePathErrorCode) {
    const workspacePath = getWorkspacePathFromErrorDetails(error);
    return {
      message,
      code: workspacePathErrorCode,
      ownership: 'aionui',
      detail: message,
      ...(workspacePath ? { workspacePath } : {}),
      retryable: false,
      feedback_recommended: false,
    };
  }

  if (isBackendHttpError(error)) {
    const details = isRecord(error.details) ? error.details : undefined;
    const body = isRecord(error.body) ? error.body : undefined;
    for (const candidate of [details?.error, details, body?.error, body]) {
      const structuredError = normalizeAgentStreamError(candidate);
      if (structuredError) return structuredError;
    }
    const classified = classifyAgentErrorCode(error.code, message);
    if (classified) return classified;
  }

  if (isBackendHttpError(error) && AIONUI_TRANSPORT_ERROR_CODES.has(error.code)) {
    return {
      message,
      code: error.code,
      ownership: 'aionui',
      detail: message,
      retryable: true,
      feedback_recommended: true,
    };
  }

  if (isBackendHttpError(error) && TEAM_ASSISTANT_ERROR_CODES.has(error.code)) {
    return {
      message,
      code: error.code,
      ownership: 'aionui',
      detail: message,
      retryable: false,
      feedback_recommended: false,
    };
  }

  if (isAgentDisconnectedError(error)) {
    return {
      message,
      code: 'USER_AGENT_DISCONNECTED',
      ownership: 'user_agent',
      detail: message,
      retryable: true,
      feedback_recommended: false,
      resolution: { kind: 'reconnect_agent', target: 'agent_settings' },
    };
  }

  if (isBackendHttpError(error) && error.code === 'BAD_GATEWAY') {
    return {
      message,
      code: 'UNKNOWN_UPSTREAM_ERROR',
      ownership: 'unknown_upstream',
      detail: message,
      retryable: true,
      feedback_recommended: true,
    };
  }

  const busyError = classifyConversationBusyError(error);
  if (busyError) {
    return {
      message,
      code: 'AIONUI_CONVERSATION_BUSY',
      ownership: 'aionui',
      detail: message,
      retryable: false,
      feedback_recommended: false,
      ...(busyError.kind === 'active_turn' ? { resolution: { kind: 'wait_for_current_response' as const } } : {}),
    };
  }

  // Fallback: this is the "catch-all" bucket where the original error was
  // previously discarded, leaving telemetry unable to locate the failure.
  // Preserve a redacted summary of the original error so it reaches Sentry.
  const rawError = buildRawErrorSummary(error);
  return {
    message,
    code: 'AIONUI_INTERNAL_ERROR',
    ownership: 'aionui',
    detail: message,
    retryable: true,
    feedback_recommended: true,
    ...(rawError ? { rawError } : {}),
  };
};
