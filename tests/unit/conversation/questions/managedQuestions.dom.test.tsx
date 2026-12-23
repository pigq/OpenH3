/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BackendHttpError } from '@/common/adapter/httpBridge';
import type { IResponseMessage } from '@/common/adapter/ipcBridge';
import type { IAskQuestion, IMessageAsk, TMessage } from '@/common/chat/chatLib';
import MessageQuestion from '@/renderer/pages/conversation/Messages/MessageQuestion';
import { MessageListProvider, useMessageList } from '@/renderer/pages/conversation/Messages/hooks';
import { usePendingConfirmationsRecovery } from '@/renderer/pages/conversation/Messages/usePendingConfirmationsRecovery';
import { ManagedQuestionsContext } from '@/renderer/pages/conversation/platforms/aionrs/managedQuestions';
import { useAionrsMessage } from '@/renderer/pages/conversation/platforms/aionrs/useAionrsMessage';

function event<T>() {
  const listeners = new Set<(value: T) => void>();
  return {
    on(listener: (value: T) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit(value: T) {
      for (const listener of listeners) listener(value);
    },
  };
}

const bridge = vi.hoisted(() => ({
  list: vi.fn(),
  answer: vi.fn(),
  permission: vi.fn(),
  stream: event<IResponseMessage>(),
  complete: event<{ session_id: string; turn_id: string }>(),
  remove: event<{ conversation_id: string; id: string }>(),
  reconnect: event<void>(),
}));
vi.mock('@/common/adapter/ipcBridge', () => ({
  conversation: {
    responseStream: bridge.stream,
    turnCompleted: bridge.complete,
    answerAsk: { invoke: bridge.answer },
    confirmMessage: { invoke: bridge.permission },
    confirmation: {
      remove: bridge.remove,
      list: { invoke: bridge.list },
      confirm: { invoke: bridge.permission },
    },
  },
  realtime: { reconnected: bridge.reconnect },
}));
vi.mock('@/renderer/pages/conversation/runtime/useConversationRuntimeView', () => ({
  logStreamTerminalObserved: vi.fn(),
}));
vi.mock('@/renderer/pages/conversation/utils/conversationCache', () => ({
  getConversationOrNull: async () => ({ runtime: { is_processing: true } }),
}));
vi.mock('@/renderer/pages/conversation/platforms/aionrs/localCronCommands', () => ({
  processLocalCronResponse: async () => ({ systemResponses: [] }),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const conversation_id = 'native';
const turn = { conversation_id, turn_id: 'turn', msg_id: 'segment' };
const prompt = { question: 'Where?', options: [] };
const card = (id = 'ask_one', questions: IAskQuestion[] = [prompt]) => ({
  id,
  call_id: id,
  title: 'AskUser',
  description: '',
  questions,
  options: [],
});
const ask = (id = 'ask_one', questions: IAskQuestion[] = [prompt]) => ({
  ...turn,
  type: 'ask',
  data: { session_id: conversation_id, request_id: id, questions },
});

function Stream() {
  useAionrsMessage(conversation_id);
  const messages = useMessageList();
  return (
    <>
      {messages.map((message) =>
        message.type === 'ask' ? (
          <MessageQuestion key={message.id} message={message} />
        ) : message.type === 'text' ? (
          <span key={message.id}>{message.content.content}</span>
        ) : message.type === 'permission' ? (
          <span key={message.id}>permission</span>
        ) : null
      )}
    </>
  );
}

function Session() {
  const questions = usePendingConfirmationsRecovery(conversation_id, 'aionrs');
  return (
    <ManagedQuestionsContext.Provider value={questions}>
      <Stream />
    </ManagedQuestionsContext.Provider>
  );
}

async function open(messages: TMessage[] = []) {
  await act(async () => {
    render(
      <MessageListProvider value={messages}>
        <Session />
      </MessageListProvider>
    );
  });
}

const submit = () => screen.getByTestId('message-question-submit');
const decline = () => screen.getByTestId('message-question-decline');
const type = (i: number, value: string) =>
  fireEvent.change(screen.getByTestId(`message-question-other-input-${i}`), { target: { value } });

describe('native question lifecycle', () => {
  beforeEach(() => {
    bridge.list.mockReset().mockResolvedValue([]);
    bridge.answer.mockReset().mockResolvedValue(undefined);
    bridge.permission.mockReset();
  });

  it('requires explicit answers to the whole group and sends exactly once while busy', async () => {
    const request = Promise.withResolvers<void>();
    bridge.answer.mockReturnValue(request.promise);
    await open();
    act(() =>
      bridge.stream.emit(
        ask('ask_one', [
          { question: 'Light?', options: [{ label: 'Day' }, { label: 'Night' }] },
          prompt,
          { question: 'Lens?', options: [{ label: 'Wide' }] },
        ])
      )
    );
    expect(screen.getAllByRole('radio').every((input) => !(input as HTMLInputElement).checked)).toBe(true);
    expect(submit()).toBeDisabled();
    fireEvent.click(screen.getByRole('radio', { name: 'Night' }));
    type(1, '   ');
    fireEvent.click(screen.getByTestId('message-question-option-2-other'));
    type(2, ' close up ');
    expect(submit()).toBeDisabled();
    type(1, 'Tokyo');
    expect(bridge.answer).not.toHaveBeenCalled();
    fireEvent.click(submit());
    expect(submit()).toBeDisabled();
    expect(decline()).toBeDisabled();
    expect(screen.getByRole('textbox', { name: 'Where?' })).toBeDisabled();
    fireEvent.click(decline());
    fireEvent.click(submit());
    expect(bridge.answer).toHaveBeenCalledTimes(1);
    expect(bridge.answer).toHaveBeenCalledWith({
      conversation_id,
      request_id: 'ask_one',
      answers: [
        { question: 'Light?', labels: ['Night'] },
        { question: 'Where?', labels: ['Tokyo'] },
        { question: 'Lens?', labels: ['close up'] },
      ],
    });
    expect(bridge.permission).not.toHaveBeenCalled();
    await act(async () => request.resolve());
    expect(screen.queryByTestId('message-question')).toBeNull();
    act(() => bridge.stream.emit(ask()));
    expect(screen.queryByTestId('message-question')).toBeNull();
  });

  it('preserves a draft across reconnect and deduplicates WS against a pending snapshot in either order', async () => {
    const initial = Promise.withResolvers<unknown[]>();
    bridge.list
      .mockReturnValueOnce(initial.promise)
      .mockResolvedValue([card(), card('ask_two', [{ ...prompt, question: 'When?' }])]);
    await open();
    act(() => bridge.stream.emit(ask()));
    type(0, 'Osaka');
    await act(async () => initial.resolve([card()]));
    expect(screen.getAllByTestId('message-question')).toHaveLength(1);
    await act(async () => bridge.reconnect.emit());
    act(() => bridge.stream.emit(ask('ask_two', [{ ...prompt, question: 'When?' }])));
    expect(screen.getAllByTestId('message-question')).toHaveLength(2);
    expect(screen.getByRole('textbox', { name: 'Where?' })).toHaveValue('Osaka');
    bridge.list.mockResolvedValue([card()]);
    await act(async () => bridge.reconnect.emit());
    expect(screen.queryByText('When?')).toBeNull();
    expect(screen.getByRole('textbox', { name: 'Where?' })).toHaveValue('Osaka');
    act(() => bridge.remove.emit({ conversation_id, id: 'ask_one' }));
    expect(screen.queryByTestId('message-question')).toBeNull();
  });

  it('respects removal, fresh live cards and terminal events racing list requests', async () => {
    const first = Promise.withResolvers<unknown[]>();
    const second = Promise.withResolvers<unknown[]>();
    bridge.list.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    await open();
    act(() => {
      bridge.remove.emit({ conversation_id, id: 'ask_old' });
      bridge.stream.emit(ask('ask_recent'));
    });
    await act(async () => first.resolve([card('ask_old')]));
    expect(screen.getAllByTestId('message-question')).toHaveLength(1);
    act(() => {
      bridge.reconnect.emit();
      bridge.complete.emit({ session_id: conversation_id, turn_id: turn.turn_id });
    });
    await act(async () => second.resolve([card('ask_recent'), card('ask_unknown')]));
    act(() => bridge.stream.emit(ask('ask_delayed')));
    expect(screen.queryByTestId('message-question')).toBeNull();
    expect(bridge.answer).not.toHaveBeenCalled();
  });

  it('can explicitly dismiss a recovered card without submitting answers or touching permissions', async () => {
    bridge.list.mockResolvedValue([card(), { ...card('tool'), title: 'Write', questions: undefined }]);
    await open();
    expect(submit()).toBeDisabled();
    fireEvent.click(decline());
    await waitFor(() => expect(screen.queryByTestId('message-question')).toBeNull());
    expect(bridge.answer).toHaveBeenCalledWith({ conversation_id, request_id: 'ask_one', decline: true });
    expect(bridge.permission).not.toHaveBeenCalled();
    expect(screen.getByText('permission')).toBeInTheDocument();
  });

  it('rechecks a failed send, keeps the draft, and removes a conflict without automatic resubmission', async () => {
    bridge.list.mockResolvedValue([card()]);
    bridge.answer
      .mockRejectedValueOnce(new Error('offline'))
      .mockRejectedValueOnce(new BackendHttpError({ method: 'POST', path: '/answer', status: 409, body: null }));
    await open();
    type(0, 'rain');
    fireEvent.click(submit());
    expect(await screen.findByRole('alert')).toHaveTextContent('messages.permissionResponseFailed');
    expect(bridge.list).toHaveBeenCalledTimes(2);
    expect(bridge.answer).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('textbox')).toHaveValue('rain');
    fireEvent.click(submit());
    await waitFor(() => expect(screen.queryByTestId('message-question')).toBeNull());
    expect(bridge.answer).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['finish', {}],
    ['error', 'failed'],
    ['tips', { type: 'error', content: 'failed' }],
    ['tool_call', { name: 'AskUser', call_id: 'ask_one', status: 'canceled', args: {} }],
  ])('retires outstanding actions on %s while preserving other conversations', async (kind, data) => {
    await open();
    act(() => {
      bridge.stream.emit(ask());
      bridge.stream.emit({ ...turn, conversation_id: 'other', type: kind, data });
    });
    expect(screen.getByTestId('message-question')).toBeInTheDocument();
    act(() => bridge.stream.emit({ ...turn, type: kind, data }));
    expect(screen.queryByTestId('message-question')).toBeNull();
    expect(bridge.answer).not.toHaveBeenCalled();
  });

  it('keeps earlier assistant output and a question while a new text segment continues', async () => {
    await open();
    act(() => {
      bridge.stream.emit({ ...turn, type: 'content', data: 'First segment' });
      bridge.stream.emit({
        ...turn,
        type: 'tool_call',
        data: { name: 'AskUser', call_id: 'ask_one', status: 'running', args: {} },
      });
      bridge.stream.emit(ask());
      bridge.stream.emit({ ...turn, type: 'content', msg_id: 'segment-two', data: 'Second ' });
      bridge.stream.emit({ ...turn, type: 'content', msg_id: 'segment-two', data: 'segment' });
    });
    expect(await screen.findByText('Second segment')).toBeInTheDocument();
    expect(screen.getByText('First segment')).toBeInTheDocument();
    expect(screen.getByText('Where?')).toBeInTheDocument();
  });

  it('leaves stored ask rows inert without a live request', async () => {
    const stored: IMessageAsk = {
      type: 'ask',
      id: 'stale',
      conversation_id,
      content: { session_id: conversation_id, request_id: 'ask_dead', questions: [prompt] },
    };
    await open([stored]);
    expect(screen.queryByTestId('message-question')).toBeNull();
    expect(bridge.answer).not.toHaveBeenCalled();
  });

  it('accepts an exact option label even if it matches the old Other sentinel', async () => {
    await open();
    const label = '__aionui_other__';
    act(() => bridge.stream.emit(ask('ask_literal', [{ question: 'Name?', options: [{ label }] }])));
    fireEvent.click(screen.getByRole('radio', { name: label }));
    expect(screen.queryByRole('textbox')).toBeNull();
    fireEvent.click(submit());
    await waitFor(() => expect(screen.queryByTestId('message-question')).toBeNull());
    expect(bridge.answer).toHaveBeenCalledWith({
      conversation_id,
      request_id: 'ask_literal',
      answers: [{ question: 'Name?', labels: [label] }],
    });
  });

  it('checks the free-text limit using Unicode characters and rejects cross-session frames', async () => {
    await open();
    const frame = ask();
    act(() => bridge.stream.emit({ ...frame, data: { ...frame.data, session_id: 'another' } }));
    expect(screen.queryByTestId('message-question')).toBeNull();
    act(() => bridge.stream.emit(frame));
    type(0, '🌈'.repeat(8192));
    expect(submit()).toBeEnabled();
    type(0, '🌈'.repeat(8193));
    expect(submit()).toBeDisabled();
    expect(screen.getByText('8193 / 8192')).toBeInTheDocument();
    expect(bridge.answer).not.toHaveBeenCalled();
  });
});
