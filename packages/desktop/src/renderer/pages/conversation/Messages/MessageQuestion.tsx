/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { conversation } from '@/common/adapter/ipcBridge';
import { isBackendHttpError } from '@/common/adapter/httpBridge';
import type { IAskQuestion, IMessageAsk } from '@/common/chat/chatLib';
import { Button, Card, Checkbox, Input, Radio } from '@arco-design/web-react';
import { CheckOne } from '@icon-park/react';
import React, { useCallback, useContext, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ManagedQuestionsContext, type ManagedQuestionHistory } from '../platforms/aionrs/managedQuestions';
// The permission panel's stylesheet supplies the shared card chrome; own.* adds
// the question-specific pieces (option rows with secondary description lines),
// built on the same tokens so the two cards read as siblings (user feedback,
// 2026-08-04: same style family, and long text must wrap instead of clipping).
import styles from './components/MessagePermission/PermissionRequestPanel.module.css';
import own from './MessageQuestion.module.css';

// Option values are strings, so a numeric sentinel cannot collide with a label.
const OTHER_VALUE = -1;
const MAX_ANSWER_LENGTH = 8192;

type MessageQuestionProps = {
  message: IMessageAsk;
};

type Draft = {
  /** selected option labels (multiSelect keeps several; single keeps one) */
  labels: string[];
  /** free text when the Other row is selected */
  other: string;
  otherSelected: boolean;
};

const emptyDraft = (): Draft => ({ labels: [], other: '', otherSelected: false });

/**
 * Structured question card (`ask` frame — claude AskUserQuestion).
 *
 * One submit answers EVERY question at once: claude silently DROPS unanswered
 * questions on an allow (it does not re-ask — live 2.1.178), so per-question
 * submission would be silent data loss. Submit stays disabled until every
 * question has an answer; dismiss sends an explicit decline (a deny on the
 * wire), never an empty allow.
 */
