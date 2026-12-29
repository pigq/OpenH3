import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SWRConfig } from 'swr';
import userEvent from '@testing-library/user-event';
import type {
  CloudAccountRequest,
  CloudAccountResponse,
  CloudModels,
  CloudWallet,
  CloudTopupOrder,
  CloudTopupQuote,
} from '@/common/types/platform/cloudAccount';
const f = vi.hoisted(() => ({
  owner: 'a',
  request: vi.fn<(r: CloudAccountRequest) => Promise<CloudAccountResponse>>(),
}));
vi.mock('@/renderer/hooks/context/AuthContext', () => ({
  useAuth: () => ({ status: 'authenticated', user: { id: f.owner } }),
}));
vi.mock('@/renderer/components/settings/SettingsModal/CloudAccount/transport', () => ({
  requestCloudAccount: f.request,
}));
vi.mock('@/common', () => ({
  ipcBridge: { conversation: { turnCompleted: { on: () => () => {} } } },
}));
// Use the DatePicker value contract without its popup and animation timers.
vi.mock('@arco-design/web-react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@arco-design/web-react')>()),
  DatePicker: ({
    inputProps,
    onChange,
  }: {
    inputProps: React.InputHTMLAttributes<HTMLInputElement>;
    onChange: (dateString: string, date?: { unix: () => number }) => void;
  }) => (
    <input
      {...inputProps}
      type='date'
      onChange={({ currentTarget }) => {
        const { value, valueAsNumber } = currentTarget;
        onChange(value, value ? { unix: () => valueAsNumber / 1000 } : undefined);
      }}
    />
  ),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (k: string) => k }) }));
import { CloudAccountProvider } from '@/renderer/components/settings/SettingsModal/CloudAccount/Provider';
import CloudAccount from '@/renderer/components/settings/SettingsModal/CloudAccount';
import { DevicesPanel } from '@/renderer/components/settings/SettingsModal/CloudAccount/Panels/Devices';
import openai from '@/renderer/assets/logos/models/chat/openai.svg';
import nanobanana from '@/renderer/assets/logos/models/creation/nanobanana.svg';
import bytedance from '@/renderer/assets/logos/models/creation/bytedance.svg';
import alibaba from '@/renderer/assets/logos/models/platform/alibaba.svg';
import claude from '@/renderer/assets/logos/models/chat/claude.svg';
import { modelBrand } from '@/renderer/components/settings/SettingsModal/CloudAccount/Panels/Display/modelBrand';
import {
  tokenCounts,
  formatAccountTime,
} from '@/renderer/components/settings/SettingsModal/CloudAccount/Panels/format';
import { signalAccountActivity } from '@/renderer/components/settings/SettingsModal/CloudAccount/Panels/freshness';
const wallet: CloudWallet = {
  read_started_at: 1700000000,
  as_of: 1700000001,
  wallet_balance: {
    status: 'available',
    amount: {
      amount: '-99999999999999999999',
      unit: 'new_api_quota',
      display_amount: { amount: '-199999999999999.999998', currency: 'USD' },
    },
  },
  device_limit: {
    status: 'limited',
    amount: { amount: '999', unit: 'new_api_quota', display_amount: { amount: '0.001998', currency: 'USD' } },
  },
  billing_preference: 'subscription_first',
  subscriptions: {
    status: 'available',
    items: [
      {
        id: 'sub-1',
        allowance_state: 'committed_snapshot',
        remaining: { amount: '42', unit: 'new_api_quota', display_amount: { amount: '0.000084', currency: 'USD' } },
        used: { amount: '2', unit: 'new_api_quota', display_amount: { amount: '0.000004', currency: 'USD' } },
        unlimited: false,
        expires_at: 1700000100,
        next_reset_at: 1700000050,
        allow_wallet_overflow: true,
      },
    ],
  },
};
const session = {
  state: 'connected' as const,
  generation: '1',
  account: { id: '42', username: 'alice', display_name: 'Alice', email: null },
};
const catalogModel: CloudModels['models'][number] = {
  model_id: 'duplicate',
  display_name: 'Duplicate',
  provider: 'official',
  purpose: 'text',
  protocol: 'Responses',
  input_capabilities: ['text'],
  supports_tools: false,
  context_limit: 4000,
  max_output_tokens: 100,
  compatibility_version: 'v1',
  evidence: 'gateway',
  selection_unavailable_reason: 'ambiguous_model_protocol',
  quotes: [
    {
      group: 'default',
      kind: 'token',
      unit: 'USD_per_million_tokens',
      group_ratio: '1',
      input: '0.012345',
      output: '0.5',
      cache_read: '0.001',
      cache_write: '0.002',
      cache_write_1h: '0.003',
      cache_write_12h: '0.004',
      cache_write_mode: 'claude_ttl',
      version: 'rules-v1',
      quota_per_usd: '500000',
    },
    {
      group: 'request',
      kind: 'request',
      unit: 'USD_per_request',
      group_ratio: '1',
      cache_write_mode: 'none',
      per_request: '0.004',
      version: 'rules-v1',
      quota_per_usd: '500000',
    },
    {
      group: 'expression',
      kind: 'dynamic_expression',
      unit: 'USD_by_effective_expression',
      group_ratio: '1',
      cache_write_mode: 'none',
      version: 'rules-v1',
      quota_per_usd: '500000',
      function_surcharges_usd_per_1000_calls: { web_search: '10.25' },
      expression: 'tokens * 0.00001',
      expression_semantics: 'mature_billing_engine_versioned_expression_then_group_ratio_and_quota_conversion',
      conditional_violation_surcharge: {
        usd: '2.75',
        condition: 'existing_violation_fee_signal_after_normal_refund_quota_rounding_applies',
      },
    },
  ],
};
function response(r: CloudAccountRequest): CloudAccountResponse {
  if (r.operation === 'topupOptions')
    return { success: true, data: { status: 'unavailable', options: [], unsupported_providers: [] } };
  if (r.operation === 'topupOrders') return { success: true, data: { items: [], has_more: false, next_before_id: 0 } };
  if (r.operation === 'session') return { success: true, data: session };
  if (r.operation === 'capabilities')
    return {
      success: true,
      data: {
        availability: 'available',
        registration_enabled: true,
        email_verification_required: false,
        password_login_enabled: true,
        password_reset_enabled: true,
        anti_bot: 'not_required',
        password_min_length: 8,
        password_max_length: 128,
      },
    };
  if (r.operation === 'wallet') return { success: true, data: wallet };
  if (r.operation === 'devices')
    return {
      success: true,
      data: {
        items: [
          {
            id: 'current',
            label: 'This desktop',
            current: true,
            status: 'active',
            created_at: 1,
            last_active_at: 2,
            expires_at: 3,
          },
          {
            id: 'other',
            label: 'Laptop',
            current: false,
            status: 'active',
            created_at: 1,
            last_active_at: 2,
            expires_at: 3,
          },
        ],
      },
    };
  if (r.operation === 'models')
    return {
      success: true,
      data: {
        status: 'available',
        quote_semantics: 'observed_rules_not_frozen_final_charge',
        models: [catalogModel, { ...catalogModel, protocol: 'ChatCompletions' }],
      },
    };
  if (r.operation === 'usage')
    return {
      success: true,
      data: {
        read_started_at: 1700000000,
        as_of: 1700000001,
        status: 'available',
        completeness: 'not_reconciled',
        page: r.input.page ?? 1,
        page_size: r.input.page_size ?? 20,
        has_more: true,
        items: [
          {
            id: 'refund',
            created_at: 1699999999,
            kind: 'refund',
            direction: 'credit',
            quota: {
              amount: '123400',
              unit: 'new_api_quota',
              display_amount: { amount: '0.2468', currency: 'USD' },
            },
            model: 'actual-model',
            prompt_tokens: '999',
            completion_tokens: '1',
            request_id: 'req-actual',
            device_id: 'other',
            funding: { billing_source: 'wallet', wallet_quota_deducted: '123400' },
          },
        ],
      },
    };
  return { success: true, data: { status: 'revoked' } };
}
let defaultTab = 'overviewTab';
function selectTab(key: string) {
  fireEvent.click(screen.getByRole('tab', { name: `settings.cloudAccount.${key}` }));
}
async function mount({ immediateSessionFocus = false, content = <CloudAccount /> } = {}) {
  const cache = new Map();
  const tree = () => (
    <SWRConfig
      value={{
        provider: () => cache,
        shouldRetryOnError: false,
        onError: () => {},
        ...(immediateSessionFocus && { focusThrottleInterval: 0, dedupingInterval: 0 }),
      }}
    >
      <CloudAccountProvider>{content}</CloudAccountProvider>
    </SWRConfig>
  );
  const view = render(tree());
  if (defaultTab !== 'overviewTab') {
    await screen.findByRole('tab', { name: `settings.cloudAccount.${defaultTab}` });
    selectTab(defaultTab);
    if (defaultTab === 'purchaseTab')
      fireEvent.click(screen.getByRole('button', { name: 'settings.cloudAccount.topUp' }));
  }
  return { ...view, tree };
}
async function click(key: string) {
  if (['applyFilters', 'nextPage', 'previousPage'].includes(key)) selectTab('activityTab');
  if (key === 'refreshCatalog') selectTab('officialCatalog');
  if (
    [
      'confirmPurchase',
      'retryPurchase',
      'reconfirmPurchase',
      'reopenCheckout',
      'openCheckout',
      'refreshOrder',
      'changePurchase',
      'startNewPurchase',
      'refreshOptions',
      'refreshOrders',
      'firstOrders',
      'moreOrders',
      'applyOrderFilters',
    ].includes(key)
  )
    selectTab('purchaseTab');
  const options = { name: `settings.cloudAccount.${key}`, exact: true };
  const target =
    key === 'login'
      ? (await screen.findAllByRole('button', options)).find((button) => button.matches('[type="submit"]'))!
      : (screen.queryByRole('button', options) ?? (await screen.findByRole('button', options)));
  await act(async () => {
    fireEvent.click(target);
  });
  if (key === 'cancel' && screen.queryByRole('tab', { name: `settings.cloudAccount.${defaultTab}` }))
    selectTab(defaultTab);
}
const recent = () => screen.getByRole('region', { name: 'settings.cloudAccount.recentActivity', exact: true });
/** Connected accounts have no healthy refresh control; window focus re-reads account data. */
async function refocus() {
  await act(async () => {
    window.dispatchEvent(new Event('focus'));
  });
}
async function revoke(label: string) {
  await act(async () => selectTab('devicesTab'));
  const options = { name: `settings.cloudAccount.revoke ${label}` };
  fireEvent.click(screen.queryByRole('button', options) ?? (await screen.findByRole('button', options)));
}
beforeEach(() => {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: vi.fn(() => ({ matches: false, addListener: vi.fn(), removeListener: vi.fn() })),
  });
  defaultTab = 'overviewTab';
  f.owner = 'a';
  f.request.mockReset().mockImplementation(async (r) => response(r));
});
afterEach(() => cleanup());
it('preserves full precision for large counters and does not turn missing media usage into measured tokens', () => {
  expect(tokenCounts('9007199254740993', '2', 'en-US')).toEqual({
    input: '9,007,199,254,740,993',
    output: '2',
    total: '9,007,199,254,740,995',
  });
  expect(tokenCounts('0', '1024', 'de-DE')).toEqual({ input: '0', output: '1.024', total: '1.024' });
  expect(tokenCounts('0', '0')).toBeUndefined();
  expect(tokenCounts('', '123')).toBeUndefined();
  expect(tokenCounts('123', '-1')).toBeUndefined();
});
it('uses bundled family icons before provider aliases and leaves unrecognized models unbranded', () => {
  expect(modelBrand('vendor/GPT-image-2')).toBe(openai);
  expect(modelBrand('nano-banana-pro', undefined, 'google')).toBe(nanobanana);
  expect(modelBrand('seedance-2.0')).toBe(bytedance);
  expect(modelBrand('wan2.2')).toBe(alibaba);
  expect(modelBrand('alias', undefined, 'Anthropic')).toBe(claude);
  expect(modelBrand('anthropic/unknown-model')).toBe(claude);
  expect(modelBrand('google/veo-3.1')).toBe(modelBrand('google'));
  expect(modelBrand('google/veo-3.1')).not.toBe(modelBrand('gemini'));
  expect(modelBrand('other-private-model', undefined, 'https://example.invalid')).toBeUndefined();
});

