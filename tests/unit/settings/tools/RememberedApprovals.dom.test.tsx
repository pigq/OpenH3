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
      ({
        'settings.rememberedApprovals.scope.command': `Run ${options?.command}`,
        'settings.rememberedApprovals.scope.read': 'Read files',
        'settings.rememberedApprovals.scope.edit': 'Edit files',
        'settings.rememberedApprovals.scope.fetch': 'Fetch web content',
        'settings.rememberedApprovals.scope.mcpTool': `MCP tool: ${options?.serverName} / ${options?.toolName}`,
        'settings.rememberedApprovals.scope.mcpServer': `MCP server: all tools on ${options?.serverName}`,
        'settings.rememberedApprovals.scope.tool': `Tool: ${options?.backend} / ${options?.toolName}`,
      })[key] ??
      options?.defaultValue ??
      key,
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
    expect(await screen.findByText('Run git')).toBeInTheDocument();
    authState.status = 'unauthenticated';
    authState.user = null;
    view.rerender(
      <SWRConfig value={{ provider: () => new Map() }}>
        <RememberedApprovals />
      </SWRConfig>
    );
    expect(screen.queryByText('Run git')).not.toBeInTheDocument();
  });

  it('refreshes on the current actor approval change event', async () => {
    renderPanel();
    expect(await screen.findByText('Run git')).toBeInTheDocument();
    const listener = changed.mock.calls[0][0];
    list.mockResolvedValue({ items: [] });
    act(() => listener({ user_id: 'other-user' }));
    expect(list).toHaveBeenCalledTimes(1);
    act(() => listener({ user_id: 'user-1' }));
    expect(await screen.findByText('settings.rememberedApprovals.empty')).toBeInTheDocument();
  });

  it('loads the authenticated user approvals and shows the canonical scope label', async () => {
    renderPanel();

    expect(await screen.findByText('Run git')).toBeInTheDocument();
    expect(list).toHaveBeenCalledWith();
    expect(screen.getByRole('button', { name: 'settings.rememberedApprovals.remove' })).toBeInTheDocument();
  });

  it.each([
    [{ kind: 'category', category: 'read' }, 'Read files'],
    [{ kind: 'category', category: 'edit' }, 'Edit files'],
    [{ kind: 'category', category: 'fetch' }, 'Fetch web content'],
    [
      { kind: 'mcp_tool', server_id: 'a'.repeat(64), server_name: 'docs', tool_name: 'search' },
      'MCP tool: docs / search',
    ],
    [{ kind: 'mcp_server', server_id: 'a'.repeat(64), server_name: 'docs' }, 'MCP server: all tools on docs'],
    [{ kind: 'tool', backend: 'claude', tool_name: 'Glob' }, 'Tool: claude / Glob'],
  ])('describes the actual saved scope without request-choice wording: %s', async (scope, expected) => {
    list.mockResolvedValue({
      items: [{ ...gitApproval, scope, label: 'Yes, always allow unrelated tool', params: { command: 'wrong' } }],
    });
    renderPanel();
    expect(await screen.findByText(expected)).toBeInTheDocument();
    expect(screen.queryByText('Yes, always allow unrelated tool')).not.toBeInTheDocument();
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
    const row = (await screen.findByText('Run git')).closest('li')!;

    fireEvent.click(within(row).getByRole('button', { name: 'settings.rememberedApprovals.remove' }));

    expect(remove).toHaveBeenCalledWith({ id: 'approval-git' });
    expect(within(row).getByRole('button')).toBeDisabled();
    expect(screen.getByText('Run git')).toBeInTheDocument();
    list.mockResolvedValue({ items: [] });
    resolveRemoval?.();
    expect(await screen.findByText('settings.rememberedApprovals.empty')).toBeInTheDocument();
    expect(screen.queryByText('Run git')).not.toBeInTheDocument();
  });

  it('keeps an approval visible and actionable when Core rejects revocation', async () => {
    remove.mockRejectedValueOnce(new Error('offline'));
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'settings.rememberedApprovals.remove' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('settings.rememberedApprovals.removeFailed');
    expect(screen.getByText('Run git')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'settings.rememberedApprovals.remove' })).toBeEnabled();
  });

  it('retries an unavailable approval list without presenting it as empty', async () => {
    list.mockRejectedValueOnce(new Error('offline'));
    renderPanel();

    expect(await screen.findByRole('alert')).toHaveTextContent('settings.rememberedApprovals.loadFailed');
    expect(screen.queryByText('settings.rememberedApprovals.empty')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'common.retry' }));
    expect(await screen.findByText('Run git')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
  });
});
