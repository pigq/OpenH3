/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { type PropsWithChildren } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IMessageAcpToolCall, IMessageText, IMessageToolGroup, TMessage } from '@/common/chat/chatLib';
import type { MessageFileChangesProps } from '@/renderer/pages/conversation/Messages/MessageFileChanges';
import {
  MessageListLoadingProvider,
  MessageListProvider,
  MessagePaginationProvider,
  useUpdateMessageList,
} from '@/renderer/pages/conversation/Messages/hooks';
import MessageList from '@/renderer/pages/conversation/Messages/MessageList';
import { useRenderedMedia } from '@/renderer/components/Markdown/RenderedMediaContext';
import { resetH3JobsForTest } from '@/renderer/pages/conversation/runtime/Creation/useH3Jobs';

const imageRead = vi.hoisted(() => vi.fn());
vi.mock('@/common', () => ({ ipcBridge: { fs: { getImageBase64: { invoke: imageRead } } } }));
vi.mock('@/renderer/components/files/FileActions', () => ({
  FileActions: ({ children }: PropsWithChildren) => <>{children}</>,
}));

const { parseDiffMock, useTeamPermissionMock, h3Get, h3Events, h3Close } = vi.hoisted(() => ({
  parseDiffMock: vi.fn(),
  useTeamPermissionMock: vi.fn(),
  h3Get: vi.fn(),
  h3Events: vi.fn(),
  h3Close: vi.fn(),
}));
vi.mock('@/common/chat/document/h3JobApi', () => ({
  h3JobApi: {
    get: h3Get,
    events: (id: string, update: unknown) => {
      h3Events(id, update);
      return { close: h3Close };
    },
    resourceUrl: (path: string) => `http://127.0.0.1:33002${path}`,
  },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_key: string, options?: { defaultValue?: string; count?: number }) =>
      options?.defaultValue ?? (_key.startsWith('conversation.noiseCollapse.') ? `${_key} · ${options?.count}` : _key),
  }),
}));

vi.mock('react-router-dom', () => ({
  useLocation: () => ({
    key: 'location-key',
    state: {},
  }),
}));

vi.mock('@arco-design/web-react', () => ({
  Card: ({ children }: PropsWithChildren) => <div>{children}</div>,
  Button: ({
    children,
    onClick,
    'aria-expanded': ariaExpanded,
  }: PropsWithChildren<{ onClick?: () => void; 'aria-expanded'?: boolean }>) => (
    <button onClick={onClick} aria-expanded={ariaExpanded}>
      {children}
    </button>
  ),
  Progress: () => <div />,
  Spin: () => <span />,
  Tooltip: ({ children }: PropsWithChildren) => <>{children}</>,
  Image: {
    PreviewGroup: ({ children }: PropsWithChildren) => <>{children}</>,
  },
}));

vi.mock('@/renderer/hooks/context/ConversationContext', () => ({
  useConversationContextSafe: () => ({
    conversation_id: 'conversation-1',
    type: 'aionrs',
    creationRequest: mockCreationRequest,
  }),
}));

vi.mock('@/renderer/pages/team/hooks/TeamPermissionContext', () => ({
  useTeamPermission: useTeamPermissionMock,
}));

let mockIsProcessing = false;
let mockCreationRequest: unknown;
vi.mock('@/renderer/pages/conversation/runtime/useConversationRuntimeView', () => ({
  useConversationRuntimeView: () => ({ isProcessing: mockIsProcessing }),
}));

const artifacts = vi.hoisted(() => []);
vi.mock('@/renderer/pages/conversation/Messages/artifacts', () => ({
  useConversationArtifacts: () => artifacts,
}));

vi.mock('@/renderer/pages/conversation/Messages/useAutoScroll', () => ({
  useAutoScroll: () => ({
    handleScrollerRef: () => {},
    handleContentRef: () => {},
    handleScroll: () => {},
    handleWheel: () => {},
    handlePointerDown: () => {},
    showScrollButton: false,
    scrollToBottom: () => {},
    scrollElementIntoView: () => {},
    hideScrollButton: () => {},
  }),
}));

const renderText = vi.hoisted(() => vi.fn());
vi.mock('@/renderer/pages/conversation/Messages/components/MessageText', () => ({
  default: ({
    message,
    showCopyRow,
    turnTexts,
    generatedImagePaths,
    results,
  }: {
    message: IMessageText;
    showCopyRow?: boolean;
    turnTexts?: string[];
    generatedImagePaths?: ReadonlyMap<string, string>;
    results?: React.ReactNode;
  }) => {
    renderText(message.id, turnTexts);
    const renderedMedia = useRenderedMedia();
    return (
      <div
        data-testid={`msgtext-${message.id}`}
        data-copy-row={String(showCopyRow ?? true)}
        data-image-path={generatedImagePaths?.get('img-1795578249176.png')}
        data-image-hidden={String(renderedMedia?.contains('/workspace/repeated.png') ?? false)}
      >
        {message.content.content}
        {results}
      </div>
    );
  },
}));

vi.mock('@/renderer/pages/conversation/Messages/components/MessageTips', () => ({
  default: () => <div>tips</div>,
}));

