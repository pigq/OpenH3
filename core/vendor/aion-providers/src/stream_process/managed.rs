//! Native managed streams have one admission and one terminal outcome. Text
//! can stream immediately, but a tool is never published before that outcome.
use aion_types::llm::LlmEvent;
use aion_types::message::StopReason;
use serde_json::Value;
use tokio::sync::mpsc;
use tokio::time::{Instant, timeout_at};

use super::frames::Frames;
use super::responses::{Responses, is_call, is_tool_event};
use super::{StreamDecoder, StreamOutcome, failed_stream_outcome};
use crate::error::{ManagedStreamFailure, json_http_status_code, managed_context_limit};
use crate::framing::{Frame, FrameKind};
use crate::openai;
use crate::stream_resume::OpenAiStreamBody;
use crate::transport::managed_request_id;

enum Parser {
    Chat(Box<openai::StreamState>),
    Responses(Responses),
}

pub(super) async fn process(
    decoder: StreamDecoder,
    response: reqwest::Response,
    deadline: Instant,
    tx: &mpsc::Sender<LlmEvent>,
) -> StreamOutcome {
    let started_at = Instant::now();
    let request_id = managed_request_id(response.headers());
    let mut parser = match decoder {
        StreamDecoder::OpenAiSseLine { .. } => {
            let mut state = openai::StreamState::new();
            state.managed = true;
            Parser::Chat(Box::new(state))
        }
        StreamDecoder::OpenAiResponsesSse => Parser::Responses(Responses::new()),
        _ => unreachable!("only managed OpenAI transports can install ManagedResponse"),
    };
    let mut body = OpenAiStreamBody::new(response);
    let mut progress = Progress::default();
    let result = timeout_at(deadline, consume(&mut body, tx, &mut parser, &mut progress))
        .await
        .unwrap_or(Err("timeout"));
    match result {
        Ok(()) => {
            body.completed();
            StreamOutcome::Ok
        }
        Err(kind) => {
            let stage = if progress.started {
                "streaming"
            } else {
                "awaiting_output"
            };
            tracing::warn!(
                target: "aion_providers",
                diagnostic_event = "provider_stream_summary",
                protocol = if matches!(parser, Parser::Chat(_)) { "chat_completions" } else { "responses" },
                stage, kind, gateway_request_id = request_id.as_deref(),
                duration_ms = started_at.elapsed().as_millis() as u64,
                sse_frame_count = progress.frames,
                "managed provider stream response shape rejected"
            );
            let failure = ManagedStreamFailure {
                stage,
                kind,
                request_id,
            };
            failed_stream_outcome(progress.started, failure.into_provider_error())
        }
    }
}

#[derive(Default)]
struct Progress {
    started: bool,
    text: bool,
    tools: Vec<LlmEvent>,
    frames: u64,
}

async fn consume(
    body: &mut OpenAiStreamBody,
    tx: &mpsc::Sender<LlmEvent>,
    parser: &mut Parser,
    progress: &mut Progress,
) -> Result<(), &'static str> {
    let mut frames = Frames::default();
    while let Some(chunk) = body.next().await {
        let chunk = chunk.map_err(|_| "interrupted")?;
        for frame in frames.push(&chunk)? {
            progress.frames += 1;
            let events = parser.parse(frame, progress)?;
            for event in events {
                match event {
                    LlmEvent::Error(_) => return Err("invalid"),
                    LlmEvent::Done { .. } => return progress.complete(tx, event).await,
                    _ if is_tool_event(&event) => {
                        progress.started = true;
                        progress.tools.push(event);
                    }
                    other => {
                        if matches!(&other, LlmEvent::TextDelta(delta) if !delta.trim().is_empty()) {
                            progress.text = true;
                            progress.started = true;
                        }
                        tx.send(other).await.map_err(|_| "cancelled")?;
                    }
                }
            }
        }
    }
    // A Chat finish_reason may be followed by usage and a clean EOF without
    // [DONE]. A malformed/truncated trailing event cannot validate it.
    if !frames.incomplete()
        && let Parser::Chat(state) = parser
        && let Some(done) = state.flush_done()
    {
        return progress.complete(tx, done).await;
    }
    Err("interrupted")
}

