/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import type { IAskQuestion, IMessageAsk, IMessageToolCall, TMessage } from '@/common/chat/chatLib';
import { createContext } from 'react';

export type ManagedQuestions = {
  receive: (message: IMessageAsk, turnId?: string) => void;
  isPending: (requestId: string) => boolean;
  resolve: (requestId: string) => void;
  endTurn: (turnId?: string) => void;
  refresh: () => void;
};

/** Only Aionrs mounts this context. Other backends own their question lifecycles. */
export const ManagedQuestionsContext = createContext<ManagedQuestions | null>(null);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Only the engine's synthetic question calls use this request ID namespace. */
export const isManagedQuestionTool = (row: TMessage) =>
  row.type === 'tool_call' &&
  row.content?.name === 'AskUser' &&
  typeof row.content.call_id === 'string' &&
  row.content.call_id.startsWith('ask_');

/** Keep only the native single-choice contract. A missing option list means free text. */
export function managedQuestions(value: unknown): IAskQuestion[] | undefined {
  if (!Array.isArray(value) || !value.length || value.length > 6) return;
  const questions: IAskQuestion[] = [];
  for (const item of value) {
    if (!isRecord(item) || typeof item.question !== 'string' || !item.question.trim()) return;
    const options: IAskQuestion['options'] = [];
    if (item.options !== undefined) {
      if (!Array.isArray(item.options)) return;
      for (const option of item.options) {
        if (!isRecord(option) || typeof option.label !== 'string' || !option.label.trim()) return;
        options.push({ label: option.label });
      }
    }
    questions.push({ question: item.question, options });
  }
  return questions;
}

export type ManagedQuestionHistory = {
  questions: IAskQuestion[];
  answers?: string[];
  declined?: boolean;
  interrupted?: boolean;
};

/** The synthetic tool row is history only. It never authorizes an answer. */
export function managedQuestionHistory(message: IMessageToolCall): ManagedQuestionHistory | undefined {
  const data: unknown = message.content;
  if (!isRecord(data)) return;
  const input = isRecord(data.input) ? data.input : data.args;
  const questions = isRecord(input) ? managedQuestions(input.questions) : undefined;
  if (!questions) return;
  const marker = data._openh3_restart_recovery;
  if (data.status === 'canceled' && isRecord(marker) && typeof marker.at_ms === 'number') {
    return { questions, interrupted: true };
  }
  if ((data.status !== 'completed' && data.status !== 'canceled') || typeof data.output !== 'string') return;
  try {
    const output: unknown = JSON.parse(data.output);
    if (!isRecord(output) || output.source !== 'AskUser' || !Array.isArray(output.responses)) return;
    const responses: unknown[] = output.responses;
    if (responses.length !== questions.length) return;
    const answers: string[] = [];
    for (const [index, item] of responses.entries()) {
      if (!isRecord(item) || item.question !== questions[index].question) return;
      if (item.declined === true) continue;
      if (typeof item.answer !== 'string' || !item.answer.trim()) return;
      answers.push(item.answer);
    }
    if (!answers.length && data.status === 'canceled') return { questions, declined: true };
    if (answers.length === questions.length && data.status === 'completed') return { questions, answers };
  } catch {
    // A truncated compact-history result cannot establish what the user answered.
    if (isRecord(data._compact) && data._compact.truncated === true) return { questions };
  }
  return undefined;
}
