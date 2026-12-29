import type { IMessageTips } from '@/common/chat/chatLib';

// The original agent code remains available for support and older clients.
// Reuse its localized copy only when it also fits a cloud account.
export const MANAGED_ERROR_KEYS = {
  catalog_unavailable: 'managed.catalog_unavailable',
  model_unavailable: 'managed.model_unavailable',
  permission_denied: 'managed.permission_denied',
  login_required: 'managed.login_required',
  model_ambiguous: 'managed.model_ambiguous',
  protocol_unsupported: 'managed.protocol_unsupported',
  capability_unsupported: 'codes.USER_LLM_PROVIDER_UNSUPPORTED_MODEL',
  tools_unavailable: 'codes.USER_LLM_PROVIDER_TOOL_CAPABILITY',
  image_unavailable: 'managed.image_unavailable',
  image_invalid: 'managed.image_invalid',
  history_incompatible: 'managed.history_incompatible',
  history_rejected: 'managed.history_rejected',
  input_rejected: 'managed.input_rejected',
  rate_limited: 'managed.rate_limited',
  gateway: 'managed.gateway',
  interrupted: 'managed.interrupted',
  cancelled: 'managed.cancelled',
  timeout: 'managed.timeout',
  invalid: 'managed.invalid',
  context_limit: 'codes.USER_LLM_PROVIDER_CONTEXT_TOO_LARGE',
  output_limit: 'managed.output_limit',
  balance: 'codes.CLOUD_ACCOUNT_INSUFFICIENT_BALANCE',
  network: 'managed.network',
  storage: 'managed.storage',
} as const;

export type ManagedReason = keyof typeof MANAGED_ERROR_KEYS;
const STAGES = ['catalog', 'binding', 'projection', 'admission', 'request', 'awaiting_output', 'streaming'] as const;
const TYPE = 'openh3_managed_v1';

type ManagedDiagnostic = {
  type: typeof TYPE;
  reason: ManagedReason;
  stage: (typeof STAGES)[number];
  time_ms: number;
  model: string | null;
  protocol: 'chat_completions' | 'responses' | null;
  request_id: string | null;
  status: number | null;
};

const isSafeModel = (model: unknown): boolean =>
  typeof model === 'string' &&
  /^[A-Za-z0-9_./:+-]{1,160}$/.test(model) &&
  !/bearer|:\/\/|token:|(?:^|[/:])(?:sk-|eyJ|api[_-]?key|authorization)/i.test(model);

/**
 * Missing provenance is expected on persisted send_failed tips. Only the
 * versioned error.detail may carry diagnostics. Never infer fields from a
 * prompt, user selection, history label, raw fallback message or BYOK error.
 * null denotes a malformed envelope that must stay out of all detail views.
 */
export function managedDiagnostic(message: IMessageTips): ManagedDiagnostic | null | undefined {
  const detail = message.content.error?.detail;
  if (
    message.content.type !== 'error' ||
    (message.model_source && message.model_source.kind !== 'cloud_account') ||
    typeof detail !== 'string' ||
    // Legacy classifiers synthesize detail by repeating the public message.
    detail === message.content.error?.message ||
    detail === message.content.content ||
    !/^\s*\{/.test(detail) ||
    !/"type"\s*:\s*"openh3_managed_v1"/.test(detail)
  )
    return;
  if (detail.length > 1024) return null;
  try {
    const value = JSON.parse(detail) as Partial<ManagedDiagnostic>;
    const { type, reason, stage, time_ms, model, protocol, request_id, status } = value;
    const admission = reason === 'history_rejected' || reason === 'input_rejected';
    if (
      Object.keys(value).length !== 8 ||
      // All eight values are comma-free scalars. JSON.parse alone loses duplicate keys.
      detail.split(',').length !== 8 ||
      type !== TYPE ||
      typeof reason !== 'string' ||
      !Object.hasOwn(MANAGED_ERROR_KEYS, reason) ||
      !STAGES.includes(stage) ||
      // Only a verified pre-forward rejection can promise that no charge was made.
      (stage === 'admission') !== admission ||
      (admission && (status !== 400 || message.content.error?.code !== 'USER_LLM_PROVIDER_INVALID_REQUEST')) ||
      !Number.isSafeInteger(time_ms) ||
      time_ms < 0 ||
      time_ms > 8_640_000_000_000_000 ||
      (model !== null && !isSafeModel(model)) ||
      (protocol !== null && protocol !== 'chat_completions' && protocol !== 'responses') ||
      (request_id !== null && (typeof request_id !== 'string' || !/^[0-9]{23}[A-Za-z0-9]{16}$/.test(request_id))) ||
      (status !== null && (!Number.isInteger(status) || status < 100 || status > 599))
    )
      return null;
    return { type, reason, stage, time_ms, model, protocol, request_id, status };
  } catch {
    return null;
  }
}

/** The same bounded data is shown in technical details and copied on request. */
export function diagnosticText(diagnostic: ManagedDiagnostic): string {
  return JSON.stringify(
    {
      ...diagnostic,
      client_version: typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : null,
    },
    null,
    2
  );
}