it('shows five recent entries, masks monetary data across tabs and only totals reported debits on this page', async () => {
  const row = {
    id: 'a',
    created_at: 1699999999,
    kind: 'consume',
    direction: 'debit',
    model: 'gpt-6.3-astra',
    prompt_tokens: '4000',
    completion_tokens: '256',
    request_id: 'request-a',
    device_id: 'other',
    quota: { amount: '-7000', unit: 'new_api_quota', display_amount: { amount: '-0.014', currency: 'USD' } },
  } as const;
  const mediaRow = (model: string) => ({
    ...row,
    model,
    id: model,
    prompt_tokens: '0',
    completion_tokens: '0',
    quota: null,
  });
  f.request.mockImplementation(async (req) => {
    if (req.operation === 'models')
      return {
        success: true,
        data: {
          status: 'available',
          quote_semantics: 'observed_rules_not_frozen_final_charge',
          models: [{ ...catalogModel, model_id: row.model, display_name: 'GPT-6.3 Astra' }],
        },
      };
    if (req.operation !== 'usage') return response(req);
    return {
      success: true,
      data: {
        read_started_at: 1700000000,
        as_of: 1700000001,
        status: 'available',
        completeness: 'not_reconciled',
        page: 1,
        page_size: 20,
        has_more: true,
        items: [
          row,
          { ...row, id: 'b', kind: 'refund', direction: 'credit' },
          mediaRow('seedance-2.0'),
          mediaRow('nano-banana-pro'),
          mediaRow('unknown'),
          { ...row, id: 'last', model: 'other-model', prompt_tokens: '10', completion_tokens: '0' },
        ],
      },
    };
  });
  await mount();
  await screen.findByText('Alice');
  const overview = within(recent());
  expect(await overview.findAllByText('GPT-6.3 Astra')).toHaveLength(2);
  expect(overview.queryByText('other-model')).toBeNull();
  expect(overview.getByText('seedance-2.0').closest('button')!.querySelector('img')).toBeInTheDocument();
  expect(overview.getByText('unknown').closest('button')!.querySelector('img')).toBeNull();
  expect(overview.getByText('+$0.014')).toBeVisible();
  await click('hideAmounts');
  expect(document.body.textContent).not.toContain('$0.014');
  expect(document.body.textContent).not.toContain('199999999999999');
  await click('viewAllActivity');
  const ledger = within(screen.getByRole('region', { name: 'settings.cloudAccount.usage' }));
  expect(await ledger.findByText('other-model')).toBeVisible();
  expect(ledger.getByText('4,266')).toBeVisible();
  expect(ledger.getAllByText('4,256')).toHaveLength(2);
  expect(ledger.queryByText(/0\.014/)).toBeNull();
  fireEvent.click(ledger.getAllByText('GPT-6.3 Astra')[0]);
  expect(await screen.findByText('request-a')).toBeVisible();
  expect(screen.getByText('gpt-6.3-astra')).toBeVisible();
  expect(screen.getByText('4,000')).toBeVisible();
  expect(screen.getByText('256')).toBeVisible();
  expect(document.body.textContent).not.toContain('$0.014');
});

it('pages and filters chat prices and fetches the read-only media catalog only on first media view', async () => {
  const desktop = window.electronAPI;
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: {}, writable: true });
  const reads = () => f.request.mock.calls.filter(([req]) => req.operation === 'mediaModelsV2');
  try {
    f.request.mockImplementation(async (req) => {
      if (req.operation === 'models')
        return {
          success: true,
          data: {
            status: 'available',
            quote_semantics: 'observed_rules_not_frozen_final_charge',
            models: Array.from({ length: 7 }, (_, index) => ({
              ...catalogModel,
              model_id: 'gpt-' + index,
              display_name: 'Chat ' + index,
              quotes: catalogModel.quotes.slice(0, 1),
            })),
          },
        };
      if (req.operation === 'mediaModelsV2')
        return {
          success: true,
          data: {
            version: 2,
            account_id: '42',
            account_key: 'issuer-a-42',
            models: [
              {
                model_id: 'nano-banana-pro',
                display_name: 'Nano Banana Pro',
                kind: 'image',
                modes: ['text_to_image'],
                sizes: [],
                ratios: [],
                duration: undefined,
                price: { unit: 'image', usd: 0.12 },
              },
              {
                model_id: 'seedance',
                display_name: 'Seedance',
                kind: 'video',
                modes: ['text_to_video'],
                sizes: [],
                ratios: [],
                duration: undefined,
                price: { unit: 'second', usd: 0.07 },
              },
            ],
          },
        };
      return response(req);
    });
    await mount();
    await screen.findByText('Alice');
    selectTab('officialCatalog');
    const prices = within(screen.getByRole('region', { name: 'settings.cloudAccount.officialCatalog' }));
    expect(await prices.findByText('Chat 0')).toBeVisible();
    expect(prices.queryByText('Chat 6')).toBeNull();
    fireEvent.click(prices.getByRole('button', { name: 'settings.cloudAccount.nextPage' }));
    expect(prices.getByText('Chat 6')).toBeVisible();
    fireEvent.change(prices.getByLabelText('settings.cloudAccount.searchModel'), { target: { value: 'GPT-1' } });
    expect(prices.getByText('Chat 1')).toBeVisible();
    expect(prices.getByText('$0.012345')).toBeVisible();
    expect(reads()).toHaveLength(0);
    fireEvent.click(prices.getByText('guid.templateFilters.image'));
    expect(await prices.findByText('Nano Banana Pro')).toBeVisible();
    expect(prices.getByText('guid.creation.media.price.image')).toBeVisible();
    fireEvent.click(prices.getByText('guid.templateFilters.video'));
    expect(await prices.findByText('Seedance')).toBeVisible();
    expect(prices.getByText('guid.creation.media.price.second')).toBeVisible();
    expect(reads()).toHaveLength(1);
  } finally {
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: desktop, writable: true });
  }
});

