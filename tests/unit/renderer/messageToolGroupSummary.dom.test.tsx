import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ipcBridge } from '@/common';
import type { TMessage } from '@/common/chat/chatLib';
import type { ToolMessage } from '@/common/chat/normalizeToolCall';
import MessageToolGroupSummary from '@/renderer/pages/conversation/Messages/components/MessageToolGroupSummary';

vi.mock('@/common', () => ({
  ipcBridge: {
    database: {
      getConversationMessage: {
        invoke: vi.fn(),
      },
    },
  },
}));

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

describe('MessageToolGroupSummary', () => {
  it('shows an activity line for an embedded group containing only status checks', () => {
    const messages = ['openh3_h3_job_status', 'aionui_h3_job_status'].map((name, index) => ({
      id: `status-${index}`,
      type: 'tool_call',
      content: { name, call_id: `status-${index}`, status: 'completed', output: '{}' },
    })) as ToolMessage[];
    const { container } = render(<MessageToolGroupSummary messages={messages} embedded />);
    expect(screen.getByText('conversation.h3Activity.title · 2')).toBeVisible();
    expect(container.querySelector('.tool-group-summary__arrow')).toBeNull();
    expect(container.querySelector('.tool-group-summary__body')).toBeNull();
  });
  it('collapses repeated H3 status calls and hides the legacy tool id', () => {
    render(
      <MessageToolGroupSummary
        messages={
          [
            {
              id: 'h3-status-1',
              conversation_id: 'conversation-1',
              type: 'tool_call',
              content: {
                call_id: 'h3-status-1',
                name: 'aionui_h3_job_status',
                args: { jobId: 'job-1' },
                status: 'completed',
                output: '{}',
              },
            },
            {
              id: 'h3-status-2',
              conversation_id: 'conversation-1',
              type: 'tool_call',
              content: {
                call_id: 'h3-status-2',
                name: 'aionui_h3_job_status',
                args: { jobId: 'job-1' },
                status: 'completed',
                output: '{}',
              },
            },
          ] as unknown as ToolMessage[]
        }
      />
    );

    expect(screen.queryByText('aionui_h3_job_status')).not.toBeInTheDocument();
    expect(screen.getByText(/2$/)).toBeInTheDocument();
  });

  it('loads full tool content when expanding a compact history item', async () => {
    const invoke = vi.mocked(ipcBridge.database.getConversationMessage.invoke);
    invoke.mockResolvedValue({
      id: 'message-1',
      conversation_id: 'conversation-1',
      type: 'acp_tool_call',
      content: {
        update: {
          session_update: 'tool_call',
          tool_call_id: 'tool-1',
          status: 'completed',
          title: 'rg',
          kind: 'search',
          raw_input: { pattern: 'needle', path: '.' },
          content: [{ type: 'content', content: { type: 'text', text: 'full output' } }],
        },
      },
    } as unknown as TMessage);

    render(
      <MessageToolGroupSummary
        messages={[
          {
            id: 'message-1',
            conversation_id: 'conversation-1',
            type: 'acp_tool_call',
            content: {
              _compact: {
                truncated: true,
                original_size: 90000,
                preview_chars: 4096,
              },
              update: {
                session_update: 'tool_call',
                tool_call_id: 'tool-1',
                status: 'completed',
                title: 'rg',
                kind: 'search',
                raw_input: { pattern: 'needle', path: '.' },
                content: [{ type: 'content', content: { type: 'text', text: 'preview' } }],
              },
            },
          } as unknown as ToolMessage,
        ]}
      />
    );

    fireEvent.click(screen.getByText('conversation.toolLabels.viewSteps · 1'));
    fireEvent.click(screen.getByText('rg'));

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith({
        conversation_id: 'conversation-1',
        message_id: 'message-1',
      });
    });
    expect(await screen.findByText('full output')).toBeInTheDocument();
  });
});