vi.mock('@/renderer/pages/conversation/Messages/components/MessageToolCall', () => ({
  default: () => <div>tool_call</div>,
}));

vi.mock('@/renderer/pages/conversation/Messages/components/MessageToolGroup', () => ({
  default: ({ message }: { message: IMessageToolGroup }) => (
    <div data-testid='tool-group' data-message-id={message.id}>
      tool_group
    </div>
  ),
}));

vi.mock('@/renderer/pages/conversation/Messages/components/MessageAgentStatus', () => ({
  default: () => <div>agent_status</div>,
}));

vi.mock('@/renderer/pages/conversation/Messages/components/MessagePermission', () => ({
  default: () => <div>permission</div>,
}));

vi.mock('@/renderer/pages/conversation/Messages/acp/MessageAcpPermission', () => ({
  default: () => <div>acp_permission</div>,
}));

vi.mock('@/renderer/pages/conversation/Messages/acp/MessageAcpToolCall', () => ({
  default: ({ message }: { message: IMessageAcpToolCall }) => (
    <div
      data-testid='acp-tool-call'
      data-message-id={message.id}
      data-diff-count={message.content.update.content?.filter((item) => item.type === 'diff').length ?? 0}
    >
      acp_tool_call
    </div>
  ),
}));

vi.mock('@/renderer/pages/conversation/Messages/components/MessagePlan', () => ({
  default: () => <div>plan</div>,
}));

vi.mock('@/renderer/pages/conversation/Messages/components/MessageThinking', () => ({
  default: () => <div>thinking</div>,
}));

vi.mock('@/renderer/pages/conversation/Messages/components/MessageCronTrigger', () => ({
  default: () => <div>cron_trigger</div>,
}));

vi.mock('@/renderer/pages/conversation/Messages/components/MessageSkillSuggest', () => ({
  default: () => <div>skill_suggest</div>,
}));

vi.mock('@/renderer/pages/conversation/Messages/components/MessageToolGroupSummary', () => ({
  default: ({
    messages,
    embedded,
  }: {
    messages: Array<IMessageToolGroup | IMessageAcpToolCall>;
    embedded?: boolean;
  }) => (
    <div data-testid='tool-summary' data-embedded={String(Boolean(embedded))}>
      {messages.map((message) => message.id).join(',')}
    </div>
  ),
}));

vi.mock('@/renderer/pages/conversation/Messages/MessageFileChanges', () => ({
  __esModule: true,
  default: ({ diffsChanges }: MessageFileChangesProps) => (
    <div data-testid='file-changes' data-file-count={diffsChanges?.length ?? 0}>
      file_changes
    </div>
  ),
  parseDiff: parseDiffMock,
}));

vi.mock('@/renderer/pages/conversation/Messages/components/SelectionReplyButton', () => ({
  default: () => null,
}));

vi.mock('@icon-park/react', () => ({
  Down: () => <span>down</span>,
  LoadingTwo: () => <span />,
  Download: () => <span>download</span>,
  Copy: () => <span>copy</span>,
  Refresh: () => <span>refresh</span>,
  Picture: () => <span>picture</span>,
  Right: () => <span>right</span>,
}));

function createTextMessage(): IMessageText {
  return {
    id: 'message-1',
    msg_id: 'msg-1',
    conversation_id: 'conversation-1',
    type: 'text',
    position: 'left',
    content: {
      content: 'streaming reply',
    },
    created_at: 1,
  };
}

type AcpToolCallOptions = {
  id?: string;
  status?: IMessageAcpToolCall['content']['update']['status'];
  content?: IMessageAcpToolCall['content']['update']['content'];
  truncated?: boolean;
};

function createAcpToolCall({
  id = 'acp-edit-1',
  status = 'completed',
  content,
  truncated = false,
}: AcpToolCallOptions = {}): IMessageAcpToolCall {
  return {
    id,
    msg_id: id,
    conversation_id: 'conversation-1',
    type: 'acp_tool_call',
    position: 'left',
    content: {
      session_id: 'session-1',
      ...(truncated
        ? {
            _compact: {
              truncated: true,
              original_size: 90000,
              preview_chars: 4096,
            },
          }
        : {}),
      update: {
        sessionUpdate: 'tool_call_update',
        tool_call_id: id,
        status,
        title: 'Edit file',
        kind: 'edit',
        content,
      },
    },
    created_at: 2,
  } as IMessageAcpToolCall;
}

function createToolGroup(content: IMessageToolGroup['content'], id = 'tool-group-1'): IMessageToolGroup {
  return {
    id,
    msg_id: id,
    conversation_id: 'conversation-1',
    type: 'tool_group',
    position: 'left',
    content,
    created_at: 2,
  };
}

function Wrapper({
  children,
  messages = [createTextMessage()],
  loading = false,
}: PropsWithChildren<{ messages?: TMessage[]; loading?: boolean }>): JSX.Element {
  return (
    <MessageListLoadingProvider value={loading}>
      <MessagePaginationProvider
        value={{ hasMoreBefore: false, hasMoreAfter: false, isLoadingBefore: false, isLoadingAnchor: false }}
      >
        <MessageListProvider value={messages}>{children}</MessageListProvider>
      </MessagePaginationProvider>
    </MessageListLoadingProvider>
  );
}

