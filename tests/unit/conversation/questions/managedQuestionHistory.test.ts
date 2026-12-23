/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { IMessageToolCall } from '@/common/chat/chatLib';
import { projectWorkProgress } from '@/renderer/pages/conversation/PlanBar/workProgress';
import {
  managedQuestionHistory,
  managedQuestions,
} from '@/renderer/pages/conversation/platforms/aionrs/managedQuestions';

const questions = [{ question: 'Location?', options: [{ label: 'Studio' }] }];
const row = (fields: Record<string, unknown>): IMessageToolCall => ({
  id: 'question',
  conversation_id: 'conv',
  type: 'tool_call',
  position: 'left',
  content: { name: 'AskUser', call_id: 'ask_one', args: { questions }, ...fields },
});
const output = (response: object) =>
  JSON.stringify({ source: 'AskUser', responses: [{ question: 'Location?', ...response }] });

describe('managed question history', () => {
  it('recognizes saved replies and explicit dismissals without replaying a request', () => {
    const answered = row({ status: 'completed', output: output({ answer: 'Harbor' }) });
    const dismissed = row({ status: 'canceled', output: output({ declined: true }) });
    expect(managedQuestionHistory(answered)).toEqual({ questions, answers: ['Harbor'] });
    expect(managedQuestionHistory(dismissed)).toEqual({ questions, declined: true });
  });

  it('does not infer an outstanding question from an ordinary stop, a failure or a truncated output', () => {
    for (const status of ['running', 'error', 'canceled'])
      expect(managedQuestionHistory(row({ status }))).toBeUndefined();
    expect(managedQuestionHistory(row({ status: 'completed', output: 'not json' }))).toBeUndefined();
    expect(
      managedQuestionHistory(row({ status: 'completed', output: '{"source":', _compact: { truncated: true } }))
    ).toEqual({ questions });
    expect(
      managedQuestionHistory(row({ status: 'completed', output: output({ question: 'Different', answer: 'A' }) }))
    ).toBeUndefined();
  });

  it('keeps the engine-approved group size, rejects malformed payloads and normalizes missing option lists', () => {
    expect(managedQuestions([{ question: 'Name' }])).toEqual([{ question: 'Name', options: [] }]);
    expect(managedQuestions(Array.from({ length: 6 }, (_, index) => ({ question: String(index) })))).toHaveLength(6);
    for (const value of [[], null, [{}], [{ question: ' ' }], [{ question: 'Q', options: ['A'] }]]) {
      expect(managedQuestions(value)).toBeUndefined();
    }
  });

  it('excludes the synthetic call from both the progress list and its ordinary tool count', () => {
    const ordinary = row({ name: 'ReadFile', call_id: 'another', status: 'completed', args: {} });
    const snapshot = projectWorkProgress([ordinary, row({ status: 'running' })], {
      hydrated: true,
      isProcessing: true,
      pendingConfirmations: 1,
    });
    expect(snapshot.tasks).toEqual([]);
    expect(snapshot.pendingConfirmations).toBe(1);
  });
});
