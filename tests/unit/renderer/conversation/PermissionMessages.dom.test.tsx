/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import React from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IConfirmation, IMessageAcpPermission, IMessagePermission, TMessage } from '@/common/chat/chatLib';
import MessageAcpPermission from '@/renderer/pages/conversation/Messages/acp/MessageAcpPermission';
import MessagePermission from '@/renderer/pages/conversation/Messages/components/MessagePermission';
import { usePendingConfirmationsRecovery } from '@/renderer/pages/conversation/Messages/usePendingConfirmationsRecovery';
import nativeFixtures from '../../../fixtures/native-permission-presentation.json';
import zhMessages from '@/renderer/services/i18n/locales/zh-CN/messages.json';

const { genericInvoke, acpInvoke, recoveryList, recoveryRemove, recoveredState, updateRecoveredList } = vi.hoisted(
  () => ({
    genericInvoke: vi.fn(),
    acpInvoke: vi.fn(),
    recoveryList: vi.fn(),
    recoveryRemove: vi.fn((_listener: (event: { conversation_id: string; id: string }) => void) => vi.fn()),
    recoveredState: { messages: [] as TMessage[] },
    updateRecoveredList: vi.fn(),
  })
);

vi.mock('@/common', () => ({
  ipcBridge: {
    conversation: {
      confirmation: {
        confirm: {
          invoke: genericInvoke,
        },
        list: { invoke: recoveryList },
        remove: { on: recoveryRemove },
      },
    },
  },
}));

vi.mock('@/renderer/pages/conversation/Messages/hooks', () => ({
  useUpdateMessageList: () => updateRecoveredList,
}));

vi.mock('@/common/adapter/ipcBridge', () => ({
  conversation: {
    confirmMessage: {
      invoke: acpInvoke,
    },
  },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (
      key: string,
      options?: {
        defaultValue?: string;
        command?: string;
        target?: string;
        agentName?: string;
        serverName?: string;
        toolName?: string;
      }
    ) =>
      key.startsWith('messages.permissionTitle.')
        ? zhMessages.permissionTitle[key.split('.').at(-1) as keyof typeof zhMessages.permissionTitle]?.replace(
            '{{target}}',
            options?.target ?? ''
          )
        : key === 'messages.permissionRequiresNamedCliInteraction'
          ? `此操作需要在 ${options?.agentName} 中确认，这里只能拒绝。`
          : key === 'messages.confirmation.yesAlwaysAllowCommand'
            ? `Yes, always allow running ${options?.command}`
            : key === 'messages.confirmation.yesAlwaysAllowTool'
              ? `Always allow ${options?.serverName} / ${options?.toolName}`
              : (options?.defaultValue ?? key),
  }),
}));

const makeGenericMessage = (id = 'generic-message-1'): IMessagePermission => ({
  id,
  msg_id: `db-${id}`,
  conversation_id: 'conversation-1',
  type: 'permission',
  position: 'left',
  content: {
    id: `confirmation-${id}`,
    title: 'Run command',
    description: 'Permission required',
    action: 'exec',
    call_id: `call-${id}`,
    command_type: 'npm install',
    options: [
      { label: 'Always allow', value: 'proceed_always' },
      { label: 'Allow once', value: 'proceed_once' },
      { label: 'Cancel', value: 'cancel' },
    ],
  },
});

const makeAcpMessage = (): IMessageAcpPermission => ({
  id: 'acp-message-1',
  conversation_id: 'conversation-1',
  type: 'acp_permission',
  position: 'left',
  content: {
    session_id: 'session-1',
    tool_call: {
      tool_call_id: 'tool-call-1',
      title: 'Edit package.json',
      kind: 'edit',
      raw_input: {
        command: 'apply patch',
        description: 'Update one dependency',
      },
    },
    options: [
      {
        option_id: 'allow-always-id',
        name: 'Always allow',
        kind: 'allow_always',
      },
      { option_id: 'allow-once-id', name: 'Allow once', kind: 'allow_once' },
      { option_id: 'reject-once-id', name: 'Reject', kind: 'reject_once' },
    ],
  },
});