function ReplaceMessagesButton({ messages }: { messages: TMessage[] }): JSX.Element {
  const updateMessages = useUpdateMessageList();
  return <button onClick={() => updateMessages(messages)}>replace messages</button>;
}

describe('MessageList', () => {
  afterEach(() => resetH3JobsForTest());
  beforeEach(() => {
    renderText.mockClear();
    imageRead.mockResolvedValue('data:image/png;base64,fixture');
    h3Get.mockReset();
    h3Events.mockClear();
    h3Close.mockClear();
    mockIsProcessing = false;
    mockCreationRequest = undefined;
    parseDiffMock.mockReset();
    parseDiffMock.mockReturnValue({
      file_name: 'file.ts',
      fullPath: '/workspace/file.ts',
      insertions: 1,
      deletions: 1,
      diff: 'diff',
    });
    useTeamPermissionMock.mockReturnValue(null);
  });

  it('shows saved questions after a restart as static history and removes the hint after the next user turn', () => {
    const questions = [{ question: 'Which format?', options: [{ label: 'Portrait' }, { label: 'Square' }] }];
    const interrupted = {
      id: 'question-history',
      type: 'tool_call',
      conversation_id: 'conversation-1',
      position: 'left',
      created_at: 10,
      content: {
        call_id: 'ask_one',
        name: 'AskUser',
        status: 'canceled',
        args: { questions },
        _openh3_restart_recovery: { at_ms: 20 },
      },
    } as TMessage;
    const reply = { ...createTextMessage(), position: 'right' as const, created_at: 30 };
    render(
      <Wrapper messages={[interrupted]}>
        <MessageList />
        <ReplaceMessagesButton messages={[interrupted, reply]} />
      </Wrapper>
    );
    expect(screen.getByText('Which format?')).toBeInTheDocument();
    expect(screen.getByText('Portrait')).toBeInTheDocument();
    expect(screen.getByText('Square')).toBeInTheDocument();
    expect(screen.getByText('messages.askInterrupted')).toBeInTheDocument();
    expect(screen.queryByTestId('tool-summary')).toBeNull();
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.queryByText('messages.askSubmit')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'replace messages' }));
    expect(screen.queryByText('messages.askInterrupted')).toBeNull();
    expect(screen.getByText('Which format?')).toBeInTheDocument();
  });

  it('reuses completed turns during streaming and copies the latest text even when timestamps reorder rows', () => {
    const history = { ...createTextMessage(), id: 'history', created_at: 1 };
    const prompt = { ...createTextMessage(), id: 'prompt', position: 'right' as const, created_at: 2 };
    const first = { ...createTextMessage(), id: 'first', created_at: 3, content: { content: 'First' } };
    const tool = { ...createAcpToolCall(), created_at: 4 };
    const next = { ...prompt, id: 'next', created_at: 6 };
    const tail = { ...createTextMessage(), id: 'tail', created_at: 5, content: { content: 'Part' } };
    const write = createToolGroup([
      {
        call_id: 'write-1',
        description: 'Write file',
        name: 'WriteFile',
        render_output_as_markdown: false,
        result_display: { file_diff: 'diff --git a/file.ts b/file.ts\n-old\n+new', file_name: 'file.ts' },
        status: 'Success',
      },
    ]);
    const prefix = [history, write, prompt, first, tool, next];
    const complete = { ...tail, content: { content: 'Part two' } };
    render(
      <Wrapper messages={[...prefix, tail]}>
        <MessageList />
        <ReplaceMessagesButton messages={[...prefix, complete]} />
      </Wrapper>
    );
    renderText.mockClear();
    fireEvent.click(screen.getByText('replace messages'));
    expect(screen.getByTestId('msgtext-tail')).toHaveTextContent('Part two');
    expect(renderText.mock.calls).toEqual([['tail', ['First', 'Part two']]]);
    expect(parseDiffMock).toHaveBeenCalledTimes(1);
  });

  it('refreshes a changed earlier tool and visibility while the last reply keeps the same id', () => {
    const reply = { ...createTextMessage(), created_at: 3 };
    const running = createAcpToolCall({ status: 'in_progress' });
    const completed = createAcpToolCall({
      content: [{ type: 'diff', path: '/workspace/file.ts', old_text: 'old', new_text: 'new' }],
    });
    render(
      <Wrapper messages={[running, reply]}>
        <MessageList />
        <ReplaceMessagesButton messages={[completed, { ...reply, hidden: true }]} />
      </Wrapper>
    );
    expect(screen.getByTestId('tool-summary')).toBeInTheDocument();
    expect(screen.getByTestId('msgtext-message-1')).toBeInTheDocument();
    fireEvent.click(screen.getByText('replace messages'));
    expect(screen.getByTestId('acp-tool-call')).toBeInTheDocument();
    expect(screen.queryByTestId('msgtext-message-1')).toBeNull();
  });

  it('provides the image path reported by the generation tool only to replies in that turn', () => {
    const actualPath = 'D:\\QA\\profile\\workspace\\img-1795578249176.png';
    const generated: TMessage = {
      id: 'image-tool',
      conversation_id: 'conversation-1',
      type: 'tool_call',
      content: {
        call_id: 'image-call',
        name: 'openh3_image_generation',
        status: 'completed',
        args: {},
        output: 'Generated image saved to: ' + actualPath,
      },
    };
    const reply = { ...createTextMessage(), id: 'image-reply', position: 'left' as const };
    const nextPrompt = { ...createTextMessage(), id: 'next-prompt', position: 'right' as const };
    const nextReply = { ...reply, id: 'next-reply' };
    render(<MessageList />, {
      wrapper: ({ children }) => <Wrapper messages={[generated, reply, nextPrompt, nextReply]}>{children}</Wrapper>,
    });
    expect(screen.getByTestId('msgtext-image-reply')).toHaveAttribute('data-image-path', actualPath);
    expect(screen.getByTestId('msgtext-next-reply')).not.toHaveAttribute('data-image-path');
  });

  it.each(['No markdown image', '![result](conversations/hhaiapi/users/renamed.png)'])(
    'renders the saved image from persisted tool output regardless of the final reply: %s',
    async (text) => {
      const actualPath = 'D:\\QA\\workspace\\img-1796905465183.jpg';
      const messages: TMessage[] = [
        {
          id: 'image-tool',
          conversation_id: 'conversation-1',
          type: 'tool_call',
          created_at: 1,
          content: {
            call_id: 'image-call',
            name: 'openh3_image_generation',
            status: 'completed',
            args: {},
            output: JSON.stringify({ content: [{ type: 'text', text: `Generated image saved to: ${actualPath}` }] }),
          },
        },
        { ...createTextMessage(), id: 'image-reply', created_at: 2, content: { content: text } },
      ];
      const persisted = JSON.parse(JSON.stringify(messages)) as TMessage[];
      const view = render(<MessageList />, {
        wrapper: ({ children }) => <Wrapper messages={persisted}>{children}</Wrapper>,
      });
      await waitFor(() =>
        expect(view.container.querySelector('[data-testid="generated-image-result"] img')).toHaveAttribute(
          'src',
          'data:image/png;base64,fixture'
        )
      );
      expect(imageRead).toHaveBeenCalledWith({ path: actualPath, workspace: undefined });
      expect(view.container.querySelectorAll('[data-testid="generated-image-result"] img')).toHaveLength(1);
    }
  );

  it('shows the initial MCP generation job after the final reply and completes it without a follow-up question', async () => {
    const id = '8ca61811-cd38-4d15-b24b-44fb30175eaa';
    const queued = { id, status: 'queued', spec: { prompt: 'animate a photo' }, artifacts: [] };
    h3Get.mockResolvedValue(queued);
    const submitted: TMessage = {
      id: 'submitted',
      conversation_id: 'conversation-1',
      type: 'tool_call',
      content: {
        call_id: 'generate-1',
        name: 'aionui_h3_generate_video',
        status: 'completed',
        args: {},
        output: JSON.stringify({ content: [{ type: 'text', text: JSON.stringify(queued) }] }),
      },
    };
    const final: IMessageText = { ...createTextMessage(), id: 'final', content: { content: 'Video submitted' } };
    const view = render(<MessageList />, {
      wrapper: ({ children }) => <Wrapper messages={[submitted, final]}>{children}</Wrapper>,
    });
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('conversation.h3Activity.queued'));
    expect(screen.getByTestId('msgtext-final')).toContainElement(screen.getByTestId('h3-chat-result'));
    const update = h3Events.mock.calls[0][1];
    act(() => update({ ...queued, status: 'running' }));
    expect(screen.getByRole('status')).toHaveTextContent('conversation.h3Activity.running');
    act(() =>
      update({
        ...queued,
        status: 'succeeded',
        artifacts: [{ filename: 'photo.mp4', mimeType: 'video/mp4', resourcePath: `/api/h3/jobs/${id}/artifacts/0` }],
      })
    );
    expect(view.container.querySelector('video')?.src).toContain(`/api/h3/jobs/${id}/artifacts/0`);
    expect(h3Events).toHaveBeenCalledOnce();
  });

  it('never renders a plan as a stream row (it belongs to ConversationPlanBar)', () => {
    // A plan is a replaceable snapshot pinned above the send box, not a message.
    // Filtered rather than rendered as null: a null row still occupies a slot.
    render(
      <>
        <MessageList />
        <ReplaceMessagesButton
          messages={[
            {
              id: 'text-before',
              msg_id: 'turn-a',
              conversation_id: 'conversation-1',
              type: 'text',
              position: 'left',
              created_at: 1,
              content: { content: 'before the plan' },
            } as TMessage,
            {
              id: 'plan:turn-a',
              msg_id: 'turn-a',
              conversation_id: 'conversation-1',
              type: 'plan',
              position: 'left',
              created_at: 2,
              content: { entries: [{ content: 'PLAN_ENTRY_MARKER', status: 'pending' }] },
            } as TMessage,
            {
              id: 'text-after',
              msg_id: 'turn-b',
              conversation_id: 'conversation-1',
              type: 'text',
              position: 'left',
              created_at: 3,
              content: { content: 'after the plan' },
            } as TMessage,
          ]}
        />
      </>,
      { wrapper: ({ children }) => <Wrapper>{children}</Wrapper> }
    );

    fireEvent.click(screen.getByText('replace messages'));

    // Assert on the ROW, not on rendered entry text: this file stubs the message
    // components, so entry text would be absent either way and the test would
    // pass against the unfixed code.
    const content = screen.getByTestId('message-list-content');
    expect(content.querySelectorAll('[data-message-type="plan"]')).toHaveLength(0);
    expect(content.querySelectorAll('[data-message-type="text"]')).toHaveLength(2);
    expect(screen.getByText('before the plan')).toBeInTheDocument();
    expect(screen.getByText('after the plan')).toBeInTheDocument();
  });

  it('renders message rows with external margin spacing in the plain scroll list', () => {
    render(<MessageList />, {
      wrapper: ({ children }) => <Wrapper>{children}</Wrapper>,
    });

    expect(screen.getByTestId('message-list-scroller')).toBeInTheDocument();
    expect(screen.getByTestId('message-list-content')).toBeInTheDocument();

    const messageRow = screen.getByTestId('message-text-left');
    expect(messageRow.className).toContain('m-t-10px');
    expect(messageRow.className).not.toContain('pt-10px');
  });

  it('uses container-responsive fluid width for standalone message rows', () => {
    render(<MessageList />, {
      wrapper: ({ children }) => <Wrapper>{children}</Wrapper>,
    });

    const messageRow = screen.getByTestId('message-text-left');
    expect(messageRow.className).toContain('chat-surface-fluid');
    expect(messageRow.className).not.toContain('w-[calc(100%-24px)]');
    expect(messageRow.className).not.toContain('md:w-[calc(100%-clamp(80px,10vw,240px))]');
    expect(messageRow.className).not.toContain('max-w-780px');
  });

  it('uses the same container-responsive width in team mode', () => {
    // Team and standalone rows share one class. Width is decided by the column the
    // rows are given, not by the mode: `.chat-surface-fluid` is full-width until
    // its container passes the gutter threshold. A team parallel column (~400px)
    // therefore still renders full width, while team single view — which fills the
    // chat area — gets the same gutters as a standalone conversation, leaving room
    // for the anchor rail instead of crowding the text.
    useTeamPermissionMock.mockReturnValue({
      isTeamMode: true,
      isLeaderAgent: true,
      leaderConversationId: 'conversation-1',
      allConversationIds: ['conversation-1'],
      propagateMode: vi.fn(),
      warmupSession: vi.fn().mockResolvedValue(undefined),
    });

    render(<MessageList />, {
      wrapper: ({ children }) => <Wrapper>{children}</Wrapper>,
    });

    const messageRow = screen.getByTestId('message-text-left');
    expect(messageRow.className).toContain('chat-surface-fluid');
    // No hardcoded viewport-based widths: the container query owns the breakpoint.
    expect(messageRow.className).not.toContain('w-[calc(100%-24px)]');
    expect(messageRow.className).not.toContain('md:w-[calc(100%-clamp(80px,10vw,240px))]');
  });

  it('shows the copy row only on the last AI text of each turn', () => {
    // Turn 1: thinking + text(a) + tool + text(b) -> row only on text(b).
    // A user message ends the turn. Turn 2: text(c) -> row on text(c).
    const messages = [
      { id: 'think-1', type: 'thinking', position: 'left', content: { content: 'thinking' }, created_at: 1 },
      { id: 'text-a', type: 'text', position: 'left', content: { content: 'a' }, created_at: 2 },
      { id: 'tool-1', type: 'tool_call', position: 'left', content: { content: 't' }, created_at: 3 },
      { id: 'text-b', type: 'text', position: 'left', content: { content: 'b' }, created_at: 4 },
      { id: 'user-1', type: 'text', position: 'right', content: { content: 'q' }, created_at: 5 },
      { id: 'text-c', type: 'text', position: 'left', content: { content: 'c' }, created_at: 6 },
    ] as unknown as IMessageText[];

    render(<MessageList />, {
      wrapper: ({ children }) => <Wrapper messages={messages}>{children}</Wrapper>,
    });

    // Intermediate AI text (followed by a tool then another text) hides the row.
    expect(screen.getByTestId('msgtext-text-a').getAttribute('data-copy-row')).toBe('false');
    // Last AI text of turn 1 (after the tool block) keeps the row — fallback strategy.
    expect(screen.getByTestId('msgtext-text-b').getAttribute('data-copy-row')).toBe('true');
    // User message always keeps its own row.
    expect(screen.getByTestId('msgtext-user-1').getAttribute('data-copy-row')).toBe('true');
    // Turn 2's only/last text keeps the row.
    expect(screen.getByTestId('msgtext-text-c').getAttribute('data-copy-row')).toBe('true');
  });

  it('withholds the streaming turn copy row but keeps earlier finished turns', () => {
    mockIsProcessing = true;
    // Turn 1 finished (text-a), then a user message, then turn 2 still streaming (text-b).
    const messages = [
      { id: 'text-a', type: 'text', position: 'left', content: { content: 'a' }, created_at: 1 },
      { id: 'user-1', type: 'text', position: 'right', content: { content: 'q' }, created_at: 2 },
      { id: 'text-b', type: 'text', position: 'left', content: { content: 'b' }, created_at: 3 },
    ] as unknown as IMessageText[];

    render(<MessageList />, {
      wrapper: ({ children }) => <Wrapper messages={messages}>{children}</Wrapper>,
    });

    // Earlier finished turn keeps its row even while a later turn streams.
    expect(screen.getByTestId('msgtext-text-a').getAttribute('data-copy-row')).toBe('true');
    // The in-progress final turn withholds its row until streaming ends.
    expect(screen.getByTestId('msgtext-text-b').getAttribute('data-copy-row')).toBe('false');
  });

  it('renders the empty slot when there are no messages', () => {
    render(<MessageList emptySlot={<div>empty state</div>} />, {
      wrapper: ({ children }) => <Wrapper messages={[]}>{children}</Wrapper>,
    });

    expect(screen.getByText('empty state')).toBeInTheDocument();
  });

  it('renders a skeleton while the initial message batch is loading', () => {
    render(<MessageList emptySlot={<div>empty state</div>} />, {
      wrapper: ({ children }) => (
        <Wrapper messages={[]} loading>
          {children}
        </Wrapper>
      ),
    });

    expect(screen.getByTestId('message-list-skeleton')).toBeInTheDocument();
    expect(screen.queryByText('empty state')).not.toBeInTheDocument();
  });

  it('renders complete ACP diffs through the specialized file-change message', () => {
    const message = createAcpToolCall({
      content: [
        { type: 'content', content: { type: 'text', text: 'updated both files' } },
        { type: 'diff', path: '/workspace/a.ts', old_text: 'old a', new_text: 'new a' },
        { type: 'diff', path: '/workspace/b.ts', old_text: 'old b', new_text: 'new b' },
      ],
    });

    render(<MessageList />, {
      wrapper: ({ children }) => <Wrapper messages={[message]}>{children}</Wrapper>,
    });

    expect(screen.getByTestId('acp-tool-call')).toHaveAttribute('data-diff-count', '2');
    expect(screen.queryByTestId('tool-summary')).not.toBeInTheDocument();
  });

  it('renders a newly created file when only new text is present', () => {
    const message = createAcpToolCall({
      content: [{ type: 'diff', path: '/workspace/new-file.ts', new_text: 'export const created = true;' }],
    });

    render(<MessageList />, {
      wrapper: ({ children }) => <Wrapper messages={[message]}>{children}</Wrapper>,
    });

    expect(screen.getByTestId('acp-tool-call')).toHaveAttribute('data-diff-count', '1');
    expect(screen.queryByTestId('tool-summary')).not.toBeInTheDocument();
  });

  it('keeps ACP calls without diffs in View Steps', () => {
    const message = createAcpToolCall({
      id: 'acp-read-1',
      content: [{ type: 'content', content: { type: 'text', text: 'file contents' } }],
    });

    render(<MessageList />, {
      wrapper: ({ children }) => <Wrapper messages={[message]}>{children}</Wrapper>,
    });

    expect(screen.getByTestId('tool-summary')).toHaveTextContent('acp-read-1');
    expect(screen.queryByTestId('acp-tool-call')).not.toBeInTheDocument();
  });

  it('keeps malformed ACP diffs in View Steps instead of showing misleading stats', () => {
    const message = createAcpToolCall({
      content: [
        { type: 'diff', path: '/workspace/valid.ts', old_text: 'old', new_text: 'new' },
        null,
        { type: 'diff', new_text: 'missing path' },
      ] as unknown as IMessageAcpToolCall['content']['update']['content'],
    });

    render(<MessageList />, {
      wrapper: ({ children }) => <Wrapper messages={[message]}>{children}</Wrapper>,
    });

    expect(screen.getByTestId('tool-summary')).toHaveTextContent(message.id);
    expect(screen.queryByTestId('acp-tool-call')).not.toBeInTheDocument();
  });

  it('keeps an ACP message without an update in View Steps', () => {
    const message = {
      ...createAcpToolCall({ id: 'acp-missing-update' }),
      content: { session_id: 'session-1' },
    } as unknown as IMessageAcpToolCall;

    render(<MessageList />, {
      wrapper: ({ children }) => <Wrapper messages={[message]}>{children}</Wrapper>,
    });

    expect(screen.getByTestId('tool-summary')).toHaveTextContent(message.id);
    expect(screen.queryByTestId('acp-tool-call')).not.toBeInTheDocument();
  });

  it('keeps truncated ACP diffs in View Steps instead of calculating stats from the preview', () => {
    const message = createAcpToolCall({
      truncated: true,
      content: [{ type: 'diff', path: '/workspace/file.ts', old_text: 'partial old', new_text: 'partial new' }],
    });

    render(<MessageList />, {
      wrapper: ({ children }) => <Wrapper messages={[message]}>{children}</Wrapper>,
    });

    expect(screen.getByTestId('tool-summary')).toHaveTextContent(message.id);
    expect(screen.queryByTestId('acp-tool-call')).not.toBeInTheDocument();
  });

  it('switches a running tool from View Steps when its completed update adds a diff', () => {
    const runningMessage = createAcpToolCall({ status: 'in_progress' });
    const completedMessage = createAcpToolCall({
      content: [{ type: 'diff', path: '/workspace/file.ts', old_text: 'old', new_text: 'new' }],
    });
    render(
      <Wrapper messages={[runningMessage]}>
        <MessageList />
        <ReplaceMessagesButton messages={[completedMessage]} />
      </Wrapper>
    );

    expect(screen.getByTestId('tool-summary')).toHaveTextContent(runningMessage.id);

    fireEvent.click(screen.getByText('replace messages'));

    expect(screen.getByTestId('acp-tool-call')).toHaveAttribute('data-message-id', completedMessage.id);
    expect(screen.queryByTestId('tool-summary')).not.toBeInTheDocument();
  });

  describe('in a creation conversation', () => {
    beforeEach(() => {
      // An install intent would render the installation transcript instead; 'generate' keeps the plain list.
      mockCreationRequest = { source: 'local', intent: 'generate' };
    });

    it('keeps generated image hiding within its own assistant turn when older history is loaded', async () => {
      const tool: TMessage = {
        id: 'old-image',
        conversation_id: 'conversation-1',
        type: 'tool_call',
        created_at: 1,
        content: {
          call_id: 'old-image',
          name: 'openh3_image_generation',
          status: 'completed',
          args: {},
          output: JSON.stringify({ generatedImage: { schemaVersion: 1, path: '/workspace/repeated.png' } }),
        },
      };
      const oldReply = { ...createTextMessage(), id: 'old-reply', created_at: 2 };
      const user = { ...createTextMessage(), id: 'next-user', position: 'right' as const, created_at: 3 };
      const reply = {
        ...createTextMessage(),
        id: 'repeat-reply',
        created_at: 4,
        content: { content: '![again](/workspace/repeated.png)' },
      };
      render(
        <Wrapper messages={[user, reply]}>
          <MessageList />
          <ReplaceMessagesButton messages={[tool, oldReply, user, reply]} />
        </Wrapper>
      );
      expect(screen.getByTestId('msgtext-repeat-reply')).toHaveAttribute('data-image-hidden', 'false');
      fireEvent.click(screen.getByText('replace messages'));
      await waitFor(() => expect(screen.getByTestId('msgtext-old-reply')).toHaveAttribute('data-image-hidden', 'true'));
      expect(screen.getByTestId('msgtext-repeat-reply')).toHaveAttribute('data-image-hidden', 'false');
    });

    it('does not offer empty expandable steps for status-only activity and counts visible normalized tools', () => {
      const statuses = ['openh3_h3_job_status', 'aionui_h3_job_status'].map((name, i) => ({
        id: `status-${i}`,
        type: 'tool_call',
        conversation_id: 'conversation-1',
        created_at: i,
        content: { name, call_id: `status-${i}`, status: 'completed', args: {}, output: '{}' },
      })) as TMessage[];
      render(
        <Wrapper messages={statuses}>
          <MessageList />
        </Wrapper>
      );
      expect(screen.queryByRole('button', { name: /noiseCollapse\.toolSteps/ })).not.toBeInTheDocument();
      expect(screen.getByTestId('tool-summary')).toHaveAttribute('data-embedded', 'false');
    });

    it('counts normalized visible calls rather than rows or hidden H3 status calls', () => {
      const message: IMessageToolGroup = {
        id: 'mixed-tools',
        conversation_id: 'conversation-1',
        type: 'tool_group',
        content: [
          { call_id: 'status', name: 'aionui_h3_job_status', status: 'Success', result_display: '{}' },
          { call_id: 'read', name: 'ReadFile', status: 'Success', result_display: 'contents' },
          { call_id: 'search', name: 'Search', status: 'Success', result_display: 'matches' },
        ],
      };
      render(
        <Wrapper messages={[message]}>
          <MessageList />
        </Wrapper>
      );
      expect(screen.getByRole('button', { name: 'conversation.noiseCollapse.toolSteps · 2' })).toBeInTheDocument();
    });

    it('keeps the authoritative generated image while tool steps use the embedded header', async () => {
      const actualPath = 'D:\\QA\\workspace\\generated.jpg';
      const tool: TMessage = {
        id: 'creation-image-tool',
        type: 'tool_call',
        conversation_id: 'conversation-1',
        created_at: 1,
        content: {
          call_id: 'image-call',
          name: 'openh3_image_generation',
          status: 'completed',
          args: {},
          output: JSON.stringify({
            content: [
              { type: 'text', text: JSON.stringify({ generatedImage: { schemaVersion: 1, path: actualPath } }) },
            ],
          }),
        },
      };
      const reply = { ...createTextMessage(), created_at: 2, content: { content: '图片已生成。' } };
      const view = render(<MessageList />, {
        wrapper: ({ children }) => <Wrapper messages={[tool, reply]}>{children}</Wrapper>,
      });
      await waitFor(() =>
        expect(view.container.querySelector('[data-testid="generated-image-result"] img')).toHaveAttribute(
          'src',
          'data:image/png;base64,fixture'
        )
      );
      expect(view.container.querySelectorAll('[data-testid="generated-image-result"]')).toHaveLength(1);
      fireEvent.click(screen.getByRole('button', { name: /noiseCollapse\.toolSteps/ }));
      expect(screen.getByTestId('tool-summary')).toHaveAttribute('data-embedded', 'true');
      expect(imageRead).toHaveBeenCalledWith({ path: actualPath, workspace: undefined });
    });

    it('collapses finished tool steps behind one summary line', () => {
      const message = createAcpToolCall({
        id: 'acp-read-1',
        content: [{ type: 'content', content: { type: 'text', text: 'file contents' } }],
      });

      render(<MessageList />, {
        wrapper: ({ children }) => <Wrapper messages={[message]}>{children}</Wrapper>,
      });

      expect(screen.queryByTestId('tool-summary')).not.toBeInTheDocument();
      const toggle = screen.getByRole('button', { name: /noiseCollapse\.toolSteps/ });
      expect(toggle).toHaveAttribute('aria-expanded', 'false');

      fireEvent.click(toggle);

      expect(screen.getByTestId('tool-summary')).toHaveTextContent('acp-read-1');
    });

    it('keeps tool steps open while a tool is still running', () => {
      const message = createAcpToolCall({ id: 'acp-run-1', status: 'in_progress' });

      render(<MessageList />, {
        wrapper: ({ children }) => <Wrapper messages={[message]}>{children}</Wrapper>,
      });

      expect(screen.getByTestId('tool-summary')).toHaveTextContent('acp-run-1');
    });
  });

  it('preserves surrounding tool summaries when an ACP edit contains multiple diffs', () => {
    const readMessage = createAcpToolCall({ id: 'acp-read-1' });
    const editMessage = createAcpToolCall({
      id: 'acp-edit-1',
      content: [
        { type: 'diff', path: '/workspace/a.ts', old_text: 'old a', new_text: 'new a' },
        { type: 'diff', path: '/workspace/b.ts', old_text: 'old b', new_text: 'new b' },
      ],
    });
    const executeMessage = createAcpToolCall({ id: 'acp-execute-1' });

    render(<MessageList />, {
      wrapper: ({ children }) => <Wrapper messages={[readMessage, editMessage, executeMessage]}>{children}</Wrapper>,
    });

    expect(screen.getByTestId('acp-tool-call')).toHaveAttribute('data-diff-count', '2');
    expect(screen.getAllByTestId('tool-summary')).toHaveLength(2);
    expect(screen.getAllByTestId('tool-summary').map((item) => item.textContent)).toEqual([
      'acp-read-1',
      'acp-execute-1',
    ]);
  });

  it('preserves the legacy single WriteFile summary path', () => {
    const message = createToolGroup([
      {
        call_id: 'write-1',
        description: 'Write file',
        name: 'WriteFile',
        render_output_as_markdown: false,
        result_display: {
          file_diff: 'diff --git a/file.ts b/file.ts\n-old\n+new',
          file_name: '/workspace/file.ts',
        },
        status: 'Success',
      },
    ]);

    render(<MessageList />, {
      wrapper: ({ children }) => <Wrapper messages={[message]}>{children}</Wrapper>,
    });

    expect(screen.getByTestId('file-changes')).toHaveAttribute('data-file-count', '1');
    expect(parseDiffMock).toHaveBeenCalledWith('diff --git a/file.ts b/file.ts\n-old\n+new', '/workspace/file.ts');
    expect(screen.queryByTestId('tool-summary')).not.toBeInTheDocument();
  });

  it('aggregates legacy groups containing only structured WriteFile results', () => {
    const message = createToolGroup([
      {
        call_id: 'write-1',
        description: 'Write file',
        name: 'WriteFile',
        render_output_as_markdown: false,
        result_display: {
          file_diff: 'diff --git a/file.ts b/file.ts\n-old\n+new',
          file_name: '/workspace/file.ts',
        },
        status: 'Success',
      },
      {
        call_id: 'write-2',
        description: 'Write second file',
        name: 'WriteFile',
        render_output_as_markdown: false,
        result_display: {
          file_diff: 'diff --git a/second.ts b/second.ts\n-old\n+new',
          file_name: '/workspace/second.ts',
        },
        status: 'Success',
      },
    ]);

    render(<MessageList />, {
      wrapper: ({ children }) => <Wrapper messages={[message]}>{children}</Wrapper>,
    });

    expect(screen.getByTestId('file-changes')).toHaveAttribute('data-file-count', '2');
    expect(parseDiffMock).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId('tool-summary')).not.toBeInTheDocument();
  });

  it('keeps mixed legacy tool groups in View Steps without dropping non-file tools', () => {
    const message = createToolGroup([
      {
        call_id: 'write-1',
        description: 'Write file',
        name: 'WriteFile',
        render_output_as_markdown: false,
        result_display: {
          file_diff: 'diff --git a/file.ts b/file.ts\n-old\n+new',
          file_name: '/workspace/file.ts',
        },
        status: 'Success',
      },
      {
        call_id: 'read-1',
        description: 'Read file',
        name: 'ReadFile',
        render_output_as_markdown: false,
        result_display: 'done',
        status: 'Success',
      },
    ]);

    render(<MessageList />, {
      wrapper: ({ children }) => <Wrapper messages={[message]}>{children}</Wrapper>,
    });

    expect(screen.getByTestId('tool-summary')).toHaveTextContent(message.id);
    expect(screen.queryByTestId('file-changes')).not.toBeInTheDocument();
    expect(screen.queryByTestId('tool-group')).not.toBeInTheDocument();
  });
});
