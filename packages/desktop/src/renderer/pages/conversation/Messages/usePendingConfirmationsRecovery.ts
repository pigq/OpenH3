/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { ipcBridge } from '@/common';
import type { IConfirmation, IMessageAsk, IMessagePermission, TMessage } from '@/common/chat/chatLib';
import { useEffect, useMemo } from 'react';
import { managedQuestions, type ManagedQuestions } from '../platforms/aionrs/managedQuestions';
import { useUpdateMessageList } from './hooks';

export const pendingConfirmationMsgId = (confirmationId: string) => `confirmation:${confirmationId}`;

export function buildPendingConfirmationMessage(
  conversation_id: string,
  confirmation: IConfirmation<unknown>
): IMessagePermission | IMessageAsk {
  // A pending AskUserQuestion carries its questions[] payload — rebuild the
  // REAL question card (title/multi-question/multiSelect/Other), answered via
  // the ask confirm contract keyed on call_id = request_id. Without this the
  // recovery degraded to a title-less permission card that could only show
  // flattened labels (user report, 2026-08-05).
  if (Array.isArray(confirmation.questions) && confirmation.questions.length > 0) {
    return {
      id: pendingConfirmationMsgId(confirmation.id),
      msg_id: pendingConfirmationMsgId(confirmation.id),
      type: 'ask',
      position: 'left',
      conversation_id,
      created_at: Date.now(),
      content: {
        session_id: conversation_id,
        request_id: confirmation.call_id,
        questions: confirmation.questions,
      },
    };
  }
  return {
    id: pendingConfirmationMsgId(confirmation.id),
    msg_id: pendingConfirmationMsgId(confirmation.id),
    type: 'permission',
    position: 'left',
    conversation_id,
    created_at: Date.now(),
    content: confirmation,
  };
}

export function hasPermissionMessageForCallId(list: TMessage[], callId: string): boolean {
  return list.some(
    (message) =>
      (message.type === 'permission' && message.content?.call_id === callId) ||
      (message.type === 'acp_permission' && message.content?.tool_call?.tool_call_id === callId) ||
      (message.type === 'ask' && message.content?.request_id === callId)
  );
}

