import React from 'react';
import { Button } from '@arco-design/web-react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MemoryRouter, Outlet } from 'react-router-dom';
import { SWRConfig, useSWRConfig } from 'swr';
import type { CloudAccountRequest } from '@/common/types/platform/cloudAccount';
import type { IProvider, TProviderWithModel } from '@/common/config/storage';
import { useAionrsModelSelection } from '@/renderer/pages/conversation/platforms/aionrs/useAionrsModelSelection';
import { ManagedImageNotice } from '@/renderer/components/chat/SendBox/ManagedImageNotice';
import CloudAccount from '@/renderer/components/settings/SettingsModal/CloudAccount';
import { fromApiModel } from '@/common/adapter/apiModelMapper';
const f = vi.hoisted(() => ({ desktop: true, request: vi.fn(), tabs: [] as unknown[], providers: [] as IProvider[] }));
vi.mock('@/common', () => ({ ipcBridge: { mode: { listProviders: { invoke: async () => f.providers } } } }));
vi.mock('@/renderer/hooks/agent/useGoogleAuthModels', () => ({ useGoogleAuthModels: () => ({ isGoogleAuth: false }) }));
vi.mock('@/renderer/hooks/context/AuthContext', () => ({
  useAuth: () => ({ status: 'authenticated', user: { id: 'local-user' } }),
}));
vi.mock('@/renderer/hooks/system/useCrossSessionRateLimitNotice', () => ({ useCrossSessionRateLimitNotice: () => {} }));
vi.mock('@/renderer/hooks/context/LayoutContext', () => ({ useLayoutContext: () => ({ isMobile: false }) }));
vi.mock('@/renderer/hooks/context/ThemeContext', () => ({ useThemeContext: () => ({ fontScale: 1, theme: 'light' }) }));
vi.mock('@/renderer/pages/settings/AgentSettings', () => ({ default: () => null }));
vi.mock('@/renderer/hooks/system/useExtensionSettingsTabs', () => ({ useExtensionSettingsTabs: () => f.tabs }));
vi.mock('@/renderer/hooks/system/useExtI18n', () => ({
  useExtI18n: () => ({ resolveExtTabName: (tab: { name: string }) => tab.name }),
}));
vi.mock('@/renderer/utils/platform', () => ({
  isElectronDesktop: () => f.desktop,
  resolveExtensionAssetUrl: (url: string) => url,
}));
vi.mock('@/renderer/components/settings/SettingsModal/CloudAccount/transport', () => ({
  requestCloudAccount: f.request,
}));
vi.mock('@/renderer/pages/conversation/Preview', () => ({ usePreviewContext: () => ({ isOpen: false }) }));
// Settings navigation does not depend on Arco's calendar or its delayed blur.
vi.mock('@arco-design/web-react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@arco-design/web-react')>()),
  DatePicker: ({ inputProps }: { inputProps: React.InputHTMLAttributes<HTMLInputElement> }) => (
    <input {...inputProps} />
  ),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en-US' } }) }));
vi.mock('@/renderer/components/settings/SettingsModal/contents/ModelModalContent', () => ({
  default: () => <div>model-content</div>,
}));
vi.mock('@/renderer/components/settings/SettingsModal/contents/AgentModalContent', () => ({ default: () => null }));
vi.mock('@/renderer/components/settings/SettingsModal/contents/ToolsModalContent', () => ({ default: () => null }));
vi.mock('@/renderer/components/settings/SettingsModal/contents/SystemModalContent', () => ({ default: () => null }));
vi.mock('@/renderer/components/settings/SettingsModal/contents/AboutModalContent', () => ({ default: () => null }));
vi.mock('@/renderer/components/settings/SettingsModal/contents/WebuiModalContent', () => ({ default: () => null }));
vi.mock('@/renderer/components/settings/SettingsModal/contents/ExtensionSettingsTabContent', () => ({
  default: () => null,
}));
import {
  useCloudAccount,
  CloudAccountProvider,
} from '@/renderer/components/settings/SettingsModal/CloudAccount/Provider';
import SettingsModal from '@/renderer/components/settings/SettingsModal';
import SettingsSider from '@/renderer/pages/settings/components/SettingsSider';
import { getBuiltinSettingsNavItems } from '@/renderer/pages/settings/components/SettingsPageWrapper';
import SiderFooter from '@/renderer/components/layout/Sider/SiderFooter';
import AionrsModelSelector from '@/renderer/pages/conversation/platforms/aionrs/AionrsModelSelector';
import Router from '@/renderer/components/layout/Router';