impl Progress {
    async fn complete(&mut self, tx: &mpsc::Sender<LlmEvent>, done: LlmEvent) -> Result<(), &'static str> {
        let LlmEvent::Done { stop_reason, .. } = done else {
            return Err("invalid");
        };
        let expects_tools = stop_reason == StopReason::ToolUse;
        if expects_tools == self.tools.is_empty() || (!self.text && !expects_tools) {
            if stop_reason == StopReason::MaxTokens {
                return Err("output_limit");
            }
            return Err("invalid");
        }
        for tool in self.tools.drain(..) {
            tx.send(tool).await.map_err(|_| "cancelled")?;
        }
        tx.send(done).await.map_err(|_| "cancelled")
    }
}

impl Parser {
    fn parse(&mut self, frame: Frame, progress: &mut Progress) -> Result<Vec<LlmEvent>, &'static str> {
        if frame.kind == FrameKind::Done {
            return match self {
                Self::Chat(state) => Ok(vec![state.flush_done().ok_or("invalid")?]),
                Self::Responses(_) => Err("interrupted"),
            };
        }
        let mut json: Value = serde_json::from_str(&frame.data).map_err(|_| "invalid")?;
        if !json.is_object() {
            return Err("invalid");
        }
        if let Some(event) = frame.event.as_deref()
            && (json["type"].is_null() || matches!(event, "error" | "response.failed" | "response.cancelled"))
        {
            json["type"] = Value::String(event.to_owned());
        }
        check_failure(&json)?;
        match self {
            Self::Chat(state) => {
                progress.started |= json
                    .pointer("/choices/0/delta/tool_calls")
                    .and_then(Value::as_array)
                    .is_some_and(|a| !a.is_empty());
                let events = openai::parse_sse_value(&json, frame.data.as_bytes(), state, false);
                if state.take_stream_error().is_some() {
                    if json["choices"][0]["finish_reason"] == "length" {
                        return Err("output_limit");
                    }
                    return Err("invalid");
                }
                Ok(events)
            }
            Self::Responses(state) => {
                progress.started |= is_call(&json["item"]) || json["type"] == "response.function_call_arguments.delta";
                state.parse(json)
            }
        }
    }
}

fn check_failure(json: &Value) -> Result<(), &'static str> {
    let event = json["type"].as_str().unwrap_or_default();
    let response = json.get("response").unwrap_or(json);
    let status = response["status"].as_str().unwrap_or_default();
    if matches!(
        event,
        "response.cancelled" | "response.canceled" | "cancelled" | "canceled"
    ) || matches!(status, "cancelled" | "canceled")
    {
        return Err("cancelled");
    }
    let error = [json.get("error"), response.get("error")]
        .into_iter()
        .flatten()
        .find(|e| !e.is_null());
    if error.is_none()
        && !matches!(event, "error" | "response.failed" | "response.error")
        && status != "failed"
        && json_http_status_code(&json["status"]).is_none()
        && json_http_status_code(&json["code"]).is_none()
    {
        return Ok(());
    }
    let detail = error.unwrap_or(json);
    if managed_context_limit(detail) {
        return Err("context_limit");
    }
    for code in [
        &detail["status"],
        &detail["code"],
        &detail["type"],
        &json["code"],
        &json["status"],
    ] {
        match (json_http_status_code(code), code.as_str()) {
            (Some(429), _) | (_, Some("rate_limit_exceeded" | "native_inflight_limit")) => {
                return Err("rate_limited");
            }
            (Some(408 | 504), _) | (_, Some("timeout")) => return Err("timeout"),
            _ => {}
        }
    }
    Err("gateway")
}