it('shows exact server money and separates billing details without exposing internal units', async () => {
  f.request.mockImplementation(async (r) =>
    r.operation === 'wallet' ? { success: true, data: { ...wallet, as_of: 9000000000000 } } : response(r)
  );
  await mount();
  expect(await screen.findByText('−$199999999999999.999998')).toBeVisible();
  expect(screen.getByText('0.001998 USD')).toBeVisible();
  expect(screen.queryByText('0.000084 USD')).not.toBeInTheDocument();
  await click('billingHelp');
  expect(await screen.findByText('0.000084 USD')).toBeVisible();
  const details = screen.getByRole('button', { name: 'settings.cloudAccount.supportDetails' });
  expect(details).toHaveAttribute('aria-expanded', 'false');
  expect(details.parentElement).toContainElement(screen.getByText(formatAccountTime(1700000000)!));
  expect(details.parentElement).toContainElement(screen.getByText('settings.cloudAccount.unavailable'));
  expect(screen.queryByText('9000000000000')).not.toBeInTheDocument();
  fireEvent.click(details);
  expect(details).toHaveAttribute('aria-expanded', 'true');
  expect(document.body.textContent).not.toMatch(/new_api_quota|quotaUnit|99999999999999999999/);
});
it('shows unavailable money without deriving it from raw account units', async () => {
  f.request.mockImplementation(async (r) =>
    r.operation === 'wallet'
      ? {
          success: true,
          data: {
            ...wallet,
            wallet_balance: { status: 'available', amount: { amount: '500000', unit: 'new_api_quota' } },
          },
        }
      : response(r)
  );
  await mount();
  const balance = await screen.findByRole('region', { name: 'settings.cloudAccount.wallet', exact: true });
  expect(within(balance).queryByText(/500000|quotaUnit/)).not.toBeInTheDocument();
  expect(within(balance).getByText('settings.cloudAccount.unavailable')).toBeVisible();
  expect(within(balance).queryByText('1 USD')).not.toBeInTheDocument();
});
it.each([
  ['missing', { amount: '7654321', unit: 'new_api_quota' }, false],
  ['zero', { amount: '0', unit: 'new_api_quota', display_amount: { amount: '0.00', currency: 'USD' } }, true],
] as const)('checks the empty balance hint for a %s subscription display amount', async (_case, remaining, empty) => {
  const subscriptions = { status: 'available', items: [{ ...wallet.subscriptions.items[0], remaining }] };
  f.request.mockImplementation(async (r) =>
    r.operation === 'wallet' ? { success: true, data: { ...wallet, subscriptions } } : response(r)
  );
  await mount();
  expect(await screen.findByText('−$199999999999999.999998')).toBeVisible();
  expect(screen.queryByText('settings.cloudAccount.emptyBalance') !== null).toBe(empty);
  await click('billingHelp');
  expect(await screen.findByText('settings.cloudAccount.allowance')).toBeVisible();
  expect(document.body).not.toHaveTextContent(/7654321|new_api_quota/);
});
it('retains failed same-session wallet as visibly stale and clears on owner replacement before late result', async () => {
  const view = await mount();
  await screen.findByText('−$199999999999999.999998');
  f.request.mockImplementation(async (r) =>
    r.operation === 'wallet' ? { success: false, code: 'CLOUD_TRANSPORT', error: 'RAW SECRET' } : response(r)
  );
  act(() => signalAccountActivity());
  expect(await screen.findByText('settings.cloudAccount.stale')).toBeInTheDocument();
  expect(screen.getByText('−$199999999999999.999998')).toBeInTheDocument();
  f.owner = 'b';
  f.request.mockImplementation((r) =>
    r.operation === 'wallet' ? new Promise(() => {}) : Promise.resolve(response(r))
  );
  view.rerender(view.tree());
  expect(screen.queryByText('−$199999999999999.999998')).not.toBeInTheDocument();
  expect(screen.queryByText('RAW SECRET')).not.toBeInTheDocument();
});
it('resolves an exact catalog label to the corresponding ledger ID', async () => {
  await mount();
  await screen.findByText('actual-model');
  selectTab('officialCatalog');
  await screen.findAllByText('Duplicate');
  selectTab('activityTab');
  fireEvent.change(screen.getByLabelText('settings.cloudAccount.filterModel'), { target: { value: 'Duplicate' } });
  await click('applyFilters');
  await waitFor(() =>
    expect(f.request).toHaveBeenCalledWith({
      operation: 'usage',
      input: { page: 1, page_size: 20, model: 'duplicate' },
    })
  );
});
it('applies page size on commit, retaining the active model and restarting at the first page', async () => {
  await mount();
  await screen.findByText('actual-model');
  selectTab('activityTab');
  fireEvent.change(screen.getByLabelText('settings.cloudAccount.filterModel'), { target: { value: 'gpt' } });
  await click('applyFilters');
  await click('nextPage');
  const size = screen.getByLabelText('settings.cloudAccount.pageSize');
  fireEvent.change(size, { target: { value: '30' } });
  fireEvent.keyDown(size, { key: 'Enter' });
  await waitFor(() =>
    expect(f.request).toHaveBeenCalledWith({ operation: 'usage', input: { page: 1, page_size: 30, model: 'gpt' } })
  );
  fireEvent.change(size, { target: { value: '25' } });
  fireEvent.blur(size);
  await waitFor(() =>
    expect(f.request).toHaveBeenCalledWith({ operation: 'usage', input: { page: 1, page_size: 25, model: 'gpt' } })
  );
});
it('uses validated filters, resets page, and displays refund/request association without task totals', async () => {
  await mount();
  await screen.findByText('actual-model');
  selectTab('activityTab');
  const ledger = within(screen.getByRole('region', { name: 'settings.cloudAccount.usage', exact: true }));
  expect(ledger.getByText('+$0.2468')).toBeVisible();
  expect(ledger.getByText('settings.cloudAccount.refund')).toBeVisible();
  expect(ledger.getByText(/1,000/)).toBeVisible();
  expect(ledger.queryByText('settings.cloudAccount.pageTokens')).toBeNull();
  expect(ledger.getByText('settings.cloudAccount.not_reconciled')).toBeVisible();
  fireEvent.click(ledger.getByText('actual-model'));
  expect(await screen.findByText('req-actual')).toBeVisible();
  expect(screen.getByText('999')).toBeVisible();
  expect(screen.getByText('1', { selector: 'div[class*="field"] > span' })).toBeVisible();
  expect(screen.getByText('settings.cloudAccount.credit')).toBeVisible();
  expect(document.body.textContent).not.toMatch(/123400|quotaUnit/);
  fireEvent.click(document.querySelector('.arco-drawer-close-icon')!);

  expect(ledger.getByText('settings.cloudAccount.not_reconciled')).toBeInTheDocument();
  await click('nextPage');
  await waitFor(() =>
    expect(f.request).toHaveBeenCalledWith({ operation: 'usage', input: { page: 2, page_size: 20 } })
  );
  fireEvent.change(screen.getByLabelText('settings.cloudAccount.filterModel'), { target: { value: 'new-model' } });
  await click('applyFilters');
  await waitFor(() =>
    expect(f.request).toHaveBeenCalledWith({
      operation: 'usage',
      input: { page: 1, page_size: 20, model: 'new-model' },
    })
  );
  expect(ledger.getByText('settings.cloudAccount.noTaskAccounting')).toBeInTheDocument();
});
it('requires deliberate revoke and purpose-bound proof; cancellation clears proof and target', async () => {
  f.request.mockImplementation(async (r) =>
    r.operation === 'revokeDevice'
      ? {
          success: true,
          data: {
            status: 'verification_required',
            verification: {
              purpose: 'device_revocation',
              challenge_id: 'revoke-proof',
              expires_at: Date.now() / 1000 + 60,
              methods: ['password'],
            },
          },
        }
      : response(r)
  );
  // This flow exercises the real device panel and proof modal. Other account
  // panels initiate independent reads and don't participate in revocation.
  await act(async () => {
    await mount({ content: <DevicesPanel /> });
  });
  screen.getByText('Laptop');
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'settings.cloudAccount.revoke Laptop' }));
  });
  expect(f.request.mock.calls.some(([r]) => r.operation === 'revokeDevice')).toBe(false);
  await click('confirmRevoke');
  const secret = screen.getByLabelText('settings.cloudAccount.password');
  fireEvent.change(secret, { target: { value: 'transient' } });
  await click('cancel');
  expect(screen.queryByDisplayValue('transient')).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'settings.cloudAccount.confirmRevoke' })).not.toBeInTheDocument();
});
it('replaces legacy token limits when the open model details refresh to client management', async () => {
  await mount();
  await screen.findByText('Alice');
  selectTab('officialCatalog');
  fireEvent.click((await screen.findAllByText('Duplicate'))[0]);
  expect(await screen.findByText('4,000')).toBeVisible();
  expect(screen.getByText('100')).toBeVisible();

  const { context_limit: _context, max_output_tokens: _output, ...model } = catalogModel;
  f.request.mockImplementation(async (r) =>
    r.operation === 'models'
      ? {
          success: true,
          data: { status: 'available', quote_semantics: 'observed_rules_not_frozen_final_charge', models: [model] },
        }
      : response(r)
  );
  await click('refreshCatalog');
  expect(await screen.findByText('settings.cloudAccount.managedPerModel')).toBeVisible();
  expect(screen.queryByText('4,000')).toBeNull();
  expect(screen.queryByText('100')).toBeNull();
  expect(screen.getByText('0.012345')).toBeInTheDocument();
});
it('explains ambiguous protocol catalog without offering a callable selection', async () => {
  await mount();
  await screen.findByText('Alice');
  selectTab('officialCatalog');
  expect(await screen.findAllByText('settings.cloudAccount.ambiguous_model_protocol')).toHaveLength(2);
  expect(screen.queryByText('tokens * 0.00001')).not.toBeInTheDocument();
  expect(screen.getByText('settings.cloudAccount.quoteNotice')).toBeVisible();
  const rows = screen.getAllByText('Duplicate');
  const checkDetails = async (i: number, protocol: string) => {
    fireEvent.click(rows[i]);
    expect(await screen.findByText(protocol)).toBeVisible();
    expect(screen.getByText('0.012345')).toBeInTheDocument();
    expect(screen.getByText('tokens * 0.00001')).toBeInTheDocument();
    expect(screen.getByText('web_search: 10.25')).toBeInTheDocument();
    expect(screen.getByText('settings.cloudAccount.conditionNotice')).toBeInTheDocument();
    expect(screen.queryByText('500000')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /selectModel/i })).not.toBeInTheDocument();
    fireEvent.click(document.querySelector('.arco-drawer-close-icon')!);
    await waitFor(() => expect(screen.queryByText(protocol)).toBeNull());
  };
  await checkDetails(0, 'Responses');
  await checkDetails(1, 'ChatCompletions');
});
function deferred() {
  let resolve: (r: CloudAccountResponse) => void = vi.fn();
  const promise = new Promise<CloudAccountResponse>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
it('rejects stale usage filter/page results and validates UTF8 and ordered times', async () => {
  const late = deferred();
  f.request.mockImplementation((r) =>
    r.operation === 'usage' && r.input.page === 2 ? late.promise : Promise.resolve(response(r))
  );
  await mount();
  await screen.findByText('actual-model');
  await click('nextPage');
  await waitFor(() =>
    expect(f.request).toHaveBeenCalledWith({ operation: 'usage', input: { page: 2, page_size: 20 } })
  );
  fireEvent.change(screen.getByLabelText('settings.cloudAccount.filterModel'), { target: { value: '界'.repeat(86) } });
  expect(screen.getByRole('button', { name: 'settings.cloudAccount.applyFilters' })).toBeDisabled();
  fireEvent.change(screen.getByLabelText('settings.cloudAccount.filterModel'), { target: { value: 'fresh' } });
  fireEvent.click(screen.getAllByRole('combobox')[0]);
  fireEvent.click(await screen.findByText('settings.cloudAccount.customTime', { selector: '.arco-select-option' }));
  const startTime = screen.getByLabelText('settings.cloudAccount.startTime');
  const endTime = screen.getByLabelText('settings.cloudAccount.endTime');
  fireEvent.change(startTime, { target: { value: '2026-12-02' } });
  fireEvent.change(endTime, { target: { value: '2026-12-01' } });
  expect(screen.getByRole('button', { name: 'settings.cloudAccount.applyFilters' })).toBeDisabled();
  fireEvent.change(startTime, { target: { value: '' } });
  fireEvent.change(endTime, { target: { value: '' } });
  await click('applyFilters');
  await within(screen.getByRole('region', { name: 'settings.cloudAccount.usage' })).findByText('actual-model');
  await act(async () =>
    late.resolve({
      success: true,
      data: {
        read_started_at: 1,
        as_of: 2,
        status: 'available',
        completeness: 'not_reconciled',
        page: 2,
        page_size: 20,
        has_more: false,
        items: [
          {
            id: 'old',
            created_at: 1,
            kind: 'consume',
            direction: 'debit',
            quota: null,
            model: 'old-filter',
            prompt_tokens: '0',
            completion_tokens: '0',
            request_id: 'old-request',
          },
        ],
      },
    })
  );
  expect(screen.queryByText('old-filter')).not.toBeInTheDocument();
});
it('rejects a delayed old grant wallet after same-account generation replacement', async () => {
  const late = deferred();
  let current = session;
  let walletCalls = 0;
  f.request.mockImplementation((r) =>
    r.operation === 'session'
      ? Promise.resolve({ success: true, data: current })
      : r.operation === 'wallet' && ++walletCalls === 1
        ? late.promise
        : Promise.resolve(response(r))
  );
  await mount({ immediateSessionFocus: true });
  await screen.findByText('Alice');
  await waitFor(() => expect(walletCalls).toBe(1));
  current = { ...session, generation: '2', account: { ...session.account, display_name: 'Relogged Alice' } };
  await refocus();
  await screen.findByText('Relogged Alice');
  await act(async () =>
    late.resolve({
      success: true,
      data: {
        ...wallet,
        wallet_balance: {
          status: 'available',
          amount: { amount: '111111', unit: 'new_api_quota', display_amount: { amount: '0.222222', currency: 'USD' } },
        },
      },
    })
  );
  expect(screen.queryByText('$0.222222')).not.toBeInTheDocument();
});
it('keeps unconfirmed current revoke connected, then confirmed removal clears official identity without retry', async () => {
  let confirmed = false;
  f.request.mockImplementation(async (r) =>
    r.operation === 'revokeDevice'
      ? confirmed
        ? { success: true, data: { status: 'revoked' } }
        : { success: false, code: 'CLOUD_TRANSPORT', error: 'SECRET' }
      : response(r)
  );
  await mount();
  await screen.findByText('Alice');
  selectTab('devicesTab');
  await screen.findByText('This desktop');
  await revoke('This desktop');
  await click('confirmRevoke');
  await screen.findByText('settings.cloudAccount.requestFailed');
  expect(screen.getByText('Alice')).toBeInTheDocument();
  expect(f.request.mock.calls.filter(([r]) => r.operation === 'revokeDevice')).toHaveLength(1);
  confirmed = true;
  await click('confirmRevoke');
  await waitFor(() => expect(screen.queryByText('Alice')).not.toBeInTheDocument());
  expect(await screen.findByText('settings.cloudAccount.deviceRevoked')).toBeInTheDocument();
});
it('cannot authorize a different-purpose challenge', async () => {
  f.request.mockImplementation(async (r) =>
    r.operation === 'revokeDevice'
      ? {
          success: true,
          data: {
            status: 'verification_required',
            verification: {
              purpose: 'login',
              challenge_id: 'wrong',
              expires_at: Date.now() / 1000 + 60,
              methods: ['totp'],
            },
          },
        }
      : r.operation === 'verify'
        ? { success: true, data: { result: 'device_revoked' } }
        : response(r)
  );
  await mount();
  await screen.findByText('Alice');
  selectTab('devicesTab');
  await screen.findByText('Laptop');
  await revoke('Laptop');
  await click('confirmRevoke');
  expect(await screen.findByText('settings.cloudAccount.unsupported')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'settings.cloudAccount.verify' })).toBeDisabled();
});
it('clears target and proof on owner switch; delayed revoke A cannot clear connected B', async () => {
  const late = deferred();
  f.request.mockImplementation((r) => (r.operation === 'revokeDevice' ? late.promise : Promise.resolve(response(r))));
  const view = await mount();
  await screen.findByText('Alice');
  selectTab('devicesTab');
  await screen.findByText('This desktop');
  await revoke('This desktop');
  await click('confirmRevoke');
  f.owner = 'b';
  view.rerender(view.tree());
  await screen.findByText('Alice');
  await act(async () => late.resolve({ success: true, data: { status: 'revoked' } }));
  expect(screen.getByText('Alice')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'settings.cloudAccount.confirmRevoke' })).not.toBeInTheDocument();
});
it('shows unavailable wallet/usage and empty log pages as unknown accounting, without raw reasons', async () => {
  f.request.mockImplementation(async (r) =>
    r.operation === 'wallet'
      ? {
          success: true,
          data: {
            ...wallet,
            wallet_balance: { status: 'unavailable', reason: 'batch_updates_enabled' },
            device_limit: { status: 'unlimited' },
            subscriptions: { status: 'unavailable', items: [] },
          },
        }
      : r.operation === 'usage'
        ? {
            success: true,
            data: {
              read_started_at: 1,
              as_of: 2,
              status: 'unavailable',
              reason: 'SECRET_RAW_REASON',
              completeness: 'not_reconciled',
              page: 1,
              page_size: 20,
              has_more: false,
              items: [],
            },
          }
        : response(r)
  );
  await mount();
  expect(await screen.findByText('settings.cloudAccount.batch_updates_enabled')).toBeInTheDocument();
  expect(screen.queryByText('settings.cloudAccount.unlimited')).not.toBeInTheDocument();
  expect(within(recent()).getByText('settings.cloudAccount.readFailed')).toBeVisible();
  expect(within(recent()).queryByText('settings.cloudAccount.emptyUsage')).toBeNull();
  selectTab('activityTab');
  const ledger = within(screen.getByRole('region', { name: 'settings.cloudAccount.usage', exact: true }));
  expect(ledger.getByText('settings.cloudAccount.readFailed')).toBeVisible();
  expect(ledger.queryByText('settings.cloudAccount.emptyUsage')).toBeNull();
  expect(screen.queryByText('SECRET_RAW_REASON')).not.toBeInTheDocument();
});
it('finishes other-device proof once and renders the refreshed authoritative device list', async () => {
  let confirmed = false;
  f.request.mockImplementation(async (r) => {
    if (r.operation === 'revokeDevice')
      return {
        success: true,
        data: {
          status: 'verification_required',
          verification: {
            purpose: 'device_revocation',
            challenge_id: 'proof-other',
            expires_at: Date.now() / 1000 + 60,
            methods: ['password'],
          },
        },
      };
    if (r.operation === 'verify') {
      confirmed = true;
      return { success: true, data: { result: 'device_revoked' } };
    }
    if (r.operation === 'devices' && confirmed)
      return {
        success: true,
        data: {
          items: [
            {
              id: 'other',
              label: 'Laptop confirmed',
              current: false,
              status: 'revoked',
              created_at: 1,
              last_active_at: 2,
              expires_at: 3,
            },
          ],
        },
      };
    return response(r);
  });
  await mount();
  await screen.findByText('Alice');
  selectTab('devicesTab');
  await screen.findByText('Laptop');
  await revoke('Laptop');
  await click('confirmRevoke');
  fireEvent.change(await screen.findByLabelText('settings.cloudAccount.password'), {
    target: { value: 'proof-secret' },
  });
  await click('verify');
  expect(await screen.findByText('Laptop confirmed')).toBeInTheDocument();
  expect(screen.getByText('Alice')).toBeInTheDocument();
  expect(screen.queryByDisplayValue('proof-secret')).not.toBeInTheDocument();
  expect(f.request.mock.calls.filter(([r]) => r.operation === 'verify')).toHaveLength(1);
});
it('settles a login catalog interrupted by opening and cancelling a device dialog, then permits explicit refresh', async () => {
  const original = deferred();
  let loggedIn = false;
  let catalogs = 0;
  f.request.mockImplementation((r) => {
    if (r.operation === 'session' && !loggedIn)
      return Promise.resolve({ success: true, data: { state: 'disconnected', generation: '0' } });
    if (r.operation === 'login') {
      loggedIn = true;
      return Promise.resolve({ success: true, data: session });
    }
    if (r.operation === 'models' && ++catalogs === 1) return original.promise;
    return Promise.resolve(response(r));
  });
  await mount();
  fireEvent.change(await screen.findByLabelText('settings.cloudAccount.username'), { target: { value: 'alice' } });
  fireEvent.change(screen.getByLabelText('settings.cloudAccount.password'), { target: { value: 'password' } });
  await click('login');
  await screen.findByText('Alice');
  selectTab('devicesTab');
  await screen.findByText('Laptop');
  await revoke('Laptop');
  await click('cancel');
  await act(async () => original.resolve({ success: false, code: 'CLOUD_TRANSPORT', error: 'OLD SECRET' }));
  await screen.findByText('Alice');
  selectTab('officialCatalog');
  await screen.findAllByText('Duplicate');
  const before = catalogs;
  await click('refreshCatalog');
  await waitFor(() => expect(catalogs).toBe(before + 1));
  expect(screen.queryByText('settings.cloudAccount.catalogFailed')).not.toBeInTheDocument();
  expect(screen.queryByText('OLD SECRET')).not.toBeInTheDocument();
});
it('permits a new catalog refresh when a same-session device action supersedes a pending refresh', async () => {
  const original = deferred();
  let catalogs = 0;
  f.request.mockImplementation((r) =>
    r.operation === 'models' && ++catalogs === 2 ? original.promise : Promise.resolve(response(r))
  );
  await mount();
  await screen.findByText('Alice');
  selectTab('officialCatalog');
  await screen.findAllByText('Duplicate');
  await click('refreshCatalog');
  await revoke('Laptop');
  await click('cancel');
  await act(async () => original.resolve({ success: false, code: 'CLOUD_TRANSPORT', error: 'OLD SECRET' }));
  await click('refreshCatalog');
  await waitFor(() => expect(catalogs).toBe(3));
  expect(screen.getAllByText('Duplicate')).toHaveLength(2);
  expect(screen.queryByText('settings.cloudAccount.catalogFailed')).not.toBeInTheDocument();
});

