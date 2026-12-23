/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import type { IConversationArtifact } from '@/common/adapter/ipcBridge';
import { RenderedMediaProvider, useRegisterRenderedMedia } from '@/renderer/components/Markdown/RenderedMediaContext';
import LocalImageView from '@/renderer/components/media/LocalImageView';
import type { IMessageAcpToolCall, IMessageToolCall, IMessageToolGroup, TMessage } from '@/common/chat/chatLib';
import { useConversationContextSafe } from '@/renderer/hooks/context/ConversationContext';
import { useConversationRuntimeView } from '@/renderer/pages/conversation/runtime/useConversationRuntimeView';
import { getChatSurfaceWidthClass } from '@/renderer/pages/conversation/utils/chatSurfaceWidth';
import { iconColors } from '@/renderer/styles/colors';
import { CHAT_MESSAGE_JUMP_EVENT, type ChatMessageJumpDetail } from '@/renderer/utils/chat/chatMinimapEvents';
import { collectAiCopyRows, type TurnCopyItem } from '@/renderer/utils/chat/turnCopy';
import { Image } from '@arco-design/web-react';
import { Down } from '@icon-park/react';
import MessageAcpPermission from '@renderer/pages/conversation/Messages/acp/MessageAcpPermission';
import MessageQuestion, { QuestionHistory } from './MessageQuestion';
import {
  isManagedQuestionTool,
  managedQuestionHistory,
  type ManagedQuestionHistory,
} from '../platforms/aionrs/managedQuestions';
import MessagePermission from './components/MessagePermission';
import MessageAcpTerminalOutput from '@renderer/pages/conversation/Messages/acp/MessageAcpTerminalOutput';
import MessageAcpToolCall from '@renderer/pages/conversation/Messages/acp/MessageAcpToolCall';
import classNames from 'classnames';
import React, { createContext, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation } from 'react-router-dom';
import { uuid } from '@renderer/utils/common';
import './messages.css';
import HOC from '@renderer/utils/ui/HOC';
import type { FileChangeInfo } from './MessageFileChanges';
import MessageFileChanges, { parseDiff } from './MessageFileChanges';
import { useConversationArtifacts } from './artifacts';
import { MessageAnchorRail } from './anchorRail';
import {
  useLoadAnchorMessageWindow,
  useLoadPreviousMessagePage,
  useMessageList,
  useMessageListLoading,
  useMessagePaginationState,
} from './hooks';
import MessageAgentStatus from './components/MessageAgentStatus';
import MessageTips, { type ManagedRecoveryAction } from './components/MessageTips';
import MessageToolCall from './components/MessageToolCall';
import H3ToolResults, { h3TurnResults, stripH3PlayerMarkup } from './components/H3ToolResults';
import CreationInstallResult from '../runtime/Creation/CreationInstallResult';
import { ComfyInstallationTranscript } from '../runtime/Creation/ComfyInstallationTranscript';
import { creationTurnResults } from '../runtime/Creation/turnResults';
import {
  generatedImagePaths as extractImagePaths,
  generatedImagePathsByMessage,
} from '@/common/chat/document/creation/toolResults';
import ComfyOperationResult, { comfyTurnResults } from '../runtime/Creation/ComfyOperationResult';
import ComfyGenerationResult, { comfyGenerationTurnResults } from '../runtime/Creation/ComfyGenerationResult';
import CloudVideoResult, { cloudVideoTurnResults } from '../runtime/Creation/CloudVideoResult';
import MessageToolGroup from './components/MessageToolGroup';
import MessageToolGroupSummary from './components/MessageToolGroupSummary';
import CollapsibleNoise from '../runtime/GenerationCard/CollapsibleNoise';
import { hasRunningToolMessages, summarizeToolMessages } from '@/common/chat/normalizeToolCall';
import MessageCronTrigger from './components/MessageCronTrigger';
import MessageSkillSuggest from './components/MessageSkillSuggest';
import MessageText from './components/MessageText';
import MessageThinking from './components/MessageThinking';
import type { WriteFileResult } from './types';
import { useAutoScroll } from './useAutoScroll';
import SelectionReplyButton from './components/SelectionReplyButton';

type IMessageVO =
  | TMessage
  | { type: 'question_history'; id: string; history: ManagedQuestionHistory; canReply: boolean; created_at: number }
  | { type: 'file_summary'; id: string; diffs: FileChangeInfo[]; sourceMessageIds: string[]; created_at: number }
  | {
      type: 'tool_summary';
      id: string;
      messages: Array<IMessageToolGroup | IMessageAcpToolCall | IMessageToolCall>;
      sourceMessageIds: string[];
      created_at: number;
    };
type IArtifactVO = { type: 'artifact'; id: string; artifact: IConversationArtifact; created_at: number };
type IProcessedItem = IMessageVO | IArtifactVO;