export function removePermissionMessage(list: TMessage[], target: { id?: string; call_id?: string }): TMessage[] {
  return list.filter((message) => {
    if (message.type === 'ask') {
      // A recovered ask is keyed by request_id (== call_id == confirmation id).
      if (target.id && message.content.request_id === target.id) return false;
      if (target.call_id && message.content.request_id === target.call_id) return false;
      return true;
    }
    if (message.type === 'acp_permission') {
      const callId = message.content?.tool_call?.tool_call_id;
      return !(callId && (callId === target.id || callId === target.call_id));
    }
    if (message.type !== 'permission') return true;
    if (target.id && message.content.id === target.id) return false;
    if (target.call_id && message.content.call_id === target.call_id) return false;
    return true;
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function createRecovery(
  conversation_id: string,
  updateMessageList: ReturnType<typeof useUpdateMessageList>,
  native: boolean
) {
  let active = false;
  let revision = 0;
  const resolvedIds = new Set<string>();
  const closedTurns = new Set<string>();
  const pending = new Map<string, { turnId?: string }>();

  const resolve = (requestId: string) => {
    if (!active || resolvedIds.has(requestId)) return;
    resolvedIds.add(requestId);
    if (!pending.delete(requestId)) return;
    updateMessageList((list) =>
      list.filter(
        (item) =>
          item.conversation_id !== conversation_id || item.type !== 'ask' || item.content.request_id !== requestId
      )
    );
  };

  const receive = (message: IMessageAsk, turnId?: string) => {
    const requestId = message.content?.request_id;
    if (
      !active ||
      message.conversation_id !== conversation_id ||
      message.content?.session_id !== conversation_id ||
      typeof requestId !== 'string' ||
      !requestId ||
      resolvedIds.has(requestId)
    )
      return;
    if (turnId && closedTurns.has(turnId)) return;
    const questions = managedQuestions(message.content.questions);
    if (!questions) return;
    const previous = pending.get(requestId);
    pending.set(requestId, { turnId: turnId ?? previous?.turnId });
    if (previous) return;
    // One turn can have multiple questions sharing a stream msg_id. A request has
    // the same identity whether its first observation is the WS frame or the list.
    const id = pendingConfirmationMsgId(requestId);
    const row: IMessageAsk = { ...message, id, msg_id: id, content: { ...message.content, questions } };
    updateMessageList((list) => {
      const sameRequest = (item: TMessage) =>
        item.type === 'ask' && item.conversation_id === conversation_id && item.content.request_id === requestId;
      return list.some(sameRequest) ? list.filter((item) => !sameRequest(item)).concat(row) : list.concat(row);
    });
  };

  const endTurn = (turnId?: string) => {
    if (!active || (turnId && closedTurns.has(turnId))) return;
    if (turnId) closedTurns.add(turnId);
    // A list started before a terminal event must not restore calls from that turn.
    revision++;
    for (const [id, entry] of pending) {
      if (!turnId || !entry.turnId || entry.turnId === turnId) resolve(id);
    }
  };

  const refresh = () => {
    if (!active) return;
    const version = ++revision;
    const before = new Map(pending);
    void ipcBridge.conversation.confirmation.list
      .invoke({ conversation_id })
      .then((confirmations) => {
        if (!active || version !== revision) return;
        const permissions: IConfirmation<unknown>[] = [];
        for (const confirmation of confirmations ?? []) {
          if (resolvedIds.has(confirmation.id)) continue;
          if (native && (confirmation.questions != null || confirmation.title === 'AskUser')) {
            const message = buildPendingConfirmationMessage(conversation_id, confirmation);
            if (message.type === 'ask') receive(message);
            continue;
          }
          permissions.push(confirmation);
        }
        // Only retire a card that existed before this snapshot and wasn't
        // observed again while the HTTP request was in flight.
        for (const [id, entry] of before) {
          if (pending.get(id) === entry) resolve(id);
        }
        if (!permissions.length) return;
        updateMessageList((list) => {
          let next = list;
          for (const confirmation of permissions) {
            if (resolvedIds.has(confirmation.id)) continue;
            if (hasPermissionMessageForCallId(next, confirmation.call_id)) continue;
            next = next.concat(buildPendingConfirmationMessage(conversation_id, confirmation));
          }
          return next;
        });
      })
      .catch((error) => {
        console.warn('[pending-confirmations] failed to recover pending confirmations', {
          conversation_id,
          error: errorMessage(error),
        });
      });
  };

  const questions: ManagedQuestions = {
    receive,
    resolve,
    endTurn,
    refresh,
    isPending: (id) => active && pending.has(id),
  };

  const listen = () => {
    if (!conversation_id) return;
    active = true;
    const off = ipcBridge.conversation.confirmation.remove.on((event) => {
      if (event.conversation_id !== conversation_id) return;
      if (native && (pending.has(event.id) || resolvedIds.has(event.id))) {
        resolve(event.id);
        return;
      }
      resolvedIds.add(event.id);
      updateMessageList((list) => removePermissionMessage(list, { id: event.id, call_id: event.id }));
    });
    const offReconnect = native ? ipcBridge.realtime.reconnected.on(refresh) : undefined;
    const offCompleted = native
      ? ipcBridge.conversation.turnCompleted.on((event) => {
          if (event.session_id === conversation_id) endTurn(event.turn_id);
        })
      : undefined;
    refresh();
    return () => {
      active = false;
      revision++;
      off();
      offReconnect?.();
      offCompleted?.();
    };
  };
  return { listen, questions: native ? questions : null };
}

/** Recover pending cards and, for Aionrs, keep live questions tied to their engine turn. */
export function usePendingConfirmationsRecovery(conversation_id: string, platform?: 'aionrs') {
  const updateMessageList = useUpdateMessageList();
  const recovery = useMemo(
    () => createRecovery(conversation_id, updateMessageList, platform === 'aionrs'),
    [conversation_id, updateMessageList, platform]
  );
  useEffect(recovery.listen, [recovery]);
  return recovery.questions;
}