describe('permission message adapters', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    genericInvoke.mockResolvedValue(undefined);
    acpInvoke.mockResolvedValue(undefined);
    recoveryList.mockResolvedValue([]);
    recoveredState.messages = [];
    updateRecoveredList.mockImplementation((update: (messages: TMessage[]) => TMessage[]) => {
      recoveredState.messages = update(recoveredState.messages);
    });
  });

  it('renders Core presentation with localized actual target and the complete command', () => {
    const message = makeGenericMessage();
    const command = `git log --format=${'long-argument-'.repeat(100)} -- README.md`;
    Object.assign(message.content, {
      title: 'ExecCommand',
      description: 'Model prose is not the actual request',
      action: 'ExecCommand',
      command_type: 'exec',
      presentation: {
        title_key: 'messages.permissionTitle.run',
        title_params: { target: 'git status' },
        operation: 'execute',
        detail: command,
        detail_label_key: 'messages.command',
      },
    });
    render(<MessagePermission message={message} />);
    expect(screen.getByText('运行 git status')).toBeInTheDocument();
    expect(screen.getByText(command)).toBeInTheDocument();
    expect(screen.getByText('messages.permissionOperation.execute')).toBeInTheDocument();
    expect(screen.queryByText('exec')).not.toBeInTheDocument();
    expect(screen.queryByText('Model prose is not the actual request')).not.toBeInTheDocument();
  });

  it('localizes a known CLI notice using the Core-provided agent name', () => {
    const message = makeAcpMessage();
    message.content.options = [
      {
        option_id: 'reject',
        name: 'Decline',
        kind: 'reject_once',
        params: {
          persistenceUnavailable: 'messages.permissionRequiresNamedCliInteraction',
          agentName: 'Claude Code',
        },
      },
    ];
    render(<MessageAcpPermission message={message} />);
    expect(screen.getByText('此操作需要在 Claude Code 中确认，这里只能拒绝。')).toBeInTheDocument();
    expect(screen.getAllByRole('button')).toHaveLength(1);
  });

  it.each(Object.entries(nativeFixtures))(
    'renders actual Core emitter metadata and preserves the selected request: %s',
    async (_name, confirmation) => {
      const message = makeGenericMessage();
      message.content = confirmation;
      const { container } = render(<MessagePermission message={message} />);
      const presentation = confirmation.presentation;
      const titleKey = presentation.title_key.split('.').at(-1) as keyof typeof zhMessages.permissionTitle;
      const expectedTitle = zhMessages.permissionTitle[titleKey].replace(
        '{{target}}',
        presentation.title_params.target
      );
      expect(screen.getByText(expectedTitle)).toBeInTheDocument();
      expect(container.querySelector('code')?.textContent).toBe(presentation.detail);
      expect(container.querySelector('code')).toHaveAttribute('tabindex', '0');
      expect(screen.queryByText(confirmation.command_type)).not.toBeInTheDocument();
      fireEvent.click(screen.getByTestId('message-permission-option-proceed_once'));
      expect(await screen.findByTestId('message-permission-status')).toBeInTheDocument();
      expect(genericInvoke).toHaveBeenCalledWith(
        expect.objectContaining({
          call_id: confirmation.call_id,
          data: { value: 'proceed_once', confirmation_id: confirmation.id },
          always_allow: false,
        })
      );
    }
  );

  it('does not resurrect a resolved permission when the pending-list request finishes late', async () => {
    let resolveList: ((confirmations: IConfirmation[]) => void) | undefined;
    recoveryList.mockImplementationOnce(
      () =>
        new Promise<IConfirmation[]>((resolve) => {
          resolveList = resolve;
        })
    );
    const Recovery = () => {
      usePendingConfirmationsRecovery('conversation-1');
      return null;
    };
    render(<Recovery />);
    const confirmation = makeGenericMessage().content;

    act(() =>
      recoveryRemove.mock.calls[0][0]({
        conversation_id: 'conversation-1',
        id: confirmation.id,
      })
    );
    await act(async () => {
      resolveList?.([confirmation]);
    });

    expect(recoveredState.messages).toEqual([]);
  });

  it('keeps the generic payload exact and defaults confirmation to proceed_once', async () => {
    const message = makeGenericMessage();
    render(<MessagePermission message={message} />);

    expect(screen.getByText('messages.permissionOperation.execute')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('message-permission-option-proceed_once'));

    expect(genericInvoke).toHaveBeenCalledTimes(1);
    expect(genericInvoke).toHaveBeenCalledWith({
      conversation_id: 'conversation-1',
      call_id: 'call-generic-message-1',
      msg_id: 'db-generic-message-1',
      data: {
        value: 'proceed_once',
        confirmation_id: 'confirmation-generic-message-1',
      },
      always_allow: false,
    });
    expect(await screen.findByTestId('message-permission-status')).toBeInTheDocument();
  });

  it.each([
    ['proceed_always', true],
    // Persistent aliases now carry the same memory flag as proceed_always.
    ['proceed_always_server', true],
    ['proceed_always_tool', true],
  ])('preserves always_allow semantics for %s', async (value, alwaysAllow) => {
    const message = makeGenericMessage();
    message.content.options = [{ label: value, value }];
    const { unmount } = render(<MessagePermission message={message} />);

    fireEvent.click(screen.getByTestId(`message-permission-option-${value}`));

    expect(genericInvoke).toHaveBeenLastCalledWith({
      conversation_id: 'conversation-1',
      call_id: 'call-generic-message-1',
      msg_id: 'db-generic-message-1',
      data: { value, confirmation_id: 'confirmation-generic-message-1' },
      always_allow: alwaysAllow,
    });
    expect(await screen.findByTestId('message-permission-status')).toBeInTheDocument();
    unmount();
  });

  it.each(['proceed_always_tool', 'proceed_always_server', 'allow_always'])(
    'marks the recognized always decision %s for permission memory',
    async (value) => {
      const message = makeGenericMessage();
      message.content.options = [{ label: 'Always allow this scope', value }];
      render(<MessagePermission message={message} />);

      fireEvent.click(screen.getByTestId(`message-permission-option-${value}`));

      expect(await screen.findByTestId('message-permission-status')).toBeInTheDocument();
      expect(genericInvoke).toHaveBeenCalledWith(
        expect.objectContaining({
          data: { value, confirmation_id: 'confirmation-generic-message-1' },
          always_allow: true,
        })
      );
    }
  );

  it('preserves a scoped label when rebuilding a pending permission card', () => {
    const message = makeGenericMessage();
    message.content.options = [
      { label: 'Yes, always allow running git', value: 'allow_always' },
      { label: 'Allow once', value: 'allow_once' },
    ];
    render(<MessagePermission message={message} />);

    expect(screen.getByRole('button', { name: 'Yes, always allow running git' })).toBeInTheDocument();
  });

  it('binds the selected option to the current native confirmation generation', async () => {
    const message = makeGenericMessage();
    message.content.id = 'native-generation-2';
    render(<MessagePermission message={message} />);

    fireEvent.click(screen.getByTestId('message-permission-option-proceed_once'));

    expect(await screen.findByTestId('message-permission-status')).toBeInTheDocument();
    expect(genericInvoke).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { value: 'proceed_once', confirmation_id: 'native-generation-2' },
      })
    );
  });

  it('resets an answered card when the provider reuses a call ID for a new confirmation', async () => {
    const message = makeGenericMessage();
    const view = render(<MessagePermission message={message} />);
    fireEvent.click(screen.getByTestId('message-permission-option-proceed_once'));
    expect(await screen.findByTestId('message-permission-status')).toBeInTheDocument();

    view.rerender(
      <MessagePermission
        message={{
          ...message,
          content: { ...message.content, id: 'generation-2' },
        }}
      />
    );

    fireEvent.click(screen.getByTestId('message-permission-option-proceed_once'));
    expect(await screen.findByTestId('message-permission-status')).toBeInTheDocument();
    expect(genericInvoke).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: { value: 'proceed_once', confirmation_id: 'generation-2' },
      })
    );
  });

  it('keeps the ACP payload exact and defaults confirmation to allow_once', async () => {
    render(<MessageAcpPermission message={makeAcpMessage()} />);

    expect(screen.getByText('messages.permissionOperation.edit')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('message-acp-permission-option-allow-once-id'));

    expect(acpInvoke).toHaveBeenCalledTimes(1);
    expect(acpInvoke).toHaveBeenCalledWith({
      confirm_key: 'allow-once-id',
      msg_id: 'acp-message-1',
      conversation_id: 'conversation-1',
      call_id: 'tool-call-1',
    });
    expect(await screen.findByTestId('message-acp-permission-status')).toBeInTheDocument();
  });

  it('uses canonical Core ACP labels and remembers arbitrary always option IDs by kind', async () => {
    const message = makeAcpMessage();
    message.content.options = [
      {
        option_id: 'vendor-persist-id',
        name: 'Provider generic label',
        label: 'Yes, always allow reading files',
        kind: 'allow_always',
        approval_scope: { kind: 'category', category: 'read' },
      },
    ];
    render(<MessageAcpPermission message={message} />);

    fireEvent.click(screen.getByRole('button', { name: 'Yes, always allow reading files' }));
    expect(await screen.findByTestId('message-acp-permission-status')).toBeInTheDocument();
    expect(acpInvoke).toHaveBeenCalledWith({
      confirm_key: 'vendor-persist-id',
      msg_id: 'acp-message-1',
      conversation_id: 'conversation-1',
      call_id: 'tool-call-1',
      always_allow: true,
    });
  });

  it('shows one inline notice when permission persistence is unavailable', () => {
    const message = makeAcpMessage();
    message.content.options = [
      {
        option_id: 'once',
        name: 'Allow once',
        kind: 'allow_once',
        params: {
          persistenceUnavailable: 'messages.permissionPersistenceUnavailable',
        },
      },
      {
        option_id: 'deny',
        name: 'Reject',
        kind: 'reject_once',
        params: {
          persistenceUnavailable: 'messages.permissionPersistenceUnavailable',
        },
      },
    ];
    render(<MessageAcpPermission message={message} />);

    expect(screen.getAllByText('messages.permissionPersistenceUnavailable')).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Allow once' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reject' })).toBeInTheDocument();
  });

  it.each(['native', 'acp'] as const)('renders %s notices after live stream snake-case normalization', (backend) => {
    const params = {
      persistence_unavailable: 'messages.permissionRequiresNamedCliInteraction',
      agent_name: 'Claude Code',
    };
    if (backend === 'native') {
      const message = makeGenericMessage();
      message.content.options = [{ label: 'Reject', value: 'cancel', kind: 'reject_once', params }];
      render(<MessagePermission message={message} />);
    } else {
      const message = makeAcpMessage();
      message.content.options = [{ option_id: 'reject', name: 'Reject', kind: 'reject_once', params }];
      render(<MessageAcpPermission message={message} />);
    }
    expect(screen.getByText('此操作需要在 Claude Code 中确认，这里只能拒绝。')).toBeInTheDocument();
    expect(screen.getAllByRole('button')).toHaveLength(1);
  });

  it.each(['native', 'acp'] as const)('renders %s MCP scope labels from normalized live parameters', (backend) => {
    const params = { server_name: 'docs', tool_name: 'lookup' };
    if (backend === 'native') {
      const message = makeGenericMessage();
      message.content.options = [
        {
          label: 'messages.confirmation.yesAlwaysAllowTool',
          value: 'proceed_always_tool',
          kind: 'allow_always',
          params,
        },
      ];
      render(<MessagePermission message={message} />);
    } else {
      const message = makeAcpMessage();
      message.content.options = [
        {
          option_id: 'tool',
          name: 'messages.confirmation.yesAlwaysAllowTool',
          kind: 'allow_always',
          params,
        },
      ];
      render(<MessageAcpPermission message={message} />);
    }
    expect(screen.getByRole('button', { name: 'Always allow docs / lookup' })).toBeInTheDocument();
  });

  it('translates a Core ACP scope key carried in name with its interpolation params', () => {
    const message = makeAcpMessage();
    message.content.options = [
      {
        option_id: 'core-always-id',
        name: 'messages.confirmation.yesAlwaysAllowCommand',
        kind: 'allow_always',
        params: { command: 'git' },
        approval_scope: { kind: 'command', command: 'git' },
      },
    ];
    render(<MessageAcpPermission message={message} />);

    expect(screen.getByRole('button', { name: 'Yes, always allow running git' })).toBeInTheDocument();
  });

  it('shows trusted interaction disclosure with a decline-only choice for unsupported consent', () => {
    const message = makeAcpMessage();
    message.content.tool_call = {
      tool_call_id: 'consent-call',
      title: 'Confirm external integration',
      description: 'Trusted disclosure: this operation sends account data to the integration.',
      raw_input: { description: 'Model-provided generic description' },
    } as IMessageAcpPermission['content']['tool_call'];
    message.content.options = [
      {
        option_id: 'reject',
        name: 'Decline',
        kind: 'reject_once',
        params: {
          persistenceUnavailable: 'messages.permissionRequiresCliInteraction',
          manualInteraction: 'true',
        },
      },
    ];
    render(<MessageAcpPermission message={message} />);

    expect(
      screen.getByText('Trusted disclosure: this operation sends account data to the integration.')
    ).toBeInTheDocument();
    expect(screen.queryByText('Model-provided generic description')).not.toBeInTheDocument();
    expect(screen.getByText('messages.permissionRequiresCliInteraction')).toBeInTheDocument();
    expect(screen.getAllByRole('button')).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Decline' })).toBeInTheDocument();
  });

  it('keeps ACP fallbacks actionable when optional display fields are empty', async () => {
    const message = makeAcpMessage();
    message.content.tool_call = {
      tool_call_id: '',
      kind: 'fetch',
      raw_input: { description: 'Fetch package metadata' },
    };
    message.content.options = [{ option_id: '', name: '', kind: 'reject_always' }];
    render(<MessageAcpPermission message={message} />);

    expect(screen.getByText('Fetch package metadata')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('message-acp-permission-option-option_0'));

    expect(acpInvoke).toHaveBeenCalledWith({
      confirm_key: 'option_0',
      msg_id: 'acp-message-1',
      conversation_id: 'conversation-1',
      call_id: 'acp-message-1',
    });
    expect(await screen.findByTestId('message-acp-permission-status')).toBeInTheDocument();
  });

  it('shows the title once and no detail block when no raw command is available', () => {
    // Fallback A (2026-08-04 spec): the old behavior echoed the title into the
    // detail block ("命令: AskUserQuestion" class of cards). With no raw_input
    // there is nothing to show — the title must appear exactly once.
    const message = makeAcpMessage();
    message.content.tool_call.raw_input = undefined;
    render(<MessageAcpPermission message={message} />);

    expect(screen.getAllByText('Edit package.json')).toHaveLength(1);
  });

  it('renders raw_input as readable JSON when it carries no command', () => {
    // Fallback A: an agent that smuggles a structured payload through the
    // permission channel (kimi/qwen style) gets its payload rendered readable
    // instead of the title being echoed — no per-agent sniffing.
    const message = makeAcpMessage();
    message.content.tool_call.raw_input = {
      questions: [{ question: 'Which style?', options: [{ label: 'Tabs' }] }],
    } as never;
    render(<MessageAcpPermission message={message} />);

    expect(screen.getAllByText('Edit package.json')).toHaveLength(1);
    expect(screen.getByText(/Which style\?/)).toBeInTheDocument();
  });

  it('uses the localized ACP fallback title when title and description are absent', () => {
    const message = makeAcpMessage();
    message.content.tool_call.title = undefined;
    message.content.tool_call.raw_input = undefined;
    render(<MessageAcpPermission message={message} />);

    expect(screen.getByText('messages.permissionRequest')).toBeInTheDocument();
  });

  it('keeps pending cards isolated and installs no document key listener', async () => {
    const addEventListener = vi.spyOn(document, 'addEventListener');
    render(
      <>
        <MessagePermission message={makeGenericMessage('generic-message-1')} />
        <MessagePermission message={makeGenericMessage('generic-message-2')} />
      </>
    );

    const cards = screen.getAllByTestId('message-permission-card');
    fireEvent.click(within(cards[1]).getByTestId('message-permission-option-proceed_once'));

    expect(genericInvoke).toHaveBeenCalledTimes(1);
    expect(genericInvoke).toHaveBeenCalledWith(
      expect.objectContaining({
        call_id: 'call-generic-message-2',
        msg_id: 'db-generic-message-2',
      })
    );
    expect(await within(cards[1]).findByTestId('message-permission-status')).toBeInTheDocument();
    expect(within(cards[0]).getByTestId('message-permission-option-proceed_once')).toBeEnabled();
    expect(addEventListener.mock.calls.some(([type]) => type === 'keydown')).toBe(false);
    addEventListener.mockRestore();
  });

  it('surfaces adapter bridge failures for retry instead of swallowing them', async () => {
    genericInvoke.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(undefined);
    render(<MessagePermission message={makeGenericMessage()} />);

    fireEvent.click(screen.getByTestId('message-permission-option-proceed_once'));
    expect(await screen.findByTestId('message-permission-error')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('message-permission-option-proceed_once'));

    expect(await screen.findByTestId('message-permission-status')).toBeInTheDocument();
    expect(genericInvoke).toHaveBeenCalledTimes(2);
  });

  it('preserves generic fallback IDs, labels, title, and empty msg_id', async () => {
    const message = makeGenericMessage();
    message.msg_id = undefined;
    message.content.title = undefined;
    message.content.description = '';
    message.content.action = undefined;
    message.content.command_type = undefined;
    message.content.options = [{ label: 'Custom option', value: '' }];
    render(<MessagePermission message={message} />);

    expect(screen.getByText('messages.permissionRequest')).toBeInTheDocument();
    expect(screen.getByText('messages.permissionOperation.tool')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('message-permission-option-option_0'));

    expect(genericInvoke).toHaveBeenCalledWith({
      conversation_id: 'conversation-1',
      call_id: 'call-generic-message-1',
      msg_id: '',
      data: { value: '', confirmation_id: 'confirmation-generic-message-1' },
      always_allow: false,
    });
    expect(await screen.findByTestId('message-permission-status')).toBeInTheDocument();
  });

  it.each([
    ['null', null],
    ['undefined', undefined],
  ])('preserves a present legacy option value as the %s token', async (token, value) => {
    const message = makeGenericMessage();
    message.content.options = [
      { label: `${token} token`, value },
    ] as unknown as IMessagePermission['content']['options'];
    render(<MessagePermission message={message} />);

    fireEvent.click(screen.getByTestId(`message-permission-option-${token}`));

    expect(genericInvoke).toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          value: token,
          confirmation_id: 'confirmation-generic-message-1',
        },
        always_allow: false,
      })
    );
    expect(await screen.findByTestId('message-permission-status')).toBeInTheDocument();
  });

  it('uses the generic description as its title when no explicit title is present', () => {
    const message = makeGenericMessage();
    message.content.title = undefined;
    message.content.description = 'Review this request';
    render(<MessagePermission message={message} />);

    expect(screen.getByText('Review this request')).toBeInTheDocument();
    expect(screen.queryByText('Permission required')).not.toBeInTheDocument();
  });

  it('renders a safe generic fallback for malformed confirmation content', () => {
    const message = makeGenericMessage();
    message.content = undefined as unknown as IMessagePermission['content'];
    const { rerender } = render(<MessagePermission message={message} />);

    expect(screen.getByText('messages.permissionRequest')).toBeInTheDocument();
    expect(screen.getByText('messages.noOptionsAvailable')).toBeInTheDocument();
    expect(screen.queryByTestId('message-permission-options')).not.toBeInTheDocument();

    const malformedMessage = {
      ...message,
      content: {
        ...makeGenericMessage().content,
        options: [undefined],
      } as unknown as IMessagePermission['content'],
    };
    rerender(<MessagePermission message={malformedMessage} />);
    expect(screen.getByText('messages.option 1')).toBeInTheDocument();
    expect(screen.getByTestId('message-permission-option-option_0')).toBeInTheDocument();
  });

  it('treats a non-array generic options payload as empty', () => {
    const message = makeGenericMessage();
    message.content.options = null as unknown as IMessagePermission['content']['options'];
    render(<MessagePermission message={message} />);

    expect(screen.getByText('messages.noOptionsAvailable')).toBeInTheDocument();
    expect(screen.queryByTestId('message-permission-options')).not.toBeInTheDocument();
  });

  it('does not render an ACP action when the tool call is missing', () => {
    const message = makeAcpMessage() as IMessageAcpPermission & {
      content: IMessageAcpPermission['content'] & {
        tool_call?: IMessageAcpPermission['content']['tool_call'];
      };
    };
    message.content.tool_call = undefined;
    const { container } = render(<MessageAcpPermission message={message as IMessageAcpPermission} />);

    expect(container).toBeEmptyDOMElement();
    expect(acpInvoke).not.toHaveBeenCalled();
  });

  it('does not render malformed ACP content and treats non-array options as empty', () => {
    const message = makeAcpMessage();
    message.content = undefined as unknown as IMessageAcpPermission['content'];
    const { container, rerender } = render(<MessageAcpPermission message={message} />);
    expect(container).toBeEmptyDOMElement();

    const nextMessage = makeAcpMessage();
    nextMessage.content.options = null as unknown as IMessageAcpPermission['content']['options'];
    rerender(<MessageAcpPermission message={nextMessage} />);
    expect(screen.getByText('messages.noOptionsAvailable')).toBeInTheDocument();
    expect(screen.queryByTestId('message-acp-permission-options')).not.toBeInTheDocument();
  });

  it('renders a localized ACP fallback for an option without display metadata', () => {
    const message = makeAcpMessage();
    message.content.options = [undefined] as unknown as IMessageAcpPermission['content']['options'];
    render(<MessageAcpPermission message={message} />);

    expect(screen.getByText('messages.option 1')).toBeInTheDocument();
    expect(screen.getByTestId('message-acp-permission-option-option_0')).toBeInTheDocument();
  });
});
