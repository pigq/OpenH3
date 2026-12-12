import { ipcBridge } from '@/common';
import type { TProviderWithModel } from '@/common/config/storage';
import { OPENH3_FILES_MARKER, OPENH3_SESSIONS_MARKER } from '@/common/config/constants';
import {
  isRetryableManagedTip,
  type ManagedRecoveryAction,
} from '@/renderer/pages/conversation/Messages/components/MessageTips';
import { useMessageList, useMessagePaginationState } from '@/renderer/pages/conversation/Messages/hooks';
import { getConversationRuntimeViewSnapshot } from '@/renderer/pages/conversation/runtime/conversationRuntimeViewStore';
import { useConversationRuntimeView } from '@/renderer/pages/conversation/runtime/useConversationRuntimeView';
import { emitter } from '@/renderer/utils/emitter';
import { Message } from '@arco-design/web-react';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { CreationRequest } from '@/common/chat/document/creation/creation';
import {
  creationSelectionKey,
  getComfySelectionVersion,
  isComfySelectionPending,
  useComfySelectionPending,
  useComfySelectionVersion,
  type CreationRetrySnapshot,
} from '@/renderer/pages/conversation/runtime/Creation/useComfySelectionPending';
import type { ConversationCommandQueueItem } from '../useConversationCommandQueue';

export type AcceptedUserSend = Pick<ConversationCommandQueueItem, 'input' | 'files' | 'sessions'> & {
  conversationId: string;
  userMessageId: string;
  /** Exact request context retained only for this mounted conversation. */
  agent_context?: string;
  creationSnapshot: CreationRetrySnapshot;
};

type ManagedTurnRecovery = {
  setAcceptedSend: (send: AcceptedUserSend) => void;
  supersededTipIds?: ReadonlySet<string>;
  draft?: { text: string };
  recovery?: { tipId: string; action: ManagedRecoveryAction };
};

export const useManagedTurnRecovery = (
  conversationId: string,
  selectedModel: TProviderWithModel | undefined,
  enabled: boolean,
  creationRequest?: CreationRequest
): ManagedTurnRecovery => {
  const { t } = useTranslation();
  const messages = useMessageList();
  const pagination = useMessagePaginationState();
  const runtime = useConversationRuntimeView(conversationId);
  const selectionPending = useComfySelectionPending(conversationId);
  const selectionVersion = useComfySelectionVersion(conversationId);
  const selectionKey = creationSelectionKey(creationRequest);
  const selectionRef = useRef(selectionKey);
  selectionRef.current = selectionKey;
  const [acceptedSend, setAcceptedSend] = useState<AcceptedUserSend>();
  const [draft, setDraft] = useState<{ conversationId: string; text: string }>();
  const [superseded, setSuperseded] = useState<{ conversationId: string; ids: ReadonlySet<string> }>();
  const pendingRef = useRef(false);
  const [pending, setPending] = useState(false);
  const supersededTipIds = superseded?.conversationId === conversationId ? superseded.ids : undefined;
  const shared = {
    setAcceptedSend,
    supersededTipIds,
    draft: draft?.conversationId === conversationId ? draft : undefined,
  };

  if (!enabled || pagination.hasMoreAfter || pagination.isLoadingAnchor) return shared;

  // Later user/assistant text or a newer error makes this failure historical.
  const latest = messages.findLast(
    (message) =>
      !message.hidden && (message.type === 'text' || (message.type === 'tips' && message.content.type === 'error'))
  );
  if (latest?.type !== 'tips' || supersededTipIds?.has(latest.id) || !isRetryableManagedTip(latest)) return shared;
  const source = latest.model_source;
  if (
    source?.kind !== 'cloud_account' ||
    source.provider_id !== selectedModel?.id ||
    source.model !== selectedModel.use_model
  )
    return shared;

  const userMessage = messages.findLast(
    (message) => !message.hidden && message.type === 'text' && message.position === 'right'
  );
  if (userMessage?.type !== 'text' || userMessage.content.cronMeta) return shared;
  const original =
    acceptedSend?.conversationId === conversationId &&
    acceptedSend.userMessageId === (userMessage.msg_id ?? userMessage.id)
      ? acceptedSend
      : undefined;
  const storedText = userMessage.content.content;
  const storedLines = storedText.split(/\r?\n/);
  const contextStart = storedLines.findIndex((line) => {
    const marker = line.trim();
    return marker === OPENH3_FILES_MARKER || marker === OPENH3_SESSIONS_MARKER;
  });
  // History contains the visible prompt, not necessarily its original hidden
  // context. Only the exact accepted send can be resubmitted automatically.
  const matchesSelection = () =>
    original?.creationSnapshot?.key === selectionRef.current &&
    original.creationSnapshot.changeVersion === getComfySelectionVersion(conversationId);
  const prefill =
    !original ||
    original.creationSnapshot?.key !== selectionKey ||
    original.creationSnapshot?.changeVersion !== selectionVersion;
  const input =
    original?.input ?? (contextStart >= 0 ? storedLines.slice(0, contextStart).join('\n').trimEnd() : storedText);
  if (!input.trim()) return shared;

  const resend = async () => {
    const current = getConversationRuntimeViewSnapshot(conversationId);
    if (
      pendingRef.current ||
      isComfySelectionPending(conversationId) ||
      !current.hydrated ||
      current.isProcessing ||
      !current.canSendMessage
    )
      return;
    if (!matchesSelection()) {
      setDraft({ conversationId, text: input });
      return;
    }
    pendingRef.current = true;
    setPending(true);
    runtime.markSendStarted();
    try {
      const result = await ipcBridge.conversation.sendMessage.invoke({
        conversation_id: conversationId,
        input,
        files: original?.files,
        sessions: original?.sessions,
        ...(original?.agent_context ? { agent_context: original.agent_context } : {}),
        hidden: true,
      });
      runtime.markSendAccepted(result.turn_id, result.runtime, result.msg_id);
      setSuperseded({ conversationId, ids: new Set([...(supersededTipIds ?? []), latest.id]) });
      emitter.emit('chat.history.refresh');
      if (original?.files.length) emitter.emit('aionrs.workspace.refresh');
    } catch {
      const reason = t('conversation.agentError.managedRecovery.sendFailed');
      runtime.markSendFailed({ kind: 'ordinary', reason });
      Message.error(reason);
    } finally {
      pendingRef.current = false;
      setPending(false);
    }
  };

  const action: ManagedRecoveryAction = {
    kind: prefill ? 'prefill' : 'resend',
    disabled: pending || selectionPending || !runtime.hydrated || runtime.isProcessing || !runtime.canSendMessage,
    loading: !prefill && (pending || runtime.isProcessing),
    onClick: prefill
      ? () => {
          if (!isComfySelectionPending(conversationId)) setDraft({ conversationId, text: input });
        }
      : () => void resend(),
  };
  return { ...shared, recovery: { tipId: latest.id, action } };
};
