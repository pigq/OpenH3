//! Desktop-managed questions live for one engine turn. Only the dedicated
//! answer channel can resolve them. They never enter the approval manager.

use std::collections::HashSet;
use std::sync::{Arc, Mutex, MutexGuard};

use aion_agent::engine::UserInput;
use aion_protocol::events::ToolCategory;
use aion_tools::Tool;
use aion_types::tool::{JsonSchema, ToolResult};
use async_trait::async_trait;
use openh3_api_types::AskQuestionAnswer;
use openh3_common::{Confirmation, generate_prefixed_id};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::{Notify, broadcast};

use crate::error::AgentError;
use crate::protocol::events::{AgentStreamEvent, ToolCallEventData, ToolCallStatus};

const MAX_QUESTIONS: usize = 6;
const MAX_QUESTION: usize = 1024;
const MAX_OPTIONS: usize = 8;
const MAX_OPTION: usize = 256;
const MAX_ANSWER: usize = 8192;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    questions: Vec<Question>,
    wait: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Question {
    question: String,
    #[serde(default)]
    options: Vec<String>,
}

impl Request {
    fn parse(input: Value) -> Result<Self, &'static str> {
        const INVALID: &str = "Expected questions with question text and optional string options, and a boolean wait.";
        // Serde structs also accept positional sequences. Tool input must use
        // the named object fields advertised in the schema at both levels.
        if !input
            .get("questions")
            .and_then(Value::as_array)
            .is_some_and(|qs| qs.iter().all(Value::is_object))
        {
            return Err(INVALID);
        }
        let mut request: Self = serde_json::from_value(input).map_err(|_| INVALID)?;
        if request.questions.len() > MAX_QUESTIONS || (request.questions.is_empty() && !request.wait) {
            return Err("Group related questions together. Only use an empty list to wait for a pending reply.");
        }
        let mut prompts = Vec::new();
        for question in &mut request.questions {
            question.question = question.question.trim().to_owned();
            let text = question.question.as_str();
            if text.is_empty() || text.chars().count() > MAX_QUESTION || prompts.contains(&text) {
                return Err("Each question must have distinct, nonempty text within the length limit.");
            }
            prompts.push(text);
            if question.options.len() > MAX_OPTIONS {
                return Err("Too many options. Offer fewer choices or ask for free text.");
            }
            let mut choices = Vec::new();
            for option in &mut question.options {
                *option = option.trim().to_owned();
                if option.is_empty() || option.chars().count() > MAX_OPTION || choices.contains(&option.as_str()) {
                    return Err("Each option must have a distinct, nonempty label within the length limit.");
                }
                choices.push(option.as_str());
            }
        }
        Ok(request)
    }
}

struct Card {
    id: String,
    questions: Vec<Question>,
}

impl Card {
    fn payload(&self) -> Value {
        let questions = self.questions.iter().map(|q| {
            let options: Vec<_> = q.options.iter().map(|label| json!({"label": label})).collect();
            json!({"question": q.question, "options": options, "multiSelect": false})
        });
        Value::Array(questions.collect())
    }

    fn confirmation(&self) -> Confirmation {
        Confirmation {
            id: self.id.clone(),
            call_id: self.id.clone(),
            title: Some(Questions::NAME.into()),
            action: None,
            presentation: None,
            command_type: None,
            description: String::new(),
            options: Vec::new(),
            questions: Some(self.payload()),
        }
    }

    // Match against the exact displayed questions. Equal lengths plus one
    // match for each distinct prompt rules out missing, duplicate and extra keys.
    fn responses(&self, answers: Option<Vec<AskQuestionAnswer>>) -> Result<Vec<Value>, AgentError> {
        let Some(answers) = answers else {
            return Ok(self
                .questions
                .iter()
                .map(|q| json!({"question": q.question, "declined": true}))
                .collect());
        };
        let mismatch = || AgentError::bad_request("Answer every pending question exactly once");
        if answers.len() != self.questions.len() {
            return Err(mismatch());
        }
        self.questions
            .iter()
            .map(|q| {
                let answer = answers.iter().find(|a| a.question == q.question).ok_or_else(mismatch)?;
                let [label] = answer.labels.as_slice() else {
                    return Err(AgentError::bad_request(
                        "Choose one option or enter one answer per question",
                    ));
                };
                if label.trim().is_empty() || label.chars().count() > MAX_ANSWER {
                    return Err(AgentError::bad_request("Answer is empty or too long"));
                }
                Ok(json!({"question": q.question, "answer": label}))
            })
            .collect()
    }
}

fn human_input(responses: &[Value]) -> String {
    json!({"source": Questions::NAME, "responses": responses}).to_string()
}