const purchaseQuote: CloudTopupQuote = {
  amount: 10,
  amount_unit: 'USD',
  payment_method: 'alipay',
  provider: 'epay_v1',
  payable_money: '71.23',
  currency: 'CNY',
  credited_quota: '5000001',
  quota_unit: 'new_api_quota',
  conversion_version: 'a'.repeat(64),
  quote_version: 'b'.repeat(64),
  fee_scope: 'gateway_payable_total',
};
function purchaseOrder(change: Partial<CloudTopupOrder> = {}): CloudTopupOrder {
  return {
    ...purchaseQuote,
    order_id: 'original-order',
    owner_id: session.account.id,
    status: 'pending',
    created_at: 123,
    completed_at: 0,
    handoff_status: 'available',
    handoff_expires_at: Math.floor(Date.now() / 1000) + 3600,
    expiry_scope: 'local_handoff_only',
    ...change,
  };
}
const purchaseRegion = () => {
  selectTab('purchaseTab');
  return within(screen.getByRole('region', { name: 'settings.cloudAccount.purchase' }));
};
const ownedRegion = () => {
  selectTab('purchaseTab');
  return within(screen.getByRole('region', { name: 'settings.cloudAccount.ownedOrders' }));
};
function purchaseResponse(r: CloudAccountRequest): CloudAccountResponse {
  if (r.operation === 'topupOptions')
    return {
      success: true,
      data: { status: 'available', options: [purchaseQuote], unsupported_providers: ['stripe'] },
    };
  if (r.operation === 'topupCreateAndOpen') return { success: true, data: purchaseOrder() };
  if (r.operation === 'topupOrders' && r.input.order_id)
    return { success: true, data: { items: [purchaseOrder()], has_more: false, next_before_id: 17 } };
  return response(r);
}
async function buy() {
  const options = { name: /10 USD.*71.23 CNY/ };
  const target = screen.queryByRole('radio', options) ?? (await screen.findByRole('radio', options));
  await act(async () => {
    fireEvent.click(target);
  });
  await click('confirmPurchase');
}
const creates = () => f.request.mock.calls.map(([r]) => r).filter((r) => r.operation === 'topupCreateAndOpen');
const orderReads = () =>
  f.request.mock.calls
    .map(([r]) => r)
    .filter((r) => r.operation === 'topupOrders' && r.input.order_id === 'original-order');
