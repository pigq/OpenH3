import { formatDateTime, formatNumber } from '@/renderer/services/i18n/format';
import type { CloudQuota } from '@/common/types/platform/cloudAccount';

/** Preserve the server's exact USD equivalent without converting account units locally. */
export function formatAccountAmount(value?: CloudQuota | null): string | undefined {
  const money = value?.display_amount;
  return money ? `${money.amount} ${money.currency}` : undefined;
}

/** Format a server Unix timestamp in the account viewer's locale and local time zone. */
export function formatAccountTime(seconds: number, locale?: string): string | undefined {
  if (!seconds) return undefined;
  const date = new Date(seconds * 1000);
  if (Number.isNaN(date.getTime())) return undefined;
  return formatDateTime(date, locale, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    timeZoneName: 'short',
  });
}
/** Preserve integer precision beyond the safe range of Number. */
export function tokenTotal(input: string, output: string) {
  if (!/^\d+$/.test(input) || !/^\d+$/.test(output)) return undefined;
  return BigInt(input) + BigInt(output);
}
/** Format reported input and output counts and their sum in the app language. */
export function tokenCounts(input: string, output: string, locale?: string) {
  const total = tokenTotal(input, output);
  // Per-image and per-second entries can carry zero placeholders for both counters.
  if (!total) return undefined;
  const prompt = BigInt(input);
  const completion = BigInt(output);
  return {
    input: formatNumber(prompt, locale),
    output: formatNumber(completion, locale),
    total: formatNumber(total, locale),
  };
}

/** Show the signed server amount once, even if the numeric value is already signed. */
export function ledgerAmount(value: CloudQuota | null, direction: string) {
  const raw = value?.display_amount?.amount;
  if (!raw) return undefined;
  const amount = raw.replace(/^[+-]/, '');
  const sign = /^0+(?:\.0+)?$/.test(amount) ? '' : direction === 'credit' ? '+' : direction === 'debit' ? '−' : '';
  return sign + '$' + amount;
}

/** Use a compact local timestamp in lists, with full dates in the detail sheet. */
export function shortTime(seconds: number, locale?: string) {
  if (!seconds) return '—';
  const date = new Date(seconds * 1000);
  if (Number.isNaN(date.getTime())) return '—';
  return formatDateTime(date, locale, {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
}