beforeEach(() => {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: vi.fn(() => ({ matches: false, addListener: vi.fn(), removeListener: vi.fn() })),
  });
  f.desktop = true;
  f.providers = [];
  f.tabs = [];
  f.request.mockReset();
  f.request.mockImplementation(async (r: CloudAccountRequest) => ({
    success: true,
    data:
      r.operation === 'capabilities'
        ? {
            availability: 'available',
            registration_enabled: true,
            password_login_enabled: true,
            password_reset_enabled: true,
            email_verification_required: false,
            anti_bot: 'not_required',
            password_min_length: 8,
            password_max_length: 128,
          }
        : { state: 'disconnected', generation: '1' },
  }));
  window.location.hash = '#/settings/cloud-account';
});
afterEach(cleanup);
function host(children: React.ReactNode) {
  return (
    <SWRConfig value={{ provider: () => new Map(), shouldRetryOnError: false }}>
      <CloudAccountProvider>{children}</CloudAccountProvider>
    </SWRConfig>
  );
}
it('opens the login modal from the sidebar footer and preserves the WebUI logout action', async () => {
  window.location.hash = '#/settings';
  const logout = vi.fn();
  const openLogin = vi.fn();
  render(
    host(
      <Router
        layout={
          <>
            <SiderFooter
              isMobile={false}
              isSettings={false}
              theme='light'
              siderTooltipProps={{}}
              onSettingsClick={() => {}}
              onThemeToggle={() => {}}
              showLogout
              onLogoutClick={logout}
              onOpenLogin={openLogin}
            />
            <Outlet />
          </>
        }
      />
    )
  );
  // WebUI auth logout still works independently of cloud session
  fireEvent.click(await screen.findByText('settings.googleLogout'));
  expect(logout).toHaveBeenCalledTimes(1);
  // Cloud account entry opens the login modal (not navigating to settings route)
  fireEvent.click(await screen.findByRole('button', { name: 'settings.cloudAccount.entry' }));
  expect(openLogin).toHaveBeenCalledTimes(1);
});
it('uses the same native feature in the modal and clears typed secrets on modal close/reopen', async () => {
  const view = render(
    host(
      <MemoryRouter>
        <SettingsModal visible defaultTab='model' onCancel={() => {}} />
      </MemoryRouter>
    )
  );
  fireEvent.click(await screen.findByRole('button', { name: 'settings.cloudAccount.entry' }));
  const input = await screen.findByLabelText('settings.cloudAccount.password');
  fireEvent.change(input, { target: { value: 'modal-secret' } });
  view.rerender(
    host(
      <MemoryRouter>
        <SettingsModal visible={false} defaultTab='cloud-account' onCancel={() => {}} />
      </MemoryRouter>
    )
  );
  await waitFor(() => expect(screen.queryByDisplayValue('modal-secret')).not.toBeInTheDocument());
  view.rerender(
    host(
      <MemoryRouter>
        <SettingsModal visible defaultTab='cloud-account' onCancel={() => {}} />
      </MemoryRouter>
    )
  );
  expect(await screen.findByLabelText('settings.cloudAccount.password')).toHaveValue('');
});
it('keeps cloud account discoverable and extension anchors ordered in desktop and browser settings', () => {
  for (const desktop of [true, false]) {
    f.desktop = desktop;
    f.tabs = [
      { id: 'before-cloud', name: 'Before cloud', position: { relativeTo: 'cloud-account', placement: 'before' } },
    ];
    const view = render(
      host(
        <MemoryRouter>
          <SettingsSider />
        </MemoryRouter>
      )
    );
    expect(
      screen.getByText('Before cloud').compareDocumentPosition(screen.getByText('settings.cloudAccount.entry')) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    expect(getBuiltinSettingsNavItems(desktop, (key) => key).find((item) => item.id === 'cloud-account')?.path).toBe(
      'cloud-account'
    );
    view.unmount();
  }
});
it('opens the actual account route from the disconnected official model menu without selecting a BYOK model', async () => {
  const select = vi.fn();
  window.location.hash = '#/settings';
  render(
    host(
      <Router
        layout={
          <>
            <AionrsModelSelector
              selection={{
                providers: [],
                current_model: undefined,
                getAvailableModels: () => [],
                handleSelectModel: select,
                getDisplayModelName: () => '',
              }}
            />
            <Outlet />
          </>
        }
      />
    )
  );
  fireEvent.click(await screen.findByTestId('aionrs-model-selector'));
  fireEvent.click(await screen.findByRole('button', { name: 'settings.cloudAccount.entry' }));
  expect(await screen.findByLabelText('settings.cloudAccount.username')).toBeInTheDocument();
  expect(select).not.toHaveBeenCalled();
});

it('retains a BYOK selection through native login without a model-selection mutation', async () => {
  const byok = {
    id: 'own-provider',
    name: 'BYOK',
    platform: 'openai',
    models: ['own-model'],
    use_model: 'own-model',
  } as TProviderWithModel;
  const select = vi.fn();
  const Current = () => {
    const selection = useAionrsModelSelection({ initialModel: byok, onSelectModel: select });
    return <span>{selection.current_model?.use_model}</span>;
  };
  f.request.mockImplementation(async (r: CloudAccountRequest) =>
    r.operation === 'login'
      ? {
          success: true,
          data: {
            state: 'connected',
            generation: '2',
            account: { id: '42', username: 'alice', display_name: 'Connected Alice', email: null },
          },
        }
      : r.operation === 'models'
        ? { success: false, code: 'CLOUD_TRANSPORT', error: 'safe' }
        : {
            success: true,
            data:
              r.operation === 'capabilities'
                ? {
                    availability: 'available',
                    registration_enabled: true,
                    password_login_enabled: true,
                    password_reset_enabled: false,
                    email_verification_required: false,
                    anti_bot: 'not_required',
                    password_min_length: 8,
                    password_max_length: 128,
                  }
                : { state: 'disconnected', generation: '1' },
          }
  );
  render(
    host(
      <MemoryRouter>
        <CloudAccount />
        <Current />
      </MemoryRouter>
    )
  );
  fireEvent.change(await screen.findByLabelText('settings.cloudAccount.username'), { target: { value: 'alice' } });
  fireEvent.change(screen.getByLabelText('settings.cloudAccount.password'), { target: { value: 'password' } });
  fireEvent.click(
    screen
      .getAllByRole('button', { name: 'settings.cloudAccount.login' })
      .find((button) => button.matches('[type="submit"]'))!
  );
  expect(await screen.findByText('Connected Alice')).toBeInTheDocument();
  expect(screen.getByText('own-model')).toBeInTheDocument();
  expect(select).not.toHaveBeenCalled();
});

it('clears a rehydrated official selection using the existing disabled-provider metadata', async () => {
  f.providers = [
    {
      id: 'old-managed',
      managed_by: 'cloud_account',
      enabled: false,
      name: 'Cloud',
      models: ['official-model'],
    } as IProvider,
  ];
  const rehydrated = fromApiModel({ provider_id: 'old-managed', model: 'official-model' });
  expect(rehydrated.managed_by).toBeUndefined();
  const Current = () => {
    const selection = useAionrsModelSelection({ initialModel: rehydrated, onSelectModel: vi.fn() });
    return <span data-testid='current-selection'>{selection.current_model?.use_model ?? selection.managedBlock}</span>;
  };
  render(
    host(
      <MemoryRouter>
        <Current />
      </MemoryRouter>
    )
  );
  await waitFor(() => expect(screen.getByTestId('current-selection')).toHaveTextContent('login_required'));
});

it('updates the active official protocol without a model switch and blocks a withdrawn selection', async () => {
  const official = {
    id: 'official',
    name: 'Managed',
    platform: 'openai',
    base_url: '',
    api_key: '',
    managed_by: 'cloud_account',
    enabled: true,
    models: ['plain-text', 'tools-text'],
    model_settings: {
      'plain-text': { supports_tools: false, openai_api_mode: 'responses' },
      'tools-text': { supports_tools: true, openai_api_mode: 'chat_completions' },
    },
  } as IProvider;
  f.providers = [official];
  let catalogError: string | undefined;
  let models: unknown[] = [];
  let generation = '1';
  f.request.mockImplementation(async (r: CloudAccountRequest) => ({
    success: !(r.operation === 'models' && catalogError),
    code: catalogError,
    data:
      r.operation === 'models'
        ? { status: 'available', models, quote_semantics: 'x' }
        : r.operation === 'capabilities'
          ? {
              availability: 'available',
              registration_enabled: true,
              password_login_enabled: true,
              password_reset_enabled: false,
              email_verification_required: false,
              anti_bot: 'not_required',
              password_min_length: 8,
              password_max_length: 128,
            }
          : {
              state: 'connected',
              generation,
              account: { id: '42', username: 'alice', display_name: 'Alice', email: null },
            },
  }));
  const select = vi.fn().mockResolvedValue(true);
  const Current = () => {
    const { refreshCatalog, reload } = useCloudAccount();
    const selection = useAionrsModelSelection({
      initialModel: fromApiModel({ provider_id: 'official', model: 'plain-text' }),
      onSelectModel: select,
    });
    return (
      <>
        <span data-testid='selected'>{selection.current_model?.use_model ?? 'none'}</span>
        <span data-testid='blocked'>{selection.managedBlock}</span>
        <span data-testid='protocol'>{selection.current_model?.model_settings?.['plain-text']?.openai_api_mode}</span>
        <AionrsModelSelector selection={selection} />
        <Button onClick={() => void refreshCatalog()}>refresh persisted providers</Button>
        <Button onClick={reload}>restore session</Button>
      </>
    );
  };
  const Ready = () => (useCloudAccount().session?.state === 'connected' ? <Current /> : null);
  render(
    host(
      <MemoryRouter>
        <Ready />
      </MemoryRouter>
    )
  );
  await waitFor(() => expect(screen.getByTestId('selected')).toHaveTextContent('plain-text'));
  fireEvent.click(screen.getByTestId('aionrs-model-selector'));
  expect(await screen.findByText('settings.cloudAccount.official · Managed')).toBeInTheDocument();
  expect((await screen.findAllByText('plain-text')).length).toBeGreaterThan(1);
  f.providers = [
    {
      ...official,
      model_settings: {
        ...official.model_settings,
        'plain-text': { supports_tools: false, openai_api_mode: 'chat_completions' },
      },
    },
  ];
  fireEvent.click(screen.getByText('refresh persisted providers'));
  await waitFor(() => expect(screen.getByTestId('protocol')).toHaveTextContent('chat_completions'));
  expect(screen.getByTestId('selected')).toHaveTextContent('plain-text');
  f.providers = [official];
  fireEvent.click(screen.getByText('refresh persisted providers'));
  await waitFor(() => expect(screen.getByTestId('protocol')).toHaveTextContent('responses'));
  expect(screen.getByTestId('selected')).toHaveTextContent('plain-text');
  expect(select).not.toHaveBeenCalled();
  fireEvent.click(screen.getByTestId('aionrs-model-selector'));
  const options = await screen.findAllByText('tools-text');
  fireEvent.click(options[0]);
  await waitFor(() => expect(screen.getByTestId('selected')).toHaveTextContent('tools-text'));
  f.providers = [{ ...official, models: ['plain-text'] }];
  fireEvent.click(screen.getByText('refresh persisted providers'));
  await waitFor(() => expect(screen.getByTestId('selected')).toHaveTextContent('none'));
  await waitFor(() => expect(screen.getByTestId('blocked')).toHaveTextContent('model_unavailable'));
  const verifyReason = async (reason: string) => {
    fireEvent.click(screen.getByText('refresh persisted providers'));
    await waitFor(() => expect(screen.getByTestId('blocked')).toHaveTextContent(reason));
    expect(screen.getByTestId('selected')).toHaveTextContent('none');
  };
  models = [
    { model_id: 'tools-text', protocol: 'NewProtocol', selection_unavailable_reason: 'unsupported_verification' },
  ];
  await verifyReason('protocol_unsupported');
  models = [
    { model_id: 'tools-text', protocol: 'Responses', selection_unavailable_reason: 'ambiguous_model_protocol' },
  ];
  await verifyReason('model_ambiguous');
  models = [
    { model_id: 'tools-text', protocol: 'Responses', selection_unavailable_reason: 'unsupported_verification' },
  ];
  await verifyReason('capability_unsupported');
  catalogError = 'CLOUD_POLICY';
  await verifyReason('permission_denied');
  f.providers = [official];
  catalogError = 'CLOUD_TRANSPORT';
  await verifyReason('catalog_unavailable');
  catalogError = undefined;
  models = [];
  fireEvent.click(screen.getByText('refresh persisted providers'));
  await waitFor(() => expect(screen.getByTestId('selected')).toHaveTextContent('tools-text'));
  expect(screen.getByTestId('blocked')).toBeEmptyDOMElement();
  catalogError = 'CLOUD_RATE_LIMITED';
  await verifyReason('rate_limited');
  catalogError = undefined;
  generation = '2';
  fireEvent.click(screen.getByText('restore session'));
  await waitFor(() => expect(screen.getByTestId('blocked')).toHaveTextContent('permission_denied'));
  expect(screen.getByTestId('selected')).toHaveTextContent('none');
  expect(select).toHaveBeenCalledTimes(1);
});
it('rechecks an expired image grant on attachment, including same-count replacements, and coalesces rapid picks', async () => {
  let now = 1700000000000;
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    let vision = true;
    const official: IProvider = {
      id: 'managed',
      name: 'Managed',
      platform: 'new-api',
      base_url: '',
      api_key: '',
      managed_by: 'cloud_account',
      models: ['opaque'],
    };
    f.request.mockImplementation(async (r: CloudAccountRequest) => {
      if (r.operation === 'session')
        return {
          success: true,
          data: {
            state: 'connected',
            generation: '1',
            account: { id: '1', username: 'qa', display_name: 'QA', email: null },
          },
        };
      if (r.operation === 'models') {
        f.providers = [
          {
            ...official,
            model_settings: {
              opaque: {
                openai_api_mode: 'responses',
                image_input: vision ? 'supported' : 'unsupported',
              },
            },
          },
        ];
        return { success: true, data: { status: 'available', quote_semantics: 'x', models: [] } };
      }
      return { success: true, data: {} };
    });
    const model = { ...official, use_model: 'opaque' };
    const select = vi.fn();
    const Current = ({ files }: { files: string[] }) => {
      const { current_model } = useAionrsModelSelection({ initialModel: model, onSelectModel: select });
      return (
        <>
          <span>{current_model?.use_model}</span>
          <ManagedImageNotice model={current_model} files={files} />
        </>
      );
    };
    const catalogs = () => f.request.mock.calls.filter(([r]) => r.operation === 'models');
    const view = render(host(<Current files={[]} />));
    await screen.findByText('opaque');
    expect(catalogs()).toHaveLength(1);
    now += 30001;
    vision = false;
    view.rerender(host(<Current files={['a.jpg']} />));
    await screen.findByText('conversation.chat.managedTextOnlyImages');
    expect(catalogs()).toHaveLength(2);
    view.rerender(host(<Current files={['b.jpg']} />));
    expect(catalogs()).toHaveLength(2);
    now += 30001;
    vision = true;
    view.rerender(host(<Current files={['c.jpg']} />));
    await waitFor(() => expect(screen.queryByText('conversation.chat.managedTextOnlyImages')).toBeNull());
    expect(catalogs()).toHaveLength(3);
    expect(catalogs().at(-1)).toEqual([{ operation: 'models', input: { fresh: true } }]);
    expect(select).not.toHaveBeenCalled();
  } finally {
    clock.mockRestore();
  }
});
it('recovers a cold managed choice and checks the catalog on conversation reopen without touching BYOK', async () => {
  let now = 1700000000000;
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    const select = vi.fn();
    const official: IProvider = {
      id: 'managed',
      managed_by: 'cloud_account',
      name: 'Managed',
      platform: 'new-api',
      base_url: '',
      api_key: '',
      models: ['unknown-text'],
      model_settings: { 'unknown-text': { supports_tools: true, openai_api_mode: 'chat_completions' } },
    };
    const own = { ...official, id: 'own', managed_by: undefined };
    f.providers = [{ ...official, models: [] }, own];
    f.request.mockImplementation(async (r: CloudAccountRequest) => {
      if (r.operation === 'models') {
        f.providers = [official, own];
        return { success: true, data: { status: 'available', quote_semantics: 'x', models: [] } };
      }
      if (r.operation === 'session')
        return {
          success: true,
          data: {
            state: 'connected',
            generation: '1',
            account: { id: '1', username: 'qa', display_name: 'QA', email: null },
          },
        };
      return { success: true, data: {} };
    });
    const Current = ({ model }: { model: TProviderWithModel }) => {
      const { mutate } = useSWRConfig();
      syncProviders = () => mutate('providers');
      const selection = useAionrsModelSelection({ initialModel: model, onSelectModel: select });
      return <span data-testid='selected'>{selection.current_model?.id ?? 'none'}</span>;
    };
    const reads = () => f.request.mock.calls.filter(([r]) => r.operation === 'models').length;
    let syncProviders!: () => Promise<unknown>;
    const view = render(host(<Current key='cold' model={{ ...official, use_model: 'unknown-text' }} />));
    await waitFor(() => expect(screen.getByTestId('selected')).toHaveTextContent('managed'));
    expect(reads()).toBe(1);
    now += 30001;
    view.rerender(host(<Current key='own' model={{ ...own, use_model: 'unknown-text' }} />));
    expect(screen.getByTestId('selected')).toHaveTextContent('own');
    expect(reads()).toBe(1);
    f.providers = [{ ...official, models: [] }, own];
    await act(async () => {
      await syncProviders();
    });
    const model = fromApiModel({ provider_id: 'managed', model: 'unknown-text' });
    view.rerender(host(<Current key='reopened' model={model} />));
    await waitFor(() => expect(reads()).toBe(2));
    await waitFor(() => expect(screen.getByTestId('selected')).toHaveTextContent('managed'));
    view.rerender(host(<Current key='again' model={model} />));
    await waitFor(() => expect(screen.getByTestId('selected')).toHaveTextContent('managed'));
    expect(reads()).toBe(2);
    expect(select).not.toHaveBeenCalled();
  } finally {
    clock.mockRestore();
  }
});