#[derive(Default)]
struct Turn {
    pending: Vec<Card>,
    replies: Vec<Value>,
    resolved: HashSet<String>,
    wait: bool,
    // The engine owns a single consumer. A fresh signal also identifies the
    // turn so a late guard drop or waiter cannot affect a subsequent turn.
    signal: Arc<Notify>,
}

impl Turn {
    fn take_replies(&mut self) -> Option<String> {
        if self.replies.is_empty() {
            return None;
        }
        self.wait = false;
        Some(human_input(&std::mem::take(&mut self.replies)))
    }
}

pub(super) struct Questions {
    conversation_id: String,
    events: broadcast::Sender<AgentStreamEvent>,
    active: Mutex<Option<Turn>>,
}

#[must_use = "keep the guard for the whole interactive engine run"]
pub(super) struct QuestionTurn {
    questions: Arc<Questions>,
    signal: Arc<Notify>,
}

impl Drop for QuestionTurn {
    fn drop(&mut self) {
        self.questions.close(Some(&self.signal));
        self.signal.notify_waiters();
    }
}

impl Questions {
    pub(super) const NAME: &'static str = "AskUser";

    pub(super) fn new(conversation_id: String, events: broadcast::Sender<AgentStreamEvent>) -> Arc<Self> {
        Arc::new(Self {
            conversation_id,
            events,
            active: Mutex::new(None),
        })
    }

    pub(super) fn tool(self: &Arc<Self>) -> Box<dyn Tool> {
        Box::new(AskUser(self.clone()))
    }

    fn active(&self) -> MutexGuard<'_, Option<Turn>> {
        self.active.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    pub(super) fn start_turn(self: &Arc<Self>) -> QuestionTurn {
        let turn = Turn::default();
        let signal = turn.signal.clone();
        *self.active() = Some(turn);
        QuestionTurn {
            questions: self.clone(),
            signal,
        }
    }

    pub(super) fn cancel_pending(&self) {
        // The manager's biased Stop branch cancels the engine future. Don't
        // wake it here and race it into another provider request before Stop.
        self.close(None);
    }

    fn close(&self, signal: Option<&Arc<Notify>>) -> Option<Turn> {
        let mut active = self.active();
        if signal.is_some_and(|signal| active.as_ref().is_none_or(|turn| !Arc::ptr_eq(&turn.signal, signal))) {
            return None;
        }
        let mut turn = active.take()?;
        for card in turn.pending.drain(..) {
            self.emit_tool(&card, ToolCallStatus::Canceled, None);
        }
        Some(turn)
    }

    pub(super) fn confirmations(&self) -> Vec<Confirmation> {
        self.active()
            .iter()
            .flat_map(|turn| turn.pending.iter().map(Card::confirmation))
            .collect()
    }

    pub(super) fn is_pending(&self, id: &str) -> bool {
        self.active()
            .as_ref()
            .is_some_and(|turn| turn.pending.iter().any(|c| c.id == id))
    }

    fn emit_tool(&self, card: &Card, status: ToolCallStatus, output: Option<String>) {
        let args = json!({"questions":card.payload()});
        let _ = self.events.send(AgentStreamEvent::ToolCall(ToolCallEventData {
            call_id: card.id.clone(),
            name: Self::NAME.into(),
            args: args.clone(),
            input: Some(args),
            status,
            output,
            description: None,
            parent_call_id: None,
        }));
    }