const MessageQuestion: React.FC<MessageQuestionProps> = React.memo(({ message }) => {
  const { t } = useTranslation();
  const managed = useContext(ManagedQuestionsContext);
  const content = message.content || ({} as IMessageAsk['content']);
  const questions = useMemo<IAskQuestion[]>(
    () => (Array.isArray(content.questions) ? content.questions : []),
    [content.questions]
  );
  const [drafts, setDrafts] = useState<Draft[]>(() => questions.map(emptyDraft));
  const [submitted, setSubmitted] = useState<'answered' | 'declined' | null>(null);
  const [submitting, setSubmitting] = useState<'answer' | 'decline' | null>(null);
  const [failed, setFailed] = useState(false);
  const inFlight = useRef(false);
  const disabled = submitted !== null || submitting !== null;

  const updateDraft = useCallback((index: number, patch: Partial<Draft>) => {
    setDrafts((prev) => prev.map((d, i) => (i === index ? { ...d, ...patch } : d)));
  }, []);

  const freeLengths = drafts.map((draft) => {
    const text = draft.otherSelected ? draft.other.trim() : '';
    // Only long inputs need Unicode scalar counting to match the server.
    return managed && text.length > MAX_ANSWER_LENGTH ? Array.from(text).length : text.length;
  });
  const allAnswered =
    questions.length > 0 &&
    drafts.every(
      (d, i) => d.labels.length > 0 || (freeLengths[i] > 0 && (!managed || freeLengths[i] <= MAX_ANSWER_LENGTH))
    );
  const requestId = content.request_id || message.id;

  const respond = async (decline: boolean) => {
    if (disabled || inFlight.current || (!decline && !allAnswered)) return;
    if (managed && !managed.isPending(requestId)) return;
    // claude keys its answers map by the question TEXT; a multi-select answer
    // is an array of labels (claude joins with ", "). Other-text rides as a
    // plain label — claude accepts arbitrary answer strings. Sent over the
    // DEDICATED ask channel, not the permission confirm endpoint.
    const answers = questions.map((q, i) => {
      const d = drafts[i];
      const labels = [...d.labels];
      if (d.otherSelected && d.other.trim()) labels.push(d.other.trim());
      return { question: q.question, labels };
    });
    inFlight.current = true;
    setSubmitting(decline ? 'decline' : 'answer');
    setFailed(false);
    try {
      await conversation.answerAsk.invoke({
        conversation_id: message.conversation_id,
        request_id: requestId,
        ...(decline ? { decline: true } : { answers }),
      });
      managed?.resolve(requestId);
      setSubmitted(decline ? 'declined' : 'answered');
    } catch (error) {
      if (managed && isBackendHttpError(error) && [404, 409, 410].includes(error.status)) {
        managed.resolve(requestId);
        return;
      }
      // A lost response may have reached the engine. Keep the draft and
      // re-check the pending list without ever replaying the submission.
      managed?.refresh();
      setFailed(true);
    } finally {
      inFlight.current = false;
      setSubmitting(null);
    }
  };

  if (!questions.length || (managed && !managed.isPending(requestId))) return null;

  return (
    <Card className={styles.card} bordered={false} data-testid='message-question'>
      <div className={styles.panel}>
        {questions.map((q, qi) => {
          const d = drafts[qi] ?? emptyDraft();
          // Wire spelling is multi_select (the ws relay snake_cases all keys).
          const multi = q.multiSelect === true || q.multi_select === true;
          const freeText = managed && !q.options.length;
          const tooLong = Boolean(managed && freeLengths[qi] > MAX_ANSWER_LENGTH);
          const input = (
            <Input
              className={freeText ? undefined : own.otherInput}
              aria-label={q.question}
              placeholder={t('messages.askOtherPlaceholder')}
              value={d.other}
              onChange={(other) => updateDraft(qi, { other, otherSelected: true })}
              disabled={disabled}
              status={tooLong ? 'error' : undefined}
              suffix={tooLong ? `${freeLengths[qi]} / ${MAX_ANSWER_LENGTH}` : undefined}
              data-testid={`message-question-other-input-${qi}`}
            />
          );
          return (
            <div key={qi} className={own.questionBlock} data-testid={`message-question-item-${qi}`}>
              {q.header ? <div className={own.header}>{q.header}</div> : null}
              <div className={own.question}>{q.question}</div>
              {freeText ? (
                input
              ) : multi ? (
                <Checkbox.Group
                  className={own.optionList}
                  value={d.labels}
                  onChange={(labels) => updateDraft(qi, { labels: labels as string[] })}
                  disabled={disabled}
                >
                  {q.options.map((opt) => (
                    <Checkbox
                      key={opt.label}
                      className={own.optionRow}
                      value={opt.label}
                      data-testid={`message-question-option-${qi}-${opt.label}`}
                    >
                      <span className={own.optionText}>
                        <span className={own.optionLabel}>{opt.label}</span>
                        {opt.description ? <span className={own.optionDesc}>{opt.description}</span> : null}
                      </span>
                    </Checkbox>
                  ))}
                </Checkbox.Group>
              ) : (
                <Radio.Group
                  className={own.optionList}
                  value={d.otherSelected ? OTHER_VALUE : d.labels[0]}
                  onChange={(value) =>
                    value === OTHER_VALUE
                      ? updateDraft(qi, { labels: [], otherSelected: true })
                      : updateDraft(qi, { labels: [value], otherSelected: false })
                  }
                  disabled={disabled}
                >
                  {q.options.map((opt) => (
                    <Radio
                      key={opt.label}
                      className={own.optionRow}
                      value={opt.label}
                      data-testid={`message-question-option-${qi}-${opt.label}`}
                    >
                      <span className={own.optionText}>
                        <span className={own.optionLabel}>{opt.label}</span>
                        {opt.description ? <span className={own.optionDesc}>{opt.description}</span> : null}
                      </span>
                    </Radio>
                  ))}
                  <Radio
                    className={own.optionRow}
                    value={OTHER_VALUE}
                    data-testid={`message-question-option-${qi}-other`}
                  >
                    <span className={own.optionText}>
                      <span className={own.optionLabel}>{t('messages.askOther')}</span>
                    </span>
                  </Radio>
                  {d.otherSelected ? input : null}
                </Radio.Group>
              )}
            </div>
          );
        })}
        {failed && (
          <div role='alert' className={`${styles.feedback} ${styles.error}`}>
            {t('messages.permissionResponseFailed')}
          </div>
        )}
        {submitted === null ? (
          // Plain Arco buttons on purpose: styles.optionButton resets the button
          // chrome to a transparent full-width list row (for permission option
          // lists), which turned the primary submit into white-on-white.
          <div className={own.actions}>
            <Button
              type='primary'
              size='small'
              disabled={disabled || !allAnswered}
              loading={submitting === 'answer'}
              onClick={() => void respond(false)}
              data-testid='message-question-submit'
            >
              {t('messages.askSubmit')}
            </Button>
            <Button
              size='small'
              disabled={disabled}
              loading={submitting === 'decline'}
              onClick={() => void respond(true)}
              data-testid='message-question-decline'
            >
              {t('messages.askDecline')}
            </Button>
          </div>
        ) : (
          <div
            className={`${styles.feedback} ${styles.success}`}
            role='status'
            aria-live='polite'
            data-testid='message-question-status'
          >
            <CheckOne theme='outline' size='16' aria-hidden='true' />
            <span>{submitted === 'answered' ? t('messages.askAnswered') : t('messages.askDeclined')}</span>
          </div>
        )}
      </div>
    </Card>
  );
});

export default MessageQuestion;

/** A transcript entry has no request ID or interaction handlers, even after a reload. */
export function QuestionHistory({ history, canReply }: { history: ManagedQuestionHistory; canReply: boolean }) {
  const { t } = useTranslation();
  return (
    <Card className={styles.card} bordered={false} data-testid='message-question-history'>
      <div className={styles.panel}>
        {history.questions.map(({ question, options }, i) => (
          <div key={question}>
            <div className={own.question}>{question}</div>
            {history.answers ? (
              <div className={`${own.optionLabel} whitespace-pre-wrap`}>{history.answers[i]}</div>
            ) : !history.declined && options.length > 0 ? (
              <ul className={`${own.optionDesc} m-0 ps-16px`}>
                {options.map(({ label }) => (
                  <li key={label}>{label}</li>
                ))}
              </ul>
            ) : null}
          </div>
        ))}
        {history.declined ? (
          <div className={own.optionDesc}>{t('messages.askDeclined')}</div>
        ) : history.interrupted && canReply ? (
          <div className={own.optionDesc}>{t('messages.askInterrupted')}</div>
        ) : null}
      </div>
    </Card>
  );
}