type CompactAcpToolCallContent = IMessageAcpToolCall['content'] & {
  _compact?: {
    truncated?: boolean;
  };
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const hasRenderableAcpDiff = (message: IMessageAcpToolCall): boolean => {
  const content = message.content as CompactAcpToolCallContent | undefined;
  if (!content?.update) return false;

  // Compact history may truncate either side of a diff, making its line counts unreliable.
  if (content._compact?.truncated === true) return false;

  const updateContent: unknown = content.update.content;
  if (!Array.isArray(updateContent)) return false;

  const contentItems = updateContent.filter(isRecord);
  if (contentItems.length !== updateContent.length) return false;

  const diffItems = contentItems.filter((item) => item.type === 'diff');
  return (
    diffItems.length > 0 &&
    diffItems.every(
      (item) =>
        typeof item.path === 'string' &&
        item.path.trim().length > 0 &&
        (typeof item.old_text === 'string' || typeof item.new_text === 'string')
    )
  );
};

const isWriteFileResult = (value: unknown): value is WriteFileResult =>
  isRecord(value) &&
  'file_diff' in value &&
  typeof value.file_diff === 'string' &&
  value.file_diff.length > 0 &&
  'file_name' in value &&
  typeof value.file_name === 'string';

type ConversationLocationState = {
  targetMessageId?: string;
  fromConversationSearch?: boolean;
};

const getProcessedItemSourceMessageIds = (item: IProcessedItem): string[] => {
  if ('type' in item && item.type === 'artifact') {
    return [item.id];
  }
  if ('type' in item && item.type === 'tool_summary') {
    return item.sourceMessageIds;
  }
  if ('type' in item && item.type === 'file_summary') {
    return item.sourceMessageIds;
  }
  return 'id' in item ? [item.id] : [];
};

const matchesTargetMessage = (item: IProcessedItem, targetMessageId?: string): boolean => {
  if (!targetMessageId) {
    return false;
  }
  return getProcessedItemSourceMessageIds(item).includes(targetMessageId);
};

const getProcessedItemAnchorId = (item: IProcessedItem): string => {
  const sourceIds = getProcessedItemSourceMessageIds(item);
  return sourceIds[0] || ('id' in item ? item.id : uuid());
};

const getProcessedItemCreatedAt = (item: IProcessedItem): number => {
  if ('type' in item && ['file_summary', 'tool_summary', 'artifact'].includes(item.type)) {
    return item.created_at;
  }
  return item.created_at ?? 0;
};

const highlightStyle: React.CSSProperties = {
  backgroundColor: 'var(--color-aou-1)',
  boxShadow: '0 0 0 1px var(--color-aou-6-brand) inset',
  borderRadius: '12px',
};

const getUnhandledMessageType = (_message: never): string => 'unknown';

// Image preview context
export const ImagePreviewContext = createContext<{ inPreviewGroup: boolean }>({ inPreviewGroup: false });

function GeneratedImageResult({ path }: { path: string }) {
  const sources = useMemo(() => [path], [path]);
  useRegisterRenderedMedia(`generated-image:${path}`, sources);
  return (
    <div className='mt-6px max-w-full' data-testid='generated-image-result'>
      <LocalImageView src={path} alt={path.split(/[/\\]/).pop() || ''} />
    </div>
  );
}

const MessageListSkeleton: React.FC<{ rowWidthClass: string }> = ({ rowWidthClass }) => {
  const rows = [
    { align: 'left', bubbleWidth: '100%', lines: [72, 58, 64] },
    { align: 'right', bubbleWidth: '82%', lines: [54, 48] },
    { align: 'left', bubbleWidth: '100%', lines: [68, 76, 44] },
    { align: 'left', bubbleWidth: '100%', lines: [46, 52] },
    { align: 'right', bubbleWidth: '78%', lines: [60, 42, 36] },
    { align: 'left', bubbleWidth: '100%', lines: [74, 62] },
    { align: 'right', bubbleWidth: '84%', lines: [52, 66] },
    { align: 'left', bubbleWidth: '100%', lines: [64, 56, 40] },
    { align: 'right', bubbleWidth: '80%', lines: [58, 46] },
  ] as const;

  return (
    <div
      className='flex-1 h-full overflow-y-auto pb-10px box-border'
      data-testid='message-list-skeleton'
      style={{ minHeight: '100%' }}
    >
      <div className='min-h-full flex flex-col justify-between py-10px box-border'>
        {rows.map((row, index) => (
          <div
            key={index}
            className={classNames(`${rowWidthClass} min-w-0 flex items-start message-item px-8px m-t-10px`, {
              'justify-start': row.align === 'left',
              'justify-end': row.align === 'right',
            })}
          >
            <div
              className='flex-none min-w-0 rd-16px p-14px'
              style={{
                width: row.bubbleWidth,
                maxWidth: '100%',
                background: 'var(--color-fill-1)',
                border: '1px solid var(--color-border-2)',
              }}
            >
              <div className='flex flex-col gap-10px'>
                {row.lines.map((width, lineIndex) => (
                  <div
                    key={lineIndex}
                    className='h-12px rd-999px'
                    style={{
                      width: `${width}%`,
                      background:
                        'linear-gradient(90deg, var(--color-fill-2) 0%, var(--color-fill-3) 50%, var(--color-fill-2) 100%)',
                      backgroundSize: '200% 100%',
                      animation: 'message-list-skeleton-shimmer 1.4s ease-in-out infinite',
                    }}
                  />
                ))}
              </div>
            </div>
          </div>
        ))}
      </div>
      <style>{`
        @keyframes message-list-skeleton-shimmer {
          0% { background-position: 200% 0; }
          100% { background-position: -200% 0; }
        }
      `}</style>
    </div>
  );
};

const MessageItem: React.FC<{
  message: TMessage;
  highlighted?: boolean;
  rowWidthClass: string;
  showCopyRow?: boolean;
  isLastMessage?: boolean;
  hasForkAnchor?: boolean;
  turnTexts?: string[];
  generatedImagePaths?: ReadonlyMap<string, string>;
  results?: React.ReactNode;
  recoveryAction?: ManagedRecoveryAction;
}> = React.memo(
  HOC((props) => {
    const { message, highlighted, rowWidthClass } = props as {
      message: TMessage;
      highlighted?: boolean;
      rowWidthClass: string;
    };
    return (
      <div
        id={`message-${message.id}`}
        data-testid={`message-${message.type}-${message.position}`}
        data-message-type={message.type}
        data-message-position={message.position}
        className={classNames(
          `${rowWidthClass} min-w-0 flex items-start message-item [&>div]:max-w-full px-8px m-t-10px`,
          message.type,
          {
            'justify-center': message.position === 'center',
            'justify-end': message.position === 'right',
            'justify-start': message.position === 'left',
          }
        )}
        style={highlighted ? highlightStyle : undefined}
      >
        {props.children}
      </div>
    );
  })(
    ({
      message,
      showCopyRow,
      isLastMessage,
      hasForkAnchor,
      turnTexts,
      generatedImagePaths,
      results,
      recoveryAction,
    }: {
      message: TMessage;
      highlighted?: boolean;
      rowWidthClass: string;
      showCopyRow?: boolean;
      isLastMessage?: boolean;
      hasForkAnchor?: boolean;
      turnTexts?: string[];
      generatedImagePaths?: ReadonlyMap<string, string>;
      results?: React.ReactNode;
      recoveryAction?: ManagedRecoveryAction;
    }) => {
      const { t } = useTranslation();
      switch (message.type) {
        case 'text':
          return (
            <MessageText
              message={message}
              showCopyRow={showCopyRow}
              isLastMessage={isLastMessage}
              hasForkAnchor={hasForkAnchor}
              turnTexts={turnTexts}
              generatedImagePaths={generatedImagePaths}
              results={results}
            ></MessageText>
          );
        case 'tips':
          return <MessageTips message={message} recoveryAction={recoveryAction} />;
        case 'tool_call':
          return <MessageToolCall message={message}></MessageToolCall>;
        case 'tool_group':
          return <MessageToolGroup message={message}></MessageToolGroup>;
        case 'agent_status':
          return <MessageAgentStatus message={message}></MessageAgentStatus>;
        case 'permission':
          return <MessagePermission message={message}></MessagePermission>;
        case 'acp_permission':
          return <MessageAcpPermission message={message}></MessageAcpPermission>;
        case 'ask':
          return <MessageQuestion message={message}></MessageQuestion>;
        case 'acp_tool_call':
          return <MessageAcpToolCall message={message}></MessageAcpToolCall>;
        case 'acp_terminal_output':
          return <MessageAcpTerminalOutput message={message}></MessageAcpTerminalOutput>;
        case 'thinking':
          return <MessageThinking message={message}></MessageThinking>;
        // Both are filtered out of `processedList` above and never reach this
        // switch. These arms exist only to keep the `default` branch's
        // exhaustiveness check (`getUnhandledMessageType`) satisfied — a plan
        // renders in ConversationPlanBar, not as a stream row.
        case 'available_commands':
        case 'plan':
          return null;
        default:
          return <div>{t('messages.unknownMessageType', { type: getUnhandledMessageType(message) })}</div>;
      }
    }
  ),
  (prev, next) =>
    prev.message.id === next.message.id &&
    prev.message.content === next.message.content &&
    prev.message.position === next.message.position &&
    prev.message.type === next.message.type &&
    prev.message.model_source === next.message.model_source &&
    prev.message.status === next.message.status &&
    prev.message.created_at === next.message.created_at &&
    prev.highlighted === next.highlighted &&
    prev.rowWidthClass === next.rowWidthClass &&
    prev.showCopyRow === next.showCopyRow &&
    prev.isLastMessage === next.isLastMessage &&
    prev.hasForkAnchor === next.hasForkAnchor &&
    prev.generatedImagePaths === next.generatedImagePaths &&
    prev.results === next.results &&
    prev.recoveryAction === next.recoveryAction &&
    // Compare by content: the map is rebuilt per render, so reference equality
    // would defeat the memo for the one row that carries the copy button.
    (prev.turnTexts === next.turnTexts ||
      (prev.turnTexts?.length === next.turnTexts?.length &&
        (prev.turnTexts ?? []).every((segment, i) => segment === next.turnTexts?.[i])))
);

// Only the content of the final assistant row changes during a text/thinking stream.
// Keep one structural snapshot for grouping, sorting and media extraction. Row rendering
// and clipboard contents always use the current message, including out-of-order history.
function createLayoutSelector() {
  let layout: TMessage[] = [];
  return (messages: TMessage[]) => {
    if (messages === layout) return layout;
    const tail = messages.at(-1);
    const previous = layout.at(-1);
    if (
      tail &&
      previous &&
      messages.length === layout.length &&
      (tail.type === 'text' || tail.type === 'thinking') &&
      tail.type === previous.type &&
      tail.position === 'left' &&
      previous.position === 'left' &&
      tail.id === previous.id &&
      tail.msg_id === previous.msg_id &&
      tail.conversation_id === previous.conversation_id &&
      tail.created_at === previous.created_at &&
      tail.hidden === previous.hidden &&
      tail.backend_turn_id === previous.backend_turn_id &&
      messages.every((message, i) => i === messages.length - 1 || message === layout[i])
    )
      return layout;
    layout = messages;
    return layout;
  };
}

function collectMedia(items: IProcessedItem[], messages: TMessage[]) {
  const h3ResultGroups = h3TurnResults(items);
  return {
    h3ResultGroups,
    h3KnownJobs: [...h3ResultGroups.values()].flat(),
    creationResultGroups: creationTurnResults(items),
    comfyResultGroups: comfyTurnResults(items),
    comfyGenerationGroups: comfyGenerationTurnResults(items),
    cloudVideoGroups: cloudVideoTurnResults(items),
    generatedImageGroups: creationTurnResults(items, extractImagePaths, { deduplicateAcrossTurns: false }),
    generatedImages: generatedImagePathsByMessage(messages),
  };
}

const previewGroupValue = { inPreviewGroup: true };

const MessageList: React.FC<{
  className?: string;
  emptySlot?: React.ReactNode;
  managedRecovery?: { tipId: string; action: ManagedRecoveryAction };
  supersededTipIds?: ReadonlySet<string>;
}> = ({ emptySlot, managedRecovery, supersededTipIds }) => {
  const list = useMessageList();
  const selectLayout = useMemo(createLayoutSelector, []);
  const layout = selectLayout(list);
  const isMessageListLoading = useMessageListLoading();
  const pagination = useMessagePaginationState();
  const artifacts = useConversationArtifacts();
  const conversationContext = useConversationContextSafe();
  const creationRequest = conversationContext?.creationRequest;
  const installation =
    creationRequest?.source === 'local' && creationRequest.intent && creationRequest.intent !== 'generate'
      ? creationRequest
      : undefined;
  const rowWidthClass = getChatSurfaceWidthClass();
  const loadPreviousMessagePage = useLoadPreviousMessagePage(conversationContext?.conversation_id);
  const loadAnchorMessageWindow = useLoadAnchorMessageWindow(conversationContext?.conversation_id);
  // While the agent is still streaming, the in-progress turn's last text keeps
  // moving down, so we defer its copy/timestamp row until the turn finishes to
  // avoid the row flashing in and the layout reflowing mid-stream.
  const { isProcessing } = useConversationRuntimeView(conversationContext?.conversation_id ?? '');
  const { t } = useTranslation();
  const location = useLocation();
  const locationState = (location.state || {}) as ConversationLocationState;
  const targetMessageId = locationState.targetMessageId;
  const [highlightedMessageId, setHighlightedMessageId] = useState<string | undefined>();
  const handledTargetKeyRef = useRef<string>('');
  const loadingTargetKeyRef = useRef<string>('');
  const scrollerElementRef = useRef<HTMLDivElement | null>(null);
  const contentElementRef = useRef<HTMLDivElement | null>(null);

  // Pre-process message list to group tool outputs into summary cards
  const processedList = useMemo(() => {
    const result: Array<IMessageVO> = [];
    let diffsChanges: FileChangeInfo[] = [];
    let diffsSourceMessageIds: string[] = [];
    let toolList: Array<IMessageToolGroup | IMessageAcpToolCall | IMessageToolCall> = [];
    let toolSourceMessageIds: string[] = [];

    const pushFileDiffChanges = (changes: FileChangeInfo, sourceMessageId: string, created_at: number) => {
      if (!diffsChanges.length) {
        diffsSourceMessageIds = [];
        result.push({
          type: 'file_summary',
          id: `summary-${sourceMessageId}`,
          diffs: diffsChanges,
          sourceMessageIds: diffsSourceMessageIds,
          created_at,
        });
      }
      diffsChanges.push(changes);
      diffsSourceMessageIds.push(sourceMessageId);
      toolList = [];
      toolSourceMessageIds = [];
    };
    const pushToolList = (message: IMessageToolGroup | IMessageAcpToolCall | IMessageToolCall) => {
      if (!toolList.length) {
        toolSourceMessageIds = [];
        result.push({
          type: 'tool_summary',
          id: `tool-summary-${message.id}`,
          messages: toolList,
          sourceMessageIds: toolSourceMessageIds,
          created_at: message.created_at ?? 0,
        });
      }
      toolList.push(message);
      toolSourceMessageIds.push(message.id);
      diffsChanges = [];
      diffsSourceMessageIds = [];
    };
    const pushStandaloneMessage = (message: IMessageVO) => {
      toolList = [];
      toolSourceMessageIds = [];
      diffsChanges = [];
      diffsSourceMessageIds = [];
      result.push(message);
    };

    const native = conversationContext?.type === 'aionrs';
    const lastInput = native ? layout.findLastIndex((item) => item.type === 'text' && item.position === 'right') : -1;
    for (let i = 0, len = layout.length; i < len; i++) {
      const message = layout[i];
      // Skip hidden and available_commands messages
      if (message.hidden || (message.type === 'tips' && supersededTipIds?.has(message.id))) continue;
      // Keep non-actionable cache diagnostics in stored history, not in the user transcript.
      if (
        message.type === 'tips' &&
        message.content.type !== 'error' &&
        /^Cache full miss: TtlExpiry[.!]?$/i.test(message.content.content.trim())
      )
        continue;
      if (message.type === 'available_commands') continue;
      // A plan renders in ConversationPlanBar, never in the stream. Filtered
      // here rather than rendered as null: a null row still occupies a slot.
      if (message.type === 'plan') continue;
      if (message.type === 'tool_group') {
        const writeFileResults = message.content.flatMap((item) =>
          item.name === 'WriteFile' && isWriteFileResult(item.result_display) ? [item.result_display] : []
        );
        if (writeFileResults.length > 0 && writeFileResults.length === message.content.length) {
          writeFileResults.forEach((writeFileResult) => {
            pushFileDiffChanges(
              parseDiff(writeFileResult.file_diff, writeFileResult.file_name),
              message.id,
              message.created_at ?? 0
            );
          });
          continue;
        }
        pushToolList(message);
        continue;
      }
      if (message.type === 'acp_tool_call') {
        if (hasRenderableAcpDiff(message)) {
          pushStandaloneMessage(message);
          continue;
        }
        pushToolList(message);
        continue;
      }
      if (message.type === 'tool_call') {
        // A running AskUser has its own live card. Only the durable transcript
        // belongs here, including the last unanswered prompt after a restart.
        if (native && isManagedQuestionTool(message)) {
          const history = managedQuestionHistory(message);
          if (history) {
            pushStandaloneMessage({
              type: 'question_history',
              id: message.id,
              history,
              canReply: i > lastInput && !pagination.hasMoreAfter && !pagination.isLoadingAnchor,
              created_at: message.created_at ?? 0,
            });
          }
          continue;
        }
        pushToolList(message);
        continue;
      }
      pushStandaloneMessage(message);
    }
    const visibleArtifacts = artifacts
      .filter((artifact) => {
        if (artifact.kind === 'cron_trigger') return artifact.status === 'active';
        if (artifact.kind === 'skill_suggest') return artifact.status === 'pending';
        return false;
      })
      .map<IArtifactVO>((artifact) => ({
        type: 'artifact',
        id: artifact.id,
        artifact,
        created_at: artifact.created_at,
      }));

    return [...result, ...visibleArtifacts].toSorted(
      (a, b) => getProcessedItemCreatedAt(a) - getProcessedItemCreatedAt(b)
    );
  }, [
    artifacts,
    layout,
    supersededTipIds,
    conversationContext?.type,
    pagination.hasMoreAfter,
    pagination.isLoadingAnchor,
  ]);

  const media = useMemo(() => collectMedia(processedList, layout), [processedList, layout]);
  const timeline = useMemo(() => {
    const turns: IProcessedItem[][] = [];
    // Artifacts and out-of-order timestamps can move the streaming row away from the end.
    const tail = layout.at(-1);
    let tailTurn = -1;
    let tailIndex = -1;
    for (const item of processedList) {
      if (!turns.length || ('position' in item && item.position === 'right')) turns.push([]);
      const turn = turns[turns.length - 1];
      if (item === tail) {
        tailTurn = turns.length - 1;
        tailIndex = turn.length;
      }
      turn.push(item);
    }
    return { turns, tailTurn, tailIndex };
  }, [processedList, layout]);
  const currentTail = list !== layout ? list.at(-1) : undefined;

  // The last REAL message in the visible timeline (pseudo entries like
  // file/tool summaries don't count). HEAD-fork backends (claude/ACP) only
  // show the fork entry point here — see `isForkEnabled`.
  const lastMessageId = useMemo(() => {
    for (let i = processedList.length - 1; i >= 0; i--) {
      const item = processedList[i];
      if (
        'type' in item &&
        (item.type === 'file_summary' ||
          item.type === 'tool_summary' ||
          item.type === 'artifact' ||
          item.type === 'question_history')
      ) {
        continue;
      }
      return (item as TMessage).id;
    }
    return undefined;
  }, [processedList]);

  // Mirror of the server's fork-anchor resolution ("nearest backend_turn_id at
  // or before the message"): a message is mid-history forkable once ANY message
  // at-or-before it carries a turn anchor. Legacy/copied rows before the first
  // anchor stay un-forkable and their entry is hidden instead of 422-ing.
  const forkAnchoredIds = useMemo(() => {
    const ids = new Set<string>();
    let seenAnchor = false;
    for (const item of processedList) {
      if (
        'type' in item &&
        (item.type === 'file_summary' ||
          item.type === 'tool_summary' ||
          item.type === 'artifact' ||
          item.type === 'question_history')
      ) {
        continue;
      }
      const message = item as TMessage;
      if (message.backend_turn_id) seenAnchor = true;
      if (seenAnchor) ids.add(message.id);
    }
    return ids;
  }, [processedList]);

  // Use auto-scroll hook
  const {
    handleScrollerRef,
    handleContentRef,
    handleScroll,
    handleWheel,
    handlePointerDown,
    showScrollButton,
    scrollToBottom,
    scrollElementIntoView,
    hideScrollButton,
  } = useAutoScroll({
    messages: list,
    itemCount: processedList.length,
  });

  const setScrollerRef = useCallback(
    (element: HTMLDivElement | null) => {
      scrollerElementRef.current = element;
      handleScrollerRef(element);
    },
    [handleScrollerRef]
  );

  const setContentRef = useCallback(
    (element: HTMLDivElement | null) => {
      contentElementRef.current = element;
      handleContentRef(element);
    },
    [handleContentRef]
  );

  const handleMessageListScroll = useCallback(
    (event: React.UIEvent<HTMLDivElement>) => {
      handleScroll(event);
      const scroller = event.currentTarget;
      if (!pagination.hasMoreBefore || pagination.isLoadingBefore || scroller.scrollTop > 160) {
        return;
      }

      const previousHeight = contentElementRef.current?.scrollHeight ?? 0;
      void loadPreviousMessagePage().then((loaded) => {
        if (!loaded) return;
        requestAnimationFrame(() => {
          const nextHeight = contentElementRef.current?.scrollHeight ?? previousHeight;
          scroller.scrollTop += nextHeight - previousHeight;
        });
      });
    },
    [handleScroll, loadPreviousMessagePage, pagination.hasMoreBefore, pagination.isLoadingBefore]
  );

  useEffect(() => {
    if (!targetMessageId || processedList.length === 0) {
      return;
    }

    const targetKey = `${location.key}:${targetMessageId}`;
    if (handledTargetKeyRef.current === targetKey) {
      return;
    }

    const targetIndex = processedList.findIndex((item) => matchesTargetMessage(item, targetMessageId));
    if (targetIndex === -1) {
      if (loadingTargetKeyRef.current !== targetKey) {
        loadingTargetKeyRef.current = targetKey;
        void loadAnchorMessageWindow(targetMessageId).then((loaded) => {
          if (!loaded) {
            loadingTargetKeyRef.current = '';
          }
        });
      }
      return;
    }

    handledTargetKeyRef.current = targetKey;
    loadingTargetKeyRef.current = '';
    setHighlightedMessageId(targetMessageId);
    hideScrollButton();

    requestAnimationFrame(() => {
      const targetElement = document.getElementById(`message-${getProcessedItemAnchorId(processedList[targetIndex])}`);
      scrollElementIntoView(targetElement, {
        behavior: 'smooth',
        block: 'center',
      });
    });

    const timer = window.setTimeout(() => {
      setHighlightedMessageId((current) => (current === targetMessageId ? undefined : current));
    }, 2400);

    return () => window.clearTimeout(timer);
  }, [hideScrollButton, loadAnchorMessageWindow, location.key, processedList, scrollElementIntoView, targetMessageId]);

  useEffect(() => {
    const handleMessageJump = (event: Event) => {
      const detail = (event as CustomEvent<ChatMessageJumpDetail>).detail;
      if (!detail || !detail.conversation_id) return;
      if (!conversationContext?.conversation_id || detail.conversation_id !== conversationContext.conversation_id)
        return;

      const targetIndex = processedList.findIndex((item) => {
        if (
          (item as { type?: string }).type === 'file_summary' ||
          (item as { type?: string }).type === 'tool_summary' ||
          (item as { type?: string }).type === 'artifact'
        ) {
          return false;
        }
        const message = item as TMessage;
        if (detail.messageId && message.id === detail.messageId) return true;
        if (detail.msgId && message.msg_id === detail.msgId) return true;
        return false;
      });
      if (targetIndex < 0) {
        const anchorMessageId = detail.messageId;
        if (!anchorMessageId) return;
        void loadAnchorMessageWindow(anchorMessageId).then((loaded) => {
          if (!loaded) return;
          setHighlightedMessageId(anchorMessageId);
          requestAnimationFrame(() => {
            requestAnimationFrame(() => {
              const targetElement = document.getElementById(`message-${anchorMessageId}`);
              scrollElementIntoView(targetElement, {
                block: detail.align || 'start',
                behavior: detail.behavior || 'smooth',
              });
            });
          });
        });
        return;
      }

      hideScrollButton();
      requestAnimationFrame(() => {
        const targetElement = document.getElementById(
          `message-${getProcessedItemAnchorId(processedList[targetIndex])}`
        );
        scrollElementIntoView(targetElement, {
          block: detail.align || 'start',
          behavior: detail.behavior || 'smooth',
        });
      });
    };

    window.addEventListener(CHAT_MESSAGE_JUMP_EVENT, handleMessageJump);
    return () => {
      window.removeEventListener(CHAT_MESSAGE_JUMP_EVENT, handleMessageJump);
    };
  }, [
    conversationContext?.conversation_id,
    hideScrollButton,
    loadAnchorMessageWindow,
    processedList,
    scrollElementIntoView,
  ]);

  // Click scroll button
  const handleScrollButtonClick = () => {
    hideScrollButton();
    scrollToBottom('smooth');
  };

  if (processedList.length === 0 && isMessageListLoading && !installation) {
    return <MessageListSkeleton rowWidthClass={rowWidthClass} />;
  }

  if (processedList.length === 0 && emptySlot && !installation) {
    return <div className='relative flex-1 h-full flex items-center justify-center'>{emptySlot}</div>;
  }

  return (
    <div className='relative flex-1 h-full'>
      {/* Use PreviewGroup to wrap all messages for cross-message image preview */}
      <Image.PreviewGroup actionsLayout={['zoomIn', 'zoomOut', 'originalSize', 'rotateLeft', 'rotateRight']}>
        <ImagePreviewContext.Provider value={previewGroupValue}>
          <div
            ref={setScrollerRef}
            data-testid='message-list-scroller'
            // Break out of the parent's 20px horizontal padding so the scrollbar hugs the
            // window edge, while re-applying that padding inside to keep message content inset.
            className='flex-1 h-full overflow-y-auto pb-10px box-border -mx-20px px-20px'
            style={{ overflowAnchor: 'none' }}
            onPointerDown={handlePointerDown}
            onScroll={handleMessageListScroll}
            onWheel={handleWheel}
          >
            <div
              ref={setContentRef}
              data-testid='message-list-content'
              style={{
                overflowAnchor: 'none',
                fontFamily: 'var(--chat-font-family, inherit)',
                fontWeight: 'var(--chat-font-weight, inherit)',
              }}
            >
              <div className='h-10px' />
              {installation && conversationContext?.conversation_id && (
                <div className={rowWidthClass + ' min-w-0 px-8px'}>
                  <ComfyInstallationTranscript
                    key={installation.requestId}
                    conversationId={conversationContext.conversation_id}
                    snapshot={installation}
                    showRequest={
                      !list.some(
                        (item) =>
                          item.position === 'right' &&
                          item.type === 'text' &&
                          (installation.installationInput
                            ? item.content.content.startsWith(installation.installationInput)
                            : true)
                      )
                    }
                  />
                </div>
              )}
              {timeline.turns.map((turn, index) => (
                <MessageTurn
                  key={`${conversationContext?.conversation_id}:${turn[0].id}`}
                  items={index === timeline.tailTurn && currentTail ? turn.with(timeline.tailIndex, currentTail) : turn}
                  installation={Boolean(installation)}
                  media={media}
                  isProcessing={isProcessing && index === timeline.turns.length - 1}
                  highlightedMessageId={highlightedMessageId}
                  rowWidthClass={rowWidthClass}
                  lastMessageId={lastMessageId}
                  forkAnchoredIds={forkAnchoredIds}
                  managedRecovery={managedRecovery}
                />
              ))}
              <div className='h-20px' />
            </div>
          </div>
        </ImagePreviewContext.Provider>
      </Image.PreviewGroup>

      {showScrollButton && (
        <>
          {/* Gradient mask */}
          <div className='absolute bottom-0 start-0 end-0 h-100px pointer-events-none' />
          {/* Scroll button */}
          <div className='absolute bottom-20px left-50% transform -translate-x-50% z-100'>
            <div
              className='flex items-center justify-center w-40px h-40px rd-full bg-base shadow-lg cursor-pointer hover:bg-1 transition-all hover:scale-110 border-1 border-solid border-3'
              onClick={handleScrollButtonClick}
              title={t('messages.scrollToBottom')}
              style={{ lineHeight: 0 }}
            >
              <Down theme='filled' size='20' fill={iconColors.secondary} style={{ display: 'block' }} />
            </div>
          </div>
        </>
      )}

      <SelectionReplyButton messages={list} />

      <MessageAnchorRail />
    </div>
  );
};

type MessageTurnProps = {
  items: IProcessedItem[];
  media: ReturnType<typeof collectMedia>;
  installation: boolean;
  isProcessing: boolean;
  highlightedMessageId?: string;
  rowWidthClass: string;
  lastMessageId?: string;
  forkAnchoredIds: ReadonlySet<string>;
  managedRecovery?: { tipId: string; action: ManagedRecoveryAction };
};

const MessageTurn = React.memo(function MessageTurn({
  items,
  media,
  installation,
  isProcessing,
  highlightedMessageId,
  rowWidthClass,
  lastMessageId,
  forkAnchoredIds,
  managedRecovery,
}: MessageTurnProps) {
  const { t } = useTranslation();
  const conversationContext = useConversationContextSafe();
  const creationRequest = conversationContext?.creationRequest;
  const {
    h3ResultGroups,
    h3KnownJobs,
    creationResultGroups,
    comfyResultGroups,
    comfyGenerationGroups,
    cloudVideoGroups,
    generatedImageGroups,
    generatedImages,
  } = media;
  // Copy every text segment of this turn together, withholding the active turn's row until it finishes.
  const { copyRowIds: aiCopyRowTextIds, turnTextsById: aiTurnTextsById } = useMemo(
    () => collectAiCopyRows(items as TurnCopyItem[], isProcessing),
    [items, isProcessing]
  );

  const renderItem = (item: IProcessedItem, results?: React.ReactNode) => {
    const highlighted = matchesTargetMessage(item, highlightedMessageId);
    if ('type' in item && item.type === 'artifact') {
      return (
        <div
          key={item.id}
          id={`message-${getProcessedItemAnchorId(item)}`}
          data-conversation-artifact-kind={item.artifact.kind}
          data-testid={`conversation-artifact-${item.artifact.kind}`}
          className={`${rowWidthClass} min-w-0 message-item px-8px m-t-10px`}
          style={highlighted ? highlightStyle : undefined}
        >
          {item.artifact.kind === 'cron_trigger' ? (
            <MessageCronTrigger artifact={item.artifact} />
          ) : (
            <MessageSkillSuggest artifact={item.artifact} />
          )}
        </div>
      );
    }
    if ('type' in item && ['file_summary', 'tool_summary', 'question_history'].includes(item.type)) {
      const toolCount =
        creationRequest && item.type === 'tool_summary' ? summarizeToolMessages(item.messages).tools.length : 0;
      return (
        <div
          key={item.id}
          id={`message-${getProcessedItemAnchorId(item)}`}
          className={`${rowWidthClass} min-w-0 message-item px-8px m-t-10px ${item.type}`}
          style={highlighted ? highlightStyle : undefined}
        >
          {item.type === 'question_history' && <QuestionHistory history={item.history} canReply={item.canReply} />}
          {item.type === 'file_summary' &&
            (creationRequest ? (
              <CollapsibleNoise label={t('conversation.noiseCollapse.fileChanges', { count: item.diffs.length })}>
                <MessageFileChanges diffsChanges={item.diffs} />
              </CollapsibleNoise>
            ) : (
              <MessageFileChanges diffsChanges={item.diffs} />
            ))}
          {item.type === 'tool_summary' &&
            (toolCount > 0 ? (
              <CollapsibleNoise
                label={t('conversation.noiseCollapse.toolSteps', {
                  count: toolCount,
                })}
                forceOpen={hasRunningToolMessages(item.messages)}
              >
                <MessageToolGroupSummary messages={item.messages} embedded />
              </CollapsibleNoise>
            ) : (
              <MessageToolGroupSummary messages={item.messages}></MessageToolGroupSummary>
            ))}
        </div>
      );
    }
    const original = item as TMessage;
    let message = original;
    if (original.type === 'text' && original.position === 'left') {
      const content = stripH3PlayerMarkup(original.content.content, h3KnownJobs);
      if (content !== original.content.content) message = { ...original, content: { ...original.content, content } };
    }
    // User messages keep their own copy row; AI text only shows it at the turn end.
    const showCopyRow = message.position !== 'left' || message.type !== 'text' || aiCopyRowTextIds.has(message.id);
    return (
      <MessageItem
        message={message}
        key={message.id}
        highlighted={highlighted}
        rowWidthClass={rowWidthClass}
        showCopyRow={showCopyRow}
        isLastMessage={message.id === lastMessageId}
        hasForkAnchor={forkAnchoredIds.has(message.id)}
        turnTexts={aiTurnTextsById.get(message.id)}
        generatedImagePaths={generatedImages.get(message.id)}
        results={results}
        recoveryAction={managedRecovery?.tipId === message.id ? managedRecovery.action : undefined}
      ></MessageItem>
    );
  };

  const renderRow = (item: IProcessedItem, index: number) => {
    const id = item.id;
    const conversationId = conversationContext?.conversation_id;
    const hasMedia =
      h3ResultGroups.has(id) ||
      cloudVideoGroups.has(id) ||
      comfyGenerationGroups.has(id) ||
      generatedImageGroups.has(id);
    const hasResults = hasMedia || creationResultGroups.has(id) || (!installation && comfyResultGroups.has(id));
    const results = hasResults && (
      <>
        {generatedImageGroups.get(id)?.map((path) => (
          <GeneratedImageResult key={path} path={path} />
        ))}
        {h3ResultGroups.has(id) && <H3ToolResults messages={[]} jobIds={h3ResultGroups.get(id)} />}
        {conversationId &&
          creationResultGroups
            .get(id)
            ?.map((operationId) => (
              <CreationInstallResult key={operationId} id={operationId} conversationId={conversationId} />
            ))}
        {!installation &&
          conversationId &&
          comfyResultGroups
            .get(id)
            ?.map((operationId) => (
              <ComfyOperationResult key={operationId} id={operationId} conversationId={conversationId} compact />
            ))}
        {conversationId &&
          cloudVideoGroups
            .get(id)
            ?.map((jobId) => <CloudVideoResult key={jobId} id={jobId} conversationId={conversationId} />)}
        {conversationId &&
          comfyGenerationGroups
            .get(id)
            ?.map((jobId) => <ComfyGenerationResult key={jobId} id={jobId} conversationId={conversationId} />)}
      </>
    );
    const inReply =
      hasMedia && item.type === 'text' && item.position === 'left' && Boolean(item.content.content?.trim());
    return (
      <React.Fragment key={getProcessedItemAnchorId(item) || index}>
        {renderItem(item, inReply ? results : undefined)}
        {!inReply && results && <div className={rowWidthClass + ' min-w-0 px-8px'}>{results}</div>}
      </React.Fragment>
    );
  };

  return (
    <RenderedMediaProvider workspace={conversationContext?.workspace}>{items.map(renderRow)}</RenderedMediaProvider>
  );
});

export default MessageList;