    fn ask(&self, request: Request) -> Result<String, &'static str> {
        let mut active = self.active();
        let turn = active.as_mut().ok_or("No active interactive turn.")?;
        // Keep already visible choices stable. Repeated or overlapping tool
        // calls must not open a second card, including while a reply is queued.
        let mut questions = Vec::new();
        for q in request.questions {
            if let Some(displayed) = turn
                .pending
                .iter()
                .flat_map(|c| &c.questions)
                .find(|p| p.question == q.question)
            {
                if displayed.options != q.options {
                    return Err("This question already has different choices. Wait for the original answer.");
                }
            } else if !turn.resolved.contains(&q.question) {
                questions.push(q);
            }
        }
        let outstanding = turn.pending.iter().map(|c| c.questions.len()).sum::<usize>() + turn.replies.len();
        if outstanding + questions.len() > MAX_QUESTIONS {
            return Err("Too many outstanding questions. Wait for existing answers first.");
        }
        if !questions.is_empty() {
            let card = Card {
                id: generate_prefixed_id("ask"),
                questions,
            };
            self.emit_tool(&card, ToolCallStatus::Running, None);
            let event = AgentStreamEvent::Ask(json!({
                "session_id": self.conversation_id,
                "request_id": card.id,
                "questions": card.payload(),
            }));
            turn.pending.push(card);
            if self.events.send(event).is_err() {
                tracing::warn!(conversation_id = %self.conversation_id, "Pending question requires confirmation recovery");
            }
        } else if outstanding == 0 {
            return Err("No pending questions. Do not poll for replies.");
        } else if turn.replies.is_empty() {
            // A model asking again has run out of independent work. Reuse
            // the visible card and sleep after the rest of this batch.
            turn.wait = true;
        }
        turn.wait |= request.wait;
        let status = if turn.pending.is_empty() {
            "reply_queued"
        } else {
            "pending"
        };
        Ok(json!({"status":status,"wait":turn.wait}).to_string())
    }

    pub(super) fn answer_ask(
        &self,
        request_id: &str,
        answers: Option<Vec<AskQuestionAnswer>>,
    ) -> Result<(), AgentError> {
        let mut active = self.active();
        let stale = || AgentError::conflict("Question is no longer pending");
        let turn = active.as_mut().ok_or_else(stale)?;
        let index = turn.pending.iter().position(|c| c.id == request_id).ok_or_else(stale)?;
        let status = if answers.is_some() {
            ToolCallStatus::Completed
        } else {
            ToolCallStatus::Canceled
        };
        let responses = turn.pending[index].responses(answers)?;
        let card = turn.pending.remove(index);
        self.emit_tool(&card, status, Some(human_input(&responses)));
        turn.resolved.extend(card.questions.into_iter().map(|q| q.question));
        turn.replies.extend(responses);
        // An explicit wait or turn completion needs all outstanding cards.
        // Only the engine can open a new one, and it has already finished
        // dispatching sibling actions when it starts waiting.
        if turn.pending.is_empty() {
            turn.signal.notify_waiters();
        }
        Ok(())
    }
}

#[async_trait]
impl UserInput for Questions {
    fn cancel_pending(&self) {
        Questions::cancel_pending(self);
    }

    fn finish_interrupted(&self) -> Option<String> {
        self.close(None)?.take_replies()
    }

    async fn take_input(&self, finishing: bool) -> Option<String> {
        let (signal, changed) = {
            let mut active = self.active();
            let turn = active.as_mut()?;
            if turn.pending.is_empty() || !(finishing || turn.wait) {
                return turn.take_replies();
            }
            // Register before unlocking. notify_waiters wakes this future
            // even if a reply arrives before its first poll, without leaving
            // a permit that could release a later wait.
            (turn.signal.clone(), turn.signal.clone().notified_owned())
        };
        changed.await;
        self.active()
            .as_mut()
            .filter(|turn| Arc::ptr_eq(&turn.signal, &signal))?
            .take_replies()
    }
}

struct AskUser(Arc<Questions>);

#[async_trait]
impl Tool for AskUser {
    fn name(&self) -> &str {
        Questions::NAME
    }

    fn description(&self) -> &str {
        "Ask 1–3 related questions for consequential choices you cannot determine. Free text is always allowed. \
         Ask early with wait=false and continue authorized independent work. When blocked, use wait=true \
         to preserve progress and await all replies (questions=[] for existing requests). Replies and declines \
         arrive as user input. Never poll, repeat pending questions, assume consent, or ask for trivial \
         preferences, secrets or approvals. Answers grant no permissions."
    }

    fn input_schema(&self) -> JsonSchema {
        json!({
            "type":"object", "required":["questions","wait"], "additionalProperties":false,
            "properties":{
                "questions":{"type":"array","maxItems":MAX_QUESTIONS,"items":{
                    "type":"object", "required":["question"], "additionalProperties":false,
                    "properties":{
                        "question":{"type":"string","minLength":1,"maxLength":MAX_QUESTION},
                        "options":{"type":"array","maxItems":MAX_OPTIONS,"items":{
                            "type":"string","minLength":1,"maxLength":MAX_OPTION
                        }}
                    }
                }},
                "wait":{"type":"boolean"}
            }
        })
    }

    fn is_concurrency_safe(&self, _input: &Value) -> bool {
        true
    }

    fn category(&self) -> ToolCategory {
        ToolCategory::Info
    }

    async fn execute(&self, input: Value) -> ToolResult {
        match Request::parse(input).and_then(|request| self.0.ask(request)) {
            Ok(content) => ToolResult {
                content,
                is_error: false,
            },
            Err(error) => ToolResult {
                content: error.into(),
                is_error: true,
            },
        }
    }
}

#[cfg(test)]
#[path = "questions_test.rs"]
mod tests;