async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

describe('native purchase and owned orders', () => {
  let desktop: Window['electronAPI'];
  beforeEach(() => {
    defaultTab = 'purchaseTab';
    desktop = window.electronAPI;
    f.request.mockImplementation(async (r) => purchaseResponse(r));
    vi.spyOn(window, 'open').mockImplementation(() => null);
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: desktop, writable: true });
  });
  it('keeps the exact offer when switching payment methods and reopening the same order', async () => {
    const wechat = { ...purchaseQuote, payment_method: 'wxpay', payable_money: '72.56', quote_version: 'c'.repeat(64) };
    f.request.mockImplementation(async (req) => {
      if (req.operation === 'topupOptions')
        return {
          success: true,
          data: { status: 'available', options: [purchaseQuote, wechat], unsupported_providers: [] },
        };
      if (req.operation === 'topupCreateAndOpen') return { success: true, data: purchaseOrder(wechat) };
      if (req.operation === 'topupOrders' && creates().length > 0)
        return { success: true, data: { items: [purchaseOrder(wechat)], has_more: false, next_before_id: 0 } };
      return purchaseResponse(req);
    });
    await mount();
    fireEvent.click(await screen.findByRole('radio', { name: /10 USD.*71.23 CNY/ }));
    fireEvent.click(screen.getByRole('radio', { name: /wxpay.*72.56 CNY/ }));
    expect(screen.getByRole('radio', { name: /10 USD.*72.56 CNY/ })).toBeChecked();
    await click('confirmPurchase');
    await screen.findByText('original-order');
    expect(creates()).toHaveLength(1);
    expect(creates()[0].input).toMatchObject({
      amount: 10,
      payment_method: 'wxpay',
      quote_version: wechat.quote_version,
    });
    fireEvent.click(document.querySelector('.arco-modal-close-icon')!);
    expect(await ownedRegion().findByText('original-order')).toBeVisible();
    await click('currentPurchase');
    expect(await purchaseRegion().findByText('original-order')).toBeVisible();
    expect(creates()).toHaveLength(1);
  });

  it('shows unavailable top-up without unsupported providers or a buy path', async () => {
    f.request.mockImplementation(async (r) =>
      r.operation === 'topupOptions'
        ? { success: true, data: { status: 'unavailable', options: [], unsupported_providers: ['stripe', 'creem'] } }
        : response(r)
    );
    await mount();
    expect(await screen.findByText('settings.cloudAccount.purchaseUnavailable')).toBeInTheDocument();
    expect(screen.queryByText(/stripe|creem/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'settings.cloudAccount.confirmPurchase' })).not.toBeInTheDocument();
    expect(creates()).toHaveLength(0);
  });
  it('shows the face value and exact payable total without raw quota, provider or version strings', async () => {
    await mount();
    await screen.findByRole('radio', { name: /10 USD.*71.23 CNY/ });
    const panel = purchaseRegion();
    expect(panel.getByText('10 USD')).toBeVisible();
    expect(panel.getByText('71.23 CNY')).toBeVisible();
    expect(panel.getByText('settings.cloudAccount.purchaseNotice')).toBeVisible();
    expect(document.body.textContent).not.toMatch(/5000001|quotaUnit|epay_v1|a{64}|b{64}/);
    expect(creates()).toHaveLength(0);

    await buy();
    expect(await panel.findByText('original-order')).toBeInTheDocument();
    expect(creates()).toHaveLength(1);
    expect(creates()[0].input.idempotency_key).toMatch(/^[a-f0-9-]{36}$/);
    expect(window.open).not.toHaveBeenCalled();
  });
  it.each(['CLOUD_TRANSPORT', 'CLOUD_AUTH_REQUIRED'])(
    'keeps ambiguous %s original key/terms, no auto retry, and deliberate new intent warning',
    async (code) => {
      f.request.mockImplementation(async (r) =>
        r.operation === 'topupCreateAndOpen'
          ? { success: false, code, error: 'RAW_PAYMENT_SECRET' }
          : purchaseResponse(r)
      );
      await mount();
      await buy();
      await screen.findByText('settings.cloudAccount.purchaseAmbiguous');
      expect(creates()).toHaveLength(1);
      await click('retryPurchase');
      await waitFor(() => expect(creates()).toHaveLength(2));
      expect(creates()[1].input).toEqual(creates()[0].input);
      expect(screen.queryByText('RAW_PAYMENT_SECRET')).not.toBeInTheDocument();
      await click('refreshOrders');
      await click('changePurchase');
      expect(screen.getByText('settings.cloudAccount.newPurchaseWarning')).toBeInTheDocument();
      expect(creates()).toHaveLength(2);
      await click('startNewPurchase');
      await buy();
      expect(creates()[2].input.idempotency_key).not.toBe(creates()[0].input.idempotency_key);
    }
  );
  it('shows fresh conflict terms and requires explicit reconfirm with a new key', async () => {
    const revised = {
      ...purchaseQuote,
      payable_money: '80.45',
      credited_quota: '5000022',
      quote_version: 'c'.repeat(64),
    };
    f.request.mockImplementation(async (r) =>
      r.operation === 'topupCreateAndOpen'
        ? { success: false, code: 'CLOUD_TOPUP_CONFLICT', error: 'SECRET' }
        : r.operation === 'topupQuote'
          ? { success: true, data: revised }
          : purchaseResponse(r)
    );
    await mount();
    await buy();
    expect(await screen.findByText('80.45 CNY')).toBeInTheDocument();
    expect(creates()).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'settings.cloudAccount.retryPurchase' })).toBeDisabled();
    await click('reconfirmPurchase');
    expect(creates()).toHaveLength(2);
    expect(creates()[1].input).toMatchObject({
      amount: 10,
      payment_method: 'alipay',
      quote_version: revised.quote_version,
    });
    expect(creates()[1].input.idempotency_key).not.toBe(creates()[0].input.idempotency_key);
  });
  it('retains known original order after injected native opener failure; reopens the same intent without URL exposure', async () => {
    f.request.mockImplementation(async (r) =>
      r.operation === 'topupCreateAndOpen'
        ? { success: false, code: 'CLOUD_CHECKOUT_OPEN_FAILED', error: 'SIGNED_SECRET', order: purchaseOrder() }
        : purchaseResponse(r)
    );
    await mount();
    await buy();
    expect(await purchaseRegion().findByText('original-order')).toBeInTheDocument();
    expect(screen.getByText('settings.cloudAccount.checkoutFailed')).toBeInTheDocument();
    await click('reopenCheckout');
    expect(creates()[1].input).toEqual(creates()[0].input);
    expect(document.body.innerHTML).not.toContain('SIGNED_SECRET');
    expect(window.open).not.toHaveBeenCalled();
  });
  it('requires a browser-local second click, and return/focus cannot mark paid', async () => {
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: undefined, writable: true });
    f.request.mockImplementation(async (r) =>
      r.operation === 'topupCreateAndOpen'
        ? { success: true, data: purchaseOrder({ checkout_url: 'https://pay.example/?sign=SIGNED_SECRET' }) }
        : purchaseResponse(r)
    );
    await mount();
    await screen.findByRole('radio', { name: /10 USD.*71.23 CNY/ });
    vi.useFakeTimers();
    await buy();
    await advance(0);
    expect(screen.getByRole('button', { name: 'settings.cloudAccount.openCheckout' })).toBeInTheDocument();
    expect(window.open).not.toHaveBeenCalled();
    expect(document.body.innerHTML).not.toContain('SIGNED_SECRET');
    await click('openCheckout');
    expect(window.open).toHaveBeenCalledWith(
      'https://pay.example/?sign=SIGNED_SECRET',
      '_blank',
      'noopener,noreferrer'
    );
    await refocus();
    expect(orderReads()).toHaveLength(1);
    await advance(1999);
    expect(orderReads()).toHaveLength(1);
    await advance(1);
    expect(orderReads()).toHaveLength(2);
    expect(purchaseRegion().getByText('settings.cloudAccount.order_pending')).toBeInTheDocument();
  });
  it('polls at 2/5/10 seconds, stops at 60, then manually observes late paid without local credit or task resume', async () => {
    let paid = false;
    f.request.mockImplementation(async (r) =>
      r.operation === 'topupOrders' && r.input.order_id
        ? {
            success: true,
            data: {
              items: [purchaseOrder({ status: paid ? 'paid' : 'pending' })],
              has_more: false,
              next_before_id: 17,
            },
          }
        : purchaseResponse(r)
    );
    await mount();
    await screen.findByRole('radio');
    vi.useFakeTimers();
    await buy();
    await advance(1999);
    expect(orderReads()).toHaveLength(0);
    await advance(1);
    expect(orderReads()).toHaveLength(1);
    await advance(4999);
    expect(orderReads()).toHaveLength(1);
    await advance(1);
    expect(orderReads()).toHaveLength(2);
    await advance(10000);
    expect(orderReads()).toHaveLength(3);
    await advance(43000);
    expect(orderReads()).toHaveLength(7);
    expect(screen.getByText('settings.cloudAccount.orderProcessing')).toBeInTheDocument();
    await advance(30000);
    expect(orderReads()).toHaveLength(7);
    const walletBefore = f.request.mock.calls.filter(([r]) => r.operation === 'wallet').length;
    const usageBefore = f.request.mock.calls.filter(([r]) => r.operation === 'usage').length;
    paid = true;
    await click('refreshOrder');
    await advance(0);
    expect(purchaseRegion().getByText('settings.cloudAccount.order_paid')).toBeInTheDocument();
    expect(f.request.mock.calls.filter(([r]) => r.operation === 'wallet')).toHaveLength(walletBefore + 1);
    expect(f.request.mock.calls.filter(([r]) => r.operation === 'usage')).toHaveLength(usageBefore + 1);
    expect(screen.getByText('−$199999999999999.999998')).toBeInTheDocument();
    expect(
      f.request.mock.calls.every(([r]) =>
        [
          'wallet',
          'usage',
          'models',
          'devices',
          'session',
          'capabilities',
          'topupOptions',
          'topupCreateAndOpen',
          'topupOrders',
        ].includes(r.operation)
      )
    ).toBe(true);
    await advance(60000);
    expect(orderReads()).toHaveLength(8);
  });
  it.each(['failed', 'expired'] as const)(
    'stops for authoritative %s while manual late paid remains observable',
    async (status) => {
      let current: CloudTopupOrder['status'] = status;
      f.request.mockImplementation(async (r) =>
        r.operation === 'topupOrders' && r.input.order_id
          ? {
              success: true,
              data: {
                items: [purchaseOrder({ status: current, handoff_status: 'expired' })],
                has_more: false,
                next_before_id: 17,
              },
            }
          : purchaseResponse(r)
      );
      await mount();
      await screen.findByRole('radio');
      vi.useFakeTimers();
      await buy();
      await advance(2000);
      expect(purchaseRegion().getByText(`settings.cloudAccount.order_${status}`)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'settings.cloudAccount.reopenCheckout' })).toBeDisabled();
      await advance(60000);
      expect(orderReads()).toHaveLength(1);
      current = 'paid';
      await click('refreshOrder');
      await advance(0);
      expect(purchaseRegion().getByText('settings.cloudAccount.order_paid')).toBeInTheDocument();
    }
  );
  it('expires only the local handoff without cancel/refund, retains pending and permits a late paid read', async () => {
    let paid = false;
    f.request.mockImplementation(async (r) =>
      r.operation === 'topupCreateAndOpen'
        ? { success: true, data: purchaseOrder({ handoff_expires_at: Math.floor(Date.now() / 1000) + 1 }) }
        : r.operation === 'topupOrders' && r.input.order_id && paid
          ? { success: true, data: { items: [purchaseOrder({ status: 'paid' })], has_more: false, next_before_id: 17 } }
          : purchaseResponse(r)
    );
    await mount();
    await screen.findByRole('radio');
    vi.useFakeTimers();
    await buy();
    await advance(1000);
    expect(screen.getByText('settings.cloudAccount.handoffUnavailable')).toBeInTheDocument();
    expect(purchaseRegion().getByText('settings.cloudAccount.order_pending')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'settings.cloudAccount.reopenCheckout' })).toBeDisabled();
    expect(creates()).toHaveLength(1);
    paid = true;
    await click('refreshOrder');
    expect(purchaseRegion().getByText('settings.cloudAccount.order_paid')).toBeInTheDocument();
  });
  it('keeps original ambiguous intent across same-generation device choose/cancel and rejects its delayed response', async () => {
    const late = deferred();
    f.request.mockImplementation((r) =>
      r.operation === 'topupCreateAndOpen' ? late.promise : Promise.resolve(purchaseResponse(r))
    );
    await mount();
    await buy();
    await revoke('Laptop');
    await click('cancel');
    await act(async () =>
      late.resolve({ success: true, data: purchaseOrder({ checkout_url: 'https://pay.example/?sign=SIGNED_SECRET' }) })
    );
    expect(window.open).not.toHaveBeenCalled();
    expect(screen.queryByText('original-order')).not.toBeInTheDocument();
    await click('retryPurchase');
    expect(creates()[1].input).toEqual(creates()[0].input);
  });
  it('discards browser handoff on same-generation scope changes and restores it only by deliberate same-intent replay', async () => {
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: undefined, writable: true });
    f.request.mockImplementation(async (r) =>
      r.operation === 'topupCreateAndOpen'
        ? { success: true, data: purchaseOrder({ checkout_url: 'https://pay.example/?sign=SIGNED_SECRET' }) }
        : purchaseResponse(r)
    );
    await mount();
    await buy();
    await screen.findByRole('button', { name: 'settings.cloudAccount.openCheckout' });
    await revoke('Laptop');
    await click('cancel');
    expect(screen.queryByRole('button', { name: 'settings.cloudAccount.openCheckout' })).not.toBeInTheDocument();
    expect(purchaseRegion().getByText('original-order')).toBeInTheDocument();
    await click('reopenCheckout');
    expect(creates()[1].input).toEqual(creates()[0].input);
    await click('openCheckout');
    expect(window.open).toHaveBeenCalledTimes(1);
  });
  it('cleans timers/inflight publication on unmount and owner replacement', async () => {
    const late = deferred();
    f.request.mockImplementation((r) =>
      r.operation === 'topupOrders' && r.input.order_id ? late.promise : Promise.resolve(purchaseResponse(r))
    );
    const view = await mount();
    await screen.findByRole('radio');
    vi.useFakeTimers();
    await buy();
    await advance(2000);
    f.owner = 'b';
    view.rerender(view.tree());
    await advance(0);
    expect(screen.queryByText('original-order')).not.toBeInTheDocument();
    await act(async () =>
      late.resolve({
        success: true,
        data: { items: [purchaseOrder({ status: 'paid' })], has_more: false, next_before_id: 17 },
      })
    );
    expect(screen.queryByText('original-order')).not.toBeInTheDocument();
    view.unmount();
    const before = f.request.mock.calls.length;
    await advance(120000);
    expect(f.request).toHaveBeenCalledTimes(before);
  });
  it('rejects delayed A create after browser owner or same-owner generation replacement', async () => {
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: undefined, writable: true });
    const late = deferred();
    let current = session;
    f.request.mockImplementation((r) =>
      r.operation === 'topupCreateAndOpen'
        ? late.promise
        : r.operation === 'session'
          ? Promise.resolve({ success: true, data: current })
          : Promise.resolve(purchaseResponse(r))
    );
    await mount({ immediateSessionFocus: true });
    await buy();
    expect(creates()).toHaveLength(1);
    current = { ...session, generation: '2', account: { ...session.account, display_name: 'Relogged Alice' } };
    await refocus();
    await screen.findByText('Relogged Alice');
    await act(async () =>
      late.resolve({ success: true, data: purchaseOrder({ checkout_url: 'https://pay.example/?sign=SIGNED_SECRET' }) })
    );
    expect(screen.queryByRole('button', { name: 'settings.cloudAccount.openCheckout' })).not.toBeInTheDocument();
    expect(screen.queryByText('original-order')).not.toBeInTheDocument();
    expect(window.open).not.toHaveBeenCalled();
  });
  it('uses actual owned cursor/filter semantics, resets cursor and rejects stale pages', async () => {
    const late = deferred();
    f.request.mockImplementation((r) =>
      r.operation === 'topupOrders'
        ? r.input.before_id
          ? late.promise
          : Promise.resolve({
              success: true,
              data: {
                items: [purchaseOrder({ order_id: r.input.order_id || 'first-order' })],
                has_more: true,
                next_before_id: 93,
              },
            })
        : Promise.resolve(purchaseResponse(r))
    );
    await mount();
    await screen.findByText('first-order');
    await click('moreOrders');
    expect(f.request).toHaveBeenCalledWith({ operation: 'topupOrders', input: { page_size: 20, before_id: 93 } });
    fireEvent.change(ownedRegion().getByLabelText('settings.cloudAccount.orderId'), {
      target: { value: 'filtered-order' },
    });
    await click('applyOrderFilters');
    await ownedRegion().findByText('filtered-order');
    expect(f.request).toHaveBeenCalledWith({
      operation: 'topupOrders',
      input: { order_id: 'filtered-order', page_size: 20 },
    });
    await act(async () =>
      late.resolve({
        success: true,
        data: { items: [purchaseOrder({ order_id: 'stale-order' })], has_more: false, next_before_id: 17 },
      })
    );
    expect(screen.queryByText('stale-order')).not.toBeInTheDocument();
    expect(ownedRegion().getByText('filtered-order')).toBeInTheDocument();
    fireEvent.change(ownedRegion().getByLabelText('settings.cloudAccount.orderPageSize'), { target: { value: '51' } });
    await click('applyOrderFilters');
    const requests = f.request.mock.calls.map(([r]) => r).filter((r) => r.operation === 'topupOrders');
    expect(requests.every((r) => (r.input.page_size ?? 20) <= 50)).toBe(true);
  });
  it('applies status filters with no old cursor and renders empty, stale, and unavailable history truthfully', async () => {
    let unavailable = false;
    f.request.mockImplementation(async (r) =>
      r.operation === 'topupOrders'
        ? unavailable
          ? { success: false, code: 'CLOUD_TRANSPORT', error: 'RAW_ORDER_SECRET' }
          : { success: true, data: { items: [], has_more: false, next_before_id: 0 } }
        : purchaseResponse(r)
    );
    await mount();
    await screen.findByText('settings.cloudAccount.emptyOrders');
    fireEvent.click(ownedRegion().getByRole('combobox'));
    fireEvent.click(await screen.findByText('settings.cloudAccount.order_paid', { selector: '.arco-select-option' }));
    await click('applyOrderFilters');
    expect(f.request).toHaveBeenCalledWith({ operation: 'topupOrders', input: { page_size: 20, status: 'paid' } });
    unavailable = true;
    await click('refreshOrders');
    await waitFor(() => expect(ownedRegion().getByText('settings.cloudAccount.stale')).toBeInTheDocument());
    fireEvent.change(ownedRegion().getByLabelText('settings.cloudAccount.orderId'), {
      target: { value: 'unknown-order' },
    });
    await click('applyOrderFilters');
    await waitFor(() => expect(ownedRegion().getByText('settings.cloudAccount.readFailed')).toBeInTheDocument());
    expect(document.body.innerHTML).not.toContain('RAW_ORDER_SECRET');
  });
  it('permits keyboard selection and confirmation without launching checkout', async () => {
    const user = userEvent.setup();
    await mount();
    const radio = await screen.findByRole('radio', { name: /10 USD.*71.23 CNY/ });
    radio.focus();
    await user.keyboard(' ');
    const confirm = screen.getByRole('button', { name: 'settings.cloudAccount.confirmPurchase' });
    expect(confirm).toBeEnabled();
    confirm.focus();
    await user.keyboard('{Enter}');
    await purchaseRegion().findByText('original-order');
    expect(creates()).toHaveLength(1);
    expect(window.open).not.toHaveBeenCalled();
  });
  it('does not create without secure key generation', async () => {
    vi.spyOn(crypto, 'randomUUID').mockImplementation(() => {
      throw new Error('unavailable');
    });
    await mount();
    await buy();
    expect(creates()).toHaveLength(0);
    expect(screen.getByText('settings.cloudAccount.purchaseUnavailable')).toBeInTheDocument();
  });
  it('cleans polling on logout and same-owner generation replacement', async () => {
    let current: CloudAccountResponse = { success: true, data: session };
    f.request.mockImplementation(async (r) => {
      if (r.operation === 'session') return current;
      if (r.operation === 'logout') {
        current = { success: true, data: { state: 'disconnected', generation: '3' } };
        return { success: true, data: { remote_revocation: 'confirmed' } };
      }
      return purchaseResponse(r);
    });
    await mount({ immediateSessionFocus: true });
    await screen.findByRole('radio');
    vi.useFakeTimers();
    await buy();
    expect(screen.getByText('original-order')).toBeInTheDocument();
    expect(orderReads()).toHaveLength(0);
    current = {
      success: true,
      data: { ...session, generation: '2', account: { ...session.account, display_name: 'Relogged Alice' } },
    };
    await refocus();
    await advance(0);
    expect(screen.getByText('Relogged Alice')).toBeInTheDocument();
    expect(screen.queryByText('original-order')).not.toBeInTheDocument();
    // The foreground event also reads the current order once. Its scheduled polling must stop.
    expect(orderReads()).toHaveLength(1);
    await advance(10000);
    expect(orderReads()).toHaveLength(1);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'settings.cloudAccount.topUp' }));
    });
    await advance(100);
    await buy();
    await click('logout');
    await advance(0);
    expect(screen.queryByRole('region', { name: 'settings.cloudAccount.purchase' })).not.toBeInTheDocument();
    const before = orderReads().length;
    await advance(60000);
    expect(orderReads()).toHaveLength(before);
  });
  it('never lets a stale pending read replace observed paid', async () => {
    const pending = deferred();
    let reads = 0;
    f.request.mockImplementation((r) =>
      r.operation === 'topupOrders' && r.input.order_id
        ? ++reads === 1
          ? pending.promise
          : Promise.resolve({
              success: true,
              data: { items: [purchaseOrder({ status: 'paid' })], has_more: false, next_before_id: 17 },
            })
        : Promise.resolve(purchaseResponse(r))
    );
    await mount();
    await buy();
    await screen.findByText('original-order');
    await click('refreshOrder');
    await click('refreshOrder');
    await purchaseRegion().findByText('settings.cloudAccount.order_paid');
    await act(async () =>
      pending.resolve({ success: true, data: { items: [purchaseOrder()], has_more: false, next_before_id: 17 } })
    );
    expect(purchaseRegion().getByText('settings.cloudAccount.order_paid')).toBeInTheDocument();
  });
  it('accepts an earlier dispatched owned paid result after a later pending observation and refreshes billing once', async () => {
    const earlier = deferred();
    let reads = 0;
    f.request.mockImplementation((r) =>
      r.operation === 'topupOrders' && r.input.order_id
        ? ++reads === 1
          ? earlier.promise
          : Promise.resolve({ success: true, data: { items: [purchaseOrder()], has_more: false, next_before_id: 17 } })
        : Promise.resolve(purchaseResponse(r))
    );
    await mount();
    await screen.findByRole('radio');
    vi.useFakeTimers();
    await buy();
    await click('refreshOrder');
    await click('refreshOrder');
    expect(reads).toBe(2);
    expect(purchaseRegion().getByText('settings.cloudAccount.order_pending')).toBeInTheDocument();
    const wallets = f.request.mock.calls.filter(([r]) => r.operation === 'wallet').length;
    const usages = f.request.mock.calls.filter(([r]) => r.operation === 'usage').length;
    await act(async () =>
      earlier.resolve({
        success: true,
        data: { items: [purchaseOrder({ status: 'paid' })], has_more: false, next_before_id: 17 },
      })
    );
    expect(purchaseRegion().getByText('settings.cloudAccount.order_paid')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'settings.cloudAccount.reopenCheckout' })).toBeDisabled();
    expect(f.request.mock.calls.filter(([r]) => r.operation === 'wallet')).toHaveLength(wallets + 1);
    expect(f.request.mock.calls.filter(([r]) => r.operation === 'usage')).toHaveLength(usages + 1);
    await click('refreshOrder');
    expect(purchaseRegion().getByText('settings.cloudAccount.order_paid')).toBeInTheDocument();
    expect(f.request.mock.calls.filter(([r]) => r.operation === 'wallet')).toHaveLength(wallets + 1);
    expect(f.request.mock.calls.filter(([r]) => r.operation === 'usage')).toHaveLength(usages + 1);
    expect(window.open).not.toHaveBeenCalled();
  });
  it('continues superseding an earlier nonterminal owned read with the later dispatched read', async () => {
    const earlier = deferred();
    let reads = 0;
    f.request.mockImplementation((r) =>
      r.operation === 'topupOrders' && r.input.order_id
        ? ++reads === 1
          ? earlier.promise
          : Promise.resolve({ success: true, data: { items: [purchaseOrder()], has_more: false, next_before_id: 17 } })
        : Promise.resolve(purchaseResponse(r))
    );
    await mount();
    await screen.findByRole('radio');
    vi.useFakeTimers();
    await buy();
    await click('refreshOrder');
    await click('refreshOrder');
    const wallets = f.request.mock.calls.filter(([r]) => r.operation === 'wallet').length;
    const usages = f.request.mock.calls.filter(([r]) => r.operation === 'usage').length;
    await act(async () =>
      earlier.resolve({
        success: true,
        data: { items: [purchaseOrder({ handoff_status: 'expired' })], has_more: false, next_before_id: 17 },
      })
    );
    expect(purchaseRegion().getByText('settings.cloudAccount.order_pending')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'settings.cloudAccount.reopenCheckout' })).toBeEnabled();
    expect(purchaseRegion().getByText('settings.cloudAccount.handoff_available')).toBeInTheDocument();
    expect(f.request.mock.calls.filter(([r]) => r.operation === 'wallet')).toHaveLength(wallets);
    expect(f.request.mock.calls.filter(([r]) => r.operation === 'usage')).toHaveLength(usages);
  });
  it('refreshes authoritative billing when a deliberate same-intent reopen discovers paid', async () => {
    let reopened = false;
    f.request.mockImplementation(async (r) =>
      r.operation === 'topupCreateAndOpen'
        ? { success: true, data: purchaseOrder({ status: reopened ? 'paid' : 'pending' }) }
        : purchaseResponse(r)
    );
    await mount();
    await buy();
    const wallets = f.request.mock.calls.filter(([r]) => r.operation === 'wallet').length;
    reopened = true;
    await click('reopenCheckout');
    await purchaseRegion().findByText('settings.cloudAccount.order_paid');
    await waitFor(() =>
      expect(f.request.mock.calls.filter(([r]) => r.operation === 'wallet')).toHaveLength(wallets + 1)
    );
    expect(creates()[1].input).toEqual(creates()[0].input);
  });
  it('stops continuous checks at 60 seconds even while the owned read is unresolved', async () => {
    const late = deferred();
    f.request.mockImplementation((r) =>
      r.operation === 'topupOrders' && r.input.order_id ? late.promise : Promise.resolve(purchaseResponse(r))
    );
    await mount();
    await screen.findByRole('radio');
    vi.useFakeTimers();
    await buy();
    await advance(60000);
    expect(orderReads()).toHaveLength(1);
    expect(screen.getByText('settings.cloudAccount.orderProcessing')).toBeInTheDocument();
    await act(async () =>
      late.resolve({ success: true, data: { items: [purchaseOrder()], has_more: false, next_before_id: 17 } })
    );
    await advance(60000);
    expect(orderReads()).toHaveLength(1);
  });
  it('offers no browser second-click handoff if no validated checkout URL was returned', async () => {
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: undefined, writable: true });
    await mount();
    await buy();
    expect(await screen.findByText('settings.cloudAccount.checkoutFailed')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'settings.cloudAccount.openCheckout' })).not.toBeInTheDocument();
    expect(purchaseRegion().getByText('original-order')).toBeInTheDocument();
    expect(window.open).not.toHaveBeenCalled();
  });
  it('cannot transfer delayed browser purchase A into local owner B', async () => {
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: undefined, writable: true });
    const late = deferred();
    f.request.mockImplementation((r) =>
      r.operation === 'topupCreateAndOpen' ? late.promise : Promise.resolve(purchaseResponse(r))
    );
    const view = await mount();
    await buy();
    f.owner = 'b';
    view.rerender(view.tree());
    await act(async () =>
      late.resolve({
        success: true,
        data: purchaseOrder({
          owner_id: 'original-cloud-owner',
          checkout_url: 'https://pay.example/?sign=SIGNED_SECRET',
        }),
      })
    );
    expect(screen.queryByText('original-cloud-owner')).not.toBeInTheDocument();
    expect(screen.queryByText('original-order')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'settings.cloudAccount.openCheckout' })).not.toBeInTheDocument();
    expect(window.open).not.toHaveBeenCalled();
    expect(creates()).toHaveLength(1);
  });
  it('retains paid when a delayed same-intent create snapshot returns pending', async () => {
    const late = deferred();
    let attempts = 0;
    f.request.mockImplementation((r) =>
      r.operation === 'topupCreateAndOpen'
        ? ++attempts === 2
          ? late.promise
          : Promise.resolve(purchaseResponse(r))
        : r.operation === 'topupOrders' && r.input.order_id
          ? Promise.resolve({
              success: true,
              data: { items: [purchaseOrder({ status: 'paid' })], has_more: false, next_before_id: 17 },
            })
          : Promise.resolve(purchaseResponse(r))
    );
    await mount();
    await buy();
    await click('reopenCheckout');
    await click('refreshOrder');
    await purchaseRegion().findByText('settings.cloudAccount.order_paid');
    await act(async () => late.resolve({ success: true, data: purchaseOrder() }));
    expect(purchaseRegion().getByText('settings.cloudAccount.order_paid')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'settings.cloudAccount.reopenCheckout' })).toBeDisabled();
  });
  it('does not restart the 60 second polling window after same-generation dialog scope changes', async () => {
    await mount();
    await screen.findByRole('radio');
    vi.useFakeTimers();
    await buy();
    await advance(60000);
    const reads = orderReads().length;
    await revoke('Laptop');
    await click('cancel');
    await advance(30000);
    expect(orderReads()).toHaveLength(reads);
    expect(screen.getByText('settings.cloudAccount.orderProcessing')).toBeInTheDocument();
    await click('refreshOrder');
    expect(orderReads()).toHaveLength(reads + 1);
  });
  it('fences an old pending replay when the already-visible new-intent confirmation is used', async () => {
    const late = deferred();
    let attempt = 0;
    f.request.mockImplementation((r) =>
      r.operation === 'topupCreateAndOpen'
        ? ++attempt === 2
          ? late.promise
          : Promise.resolve({
              success: true,
              data: purchaseOrder({ order_id: attempt === 3 ? 'fresh-order' : 'original-order' }),
            })
        : Promise.resolve(purchaseResponse(r))
    );
    await mount();
    await buy();
    await purchaseRegion().findByText('original-order');
    await click('changePurchase');
    await click('reopenCheckout');
    expect(creates()).toHaveLength(2);
    await click('startNewPurchase');
    await act(async () => late.resolve({ success: true, data: purchaseOrder() }));
    await buy();
    expect(creates()).toHaveLength(3);
    expect(creates()[1].input).toEqual(creates()[0].input);
    expect(creates()[2].input.idempotency_key).not.toBe(creates()[0].input.idempotency_key);
    expect(await purchaseRegion().findByText('fresh-order')).toBeInTheDocument();
    expect(purchaseRegion().queryByText('original-order')).not.toBeInTheDocument();
    expect(purchaseRegion().queryByText('settings.cloudAccount.purchaseAmbiguous')).not.toBeInTheDocument();
  });
  it('cannot let an old replay settling after the new purchase replace the new intent or clear its state', async () => {
    const late = deferred();
    let attempt = 0;
    f.request.mockImplementation((r) =>
      r.operation === 'topupCreateAndOpen'
        ? ++attempt === 2
          ? late.promise
          : Promise.resolve({
              success: true,
              data: purchaseOrder({ order_id: attempt >= 3 ? 'fresh-order' : 'original-order' }),
            })
        : Promise.resolve(purchaseResponse(r))
    );
    await mount();
    await buy();
    await click('changePurchase');
    await click('reopenCheckout');
    await click('startNewPurchase');
    await buy();
    await purchaseRegion().findByText('fresh-order');
    await act(async () => late.resolve({ success: true, data: purchaseOrder() }));
    expect(purchaseRegion().getByText('fresh-order')).toBeInTheDocument();
    expect(purchaseRegion().queryByText('original-order')).not.toBeInTheDocument();
    await click('reopenCheckout');
    expect(creates()[3].input).toEqual(creates()[2].input);
    expect(window.open).not.toHaveBeenCalled();
  });
  it('refreshes authoritative wallet and usage once for paid history recovery without replacing the ambiguous intent', async () => {
    let recovered = false;
    f.request.mockImplementation(async (r) =>
      r.operation === 'topupCreateAndOpen'
        ? { success: false, code: 'CLOUD_TRANSPORT', error: 'controlled ambiguity' }
        : r.operation === 'topupOrders' && !r.input.order_id
          ? {
              success: true,
              data: {
                items: recovered ? [purchaseOrder({ status: 'paid', handoff_status: 'expired' })] : [],
                has_more: false,
                next_before_id: recovered ? 17 : 0,
              },
            }
          : purchaseResponse(r)
    );
    await mount();
    await buy();
    await screen.findByText('settings.cloudAccount.purchaseAmbiguous');
    const wallets = f.request.mock.calls.filter(([r]) => r.operation === 'wallet').length;
    const usages = f.request.mock.calls.filter(([r]) => r.operation === 'usage').length;
    recovered = true;
    await click('refreshOrders');
    await ownedRegion().findByText('settings.cloudAccount.order_paid');
    await click('retryPurchase');
    expect(creates()[1].input).toEqual(creates()[0].input);
    await waitFor(() => {
      expect(f.request.mock.calls.filter(([r]) => r.operation === 'wallet')).toHaveLength(wallets + 1);
      expect(f.request.mock.calls.filter(([r]) => r.operation === 'usage')).toHaveLength(usages + 1);
    });
    await click('refreshOrders');
    await click('refreshOrders');
    expect(f.request.mock.calls.filter(([r]) => r.operation === 'wallet')).toHaveLength(wallets + 1);
    expect(f.request.mock.calls.filter(([r]) => r.operation === 'usage')).toHaveLength(usages + 1);
    expect(screen.getByText('−$199999999999999.999998')).toBeInTheDocument();
    expect(purchaseRegion().queryByText('original-order')).not.toBeInTheDocument();
  });
  it('deduplicates paid detail and history billing notifications within the same live scope', async () => {
    let historyPaid = false;
    f.request.mockImplementation(async (r) =>
      r.operation === 'topupCreateAndOpen'
        ? { success: true, data: purchaseOrder({ status: 'paid' }) }
        : r.operation === 'topupOrders' && !r.input.order_id
          ? {
              success: true,
              data: {
                items: historyPaid ? [purchaseOrder({ status: 'paid' })] : [],
                has_more: false,
                next_before_id: historyPaid ? 17 : 0,
              },
            }
          : purchaseResponse(r)
    );
    await mount();
    await screen.findByRole('radio');
    const wallets = f.request.mock.calls.filter(([r]) => r.operation === 'wallet').length;
    const usages = f.request.mock.calls.filter(([r]) => r.operation === 'usage').length;
    await buy();
    await purchaseRegion().findByText('settings.cloudAccount.order_paid');
    historyPaid = true;
    await click('refreshOrders');
    await ownedRegion().findByText('settings.cloudAccount.order_paid');
    expect(f.request.mock.calls.filter(([r]) => r.operation === 'wallet')).toHaveLength(wallets + 1);
    expect(f.request.mock.calls.filter(([r]) => r.operation === 'usage')).toHaveLength(usages + 1);
  });
  it('does not refresh billing for an old scope history response arriving after owner replacement', async () => {
    const late = deferred();
    let historyReads = 0;
    f.request.mockImplementation((r) =>
      r.operation === 'topupOrders' && !r.input.order_id && ++historyReads === 2
        ? late.promise
        : Promise.resolve(purchaseResponse(r))
    );
    const view = await mount();
    await screen.findByText('settings.cloudAccount.emptyOrders');
    await click('refreshOrders');
    f.owner = 'b';
    view.rerender(view.tree());
    await screen.findByText('Alice');
    selectTab('purchaseTab');
    await screen.findByText('settings.cloudAccount.emptyOrders');
    const wallets = f.request.mock.calls.filter(([r]) => r.operation === 'wallet').length;
    const usages = f.request.mock.calls.filter(([r]) => r.operation === 'usage').length;
    await act(async () =>
      late.resolve({
        success: true,
        data: { items: [purchaseOrder({ status: 'paid' })], has_more: false, next_before_id: 17 },
      })
    );
    expect(f.request.mock.calls.filter(([r]) => r.operation === 'wallet')).toHaveLength(wallets);
    expect(f.request.mock.calls.filter(([r]) => r.operation === 'usage')).toHaveLength(usages);
    expect(screen.queryByText('original-order')).not.toBeInTheDocument();
  });
});
