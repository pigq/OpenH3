/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 *
 * Verifies MessageToolGroup renders the FeedbackButton only when a tool call
 * has status='Error' and wires it to module=conversation-session.
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const { confirmInvoke } = vi.hoisted(() => ({ confirmInvoke: vi.fn(async () => undefined) }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'en' } }),
}));

const openFeedbackMock = vi.fn(() => Promise.resolve());
vi.mock('@/renderer/hooks/context/FeedbackContext', () => ({
  useFeedback: () => ({ openFeedback: openFeedbackMock }),
}));

// Stub heavy dependencies that MessageToolGroup pulls in so this test can
// render in pure jsdom without the whole app tree.
vi.mock('@renderer/components/chat/CollapsibleContent', () => ({
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock('@renderer/components/Markdown', () => ({
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock('@renderer/components/media/LocalImageView', () => ({
  default: () => null,
}));
vi.mock('@/renderer/components/base/FileChangesPanel', () => ({
  default: () => null,
}));
vi.mock('@/renderer/hooks/file/useDiffPreviewHandlers', () => ({
  useDiffPreviewHandlers: () => ({ openDiff: () => {}, openFile: () => {} }),
}));
vi.mock('@/common', () => ({
  ipcBridge: {
    acpConversation: { respondToConfirmation: { invoke: vi.fn() } },
    conversation: { respondToConfirmation: { invoke: vi.fn() }, confirmMessage: { invoke: confirmInvoke } },
  },
}));

import MessageToolGroup from '@/renderer/pages/conversation/Messages/components/MessageToolGroup';
import type { IMessageToolGroup } from '@/common/chat/chatLib';

const buildToolGroup = (status: IMessageToolGroup['content'][number]['status']): IMessageToolGroup =>
  ({
    id: 'tg-1',
    type: 'tool_group',
    content: [
      {
        call_id: 'c1',
        description: 'ran something',
        name: 'Read',
        render_output_as_markdown: false,
        status,
        result_display: 'ENOENT: no such file',
      },
    ],
  }) as IMessageToolGroup;

describe('MessageToolGroup — FeedbackButton wiring', () => {
  beforeEach(() => {
    openFeedbackMock.mockClear();
    confirmInvoke.mockClear();
  });

  afterEach(() => {
    cleanup();
  });

  it('does not render FeedbackButton on successful tool calls', () => {
    render(<MessageToolGroup message={buildToolGroup('Success')} />);
    expect(screen.queryByText('settings.oneClickFeedback')).not.toBeInTheDocument();
  });

  it('does not render FeedbackButton on canceled tool calls', () => {
    render(<MessageToolGroup message={buildToolGroup('Canceled')} />);
    expect(screen.queryByText('settings.oneClickFeedback')).not.toBeInTheDocument();
  });

  it('renders FeedbackButton when status=Error', () => {
    render(<MessageToolGroup message={buildToolGroup('Error')} />);
    expect(screen.getByText('settings.oneClickFeedback')).toBeInTheDocument();
  });

  it('click opens feedback with module=conversation-session', async () => {
    const user = userEvent.setup();
    render(<MessageToolGroup message={buildToolGroup('Error')} />);
    await user.click(screen.getByText('settings.oneClickFeedback'));

    expect(openFeedbackMock).toHaveBeenCalledTimes(1);
    expect(openFeedbackMock).toHaveBeenCalledWith({
      module: 'conversation-session',
      autoScreenshot: true,
    });
  });

  it('renders Core option labels and forwards an Always decision by kind', async () => {
    const user = userEvent.setup();
    const message = buildToolGroup('Confirming');
    message.conversation_id = 'conv-1';
    message.content[0].confirmationDetails = {
      type: 'info',
      title: 'Use tool',
      prompt: 'Use the requested tool?',
      options: [
        {
          value: 'provider-remember-id',
          label: 'Always allow the concrete scope',
          kind: 'allow_always',
          approval_scope: { kind: 'category', category: 'read' },
        },
      ],
    };
    render(<MessageToolGroup message={message} />);

    await user.click(screen.getByText('Always allow the concrete scope'));
    await user.click(screen.getByRole('button', { name: 'messages.confirm' }));

    expect(confirmInvoke).toHaveBeenCalledWith({
      confirm_key: 'provider-remember-id',
      msg_id: 'tg-1',
      call_id: 'c1',
      conversation_id: 'conv-1',
      always_allow: true,
    });
  });

  it('keeps unknown legacy info labels generic rather than claiming a read grant', () => {
    const message = buildToolGroup('Confirming');
    message.content[0].confirmationDetails = {
      type: 'info',
      title: 'Use skill',
      prompt: 'Use the requested skill?',
    };
    render(<MessageToolGroup message={message} />);

    expect(screen.getByText('messages.confirmation.yesAllowAlways')).toBeInTheDocument();
    expect(screen.queryByText('messages.confirmation.yesAlwaysAllowRead')).not.toBeInTheDocument();
  });
});
