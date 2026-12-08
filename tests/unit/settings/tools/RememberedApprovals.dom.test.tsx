import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import RememberedApprovals from '@/renderer/pages/settings/ToolsSettings/RememberedApprovals';

const { list, remove, changed, authState } = vi.hoisted(() => ({
  list: vi.fn(),
  remove: vi.fn(),
  changed: vi.fn((_listener: (event: { user_id: string }) => void) => vi.fn()),
  authState: { status: 'authenticated', user: { id: 'user-1' } } as {
    status: string;
    user: { id: string } | null;
  },
}));
vi.mock('@/common/adapter/ipcBridge', () => ({
  approval: { list: { invoke: list }, remove: { invoke: remove }, changed: { on: changed } },
  auth: { currentUser: { invoke: vi.fn(async () => ({ id: 'desktop-user' })) } },
}));
vi.mock('@/renderer/hooks/context/AuthContext', () => ({ useAuthContextSafe: () => authState }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, string>) =>
      key === 'messages.confirmation.yesAlwaysAllowCommand'
        ? `Yes, always allow running ${options?.command}`
        : (options?.defaultValue ?? key),
  }),
}));

const gitApproval = {
  id: 'approval-git',
  scope: { kind: 'command', command: 'git' },
  label: 'messages.confirmation.yesAlwaysAllowCommand',
  params: { command: 'git' },
  created_at: 1,
};

const renderPanel = () =>
  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0, shouldRetryOnError: false }}>
      <RememberedApprovals />
    </SWRConfig>
  );

describe('remembered approval settings', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authState.status = 'authenticated';
    authState.user = { id: 'user-1' };
    list.mockResolvedValue({ items: [gitApproval] });
    remove.mockResolvedValue(undefined);
  });

  it('clears the previous actor list while authentication changes', async () => {
    const view = renderPanel();
    expect(await screen.findByText('Yes, always allow running git')).toBeInTheDocument();
    authState.status = 'unauthenticated';
    authState.user = null;
    view.rerender(
      <SWRConfig value={{ provider: () => new Map() }}>
        <RememberedApprovals />
      </SWRConfig>
    );
    expect(screen.queryByText('Yes, always allow running git')).not.toBeInTheDocument();
  });

  it('refreshes on the current actor approval change event', async () => {
    renderPanel();
    expect(await screen.findByText('Yes, always allow running git')).toBeInTheDocument();
    const listener = changed.mock.calls[0][0];
    list.mockResolvedValue({ items: [] });
    act(() => listener({ user_id: 'other-user' }));
    expect(list).toHaveBeenCalledTimes(1);
    act(() => listener({ user_id: 'user-1' }));
    expect(await screen.findByText('settings.rememberedApprovals.empty')).toBeInTheDocument();
  });

  it('loads the authenticated user approvals and shows the canonical scope label', async () => {
    renderPanel();

    expect(await screen.findByText('Yes, always allow running git')).toBeInTheDocument();
    expect(list).toHaveBeenCalledWith();
    expect(screen.getByRole('button', { name: 'settings.rememberedApprovals.remove' })).toBeInTheDocument();
  });

  it('removes only the chosen approval after Core acknowledges revocation', async () => {
    let resolveRemoval: (() => void) | undefined;
    remove.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveRemoval = resolve;
        })
    );
    renderPanel();
    const row = (await screen.findByText('Yes, always allow running git')).closest('li')!;

    fireEvent.click(within(row).getByRole('button', { name: 'settings.rememberedApprovals.remove' }));

    expect(remove).toHaveBeenCalledWith({ id: 'approval-git' });
    expect(within(row).getByRole('button')).toBeDisabled();
    expect(screen.getByText('Yes, always allow running git')).toBeInTheDocument();
    list.mockResolvedValue({ items: [] });
    resolveRemoval?.();
    expect(await screen.findByText('settings.rememberedApprovals.empty')).toBeInTheDocument();
    expect(screen.queryByText('Yes, always allow running git')).not.toBeInTheDocument();
  });

  it('keeps an approval visible and actionable when Core rejects revocation', async () => {
    remove.mockRejectedValueOnce(new Error('offline'));
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'settings.rememberedApprovals.remove' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('settings.rememberedApprovals.removeFailed');
    expect(screen.getByText('Yes, always allow running git')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'settings.rememberedApprovals.remove' })).toBeEnabled();
  });

  it('retries an unavailable approval list without presenting it as empty', async () => {
    list.mockRejectedValueOnce(new Error('offline'));
    renderPanel();

    expect(await screen.findByRole('alert')).toHaveTextContent('settings.rememberedApprovals.loadFailed');
    expect(screen.queryByText('settings.rememberedApprovals.empty')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'common.retry' }));
    expect(await screen.findByText('Yes, always allow running git')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
  });
});
