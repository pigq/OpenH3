use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use serde_json::Value;
use tokio::sync::mpsc;

use aion_types::llm::{LlmEvent, LlmRequest};
use aion_types::message::{StopReason, TokenUsage};

use crate::composed::ComposedProvider;
use crate::error::provider_error_from_json_body;
use crate::openai_messages::generate_call_id;
use crate::stream_diagnostics::{OpenAiStreamDiagnostics, StreamTermination};
use crate::transport::{OpenAiTransport, ProviderTransport};
use crate::{LlmProvider, ProviderError};
use aion_config::compat::{OpenAiApiMode, ProviderCompat};

pub struct OpenAIProvider {
    inner: ComposedProvider,
}

impl OpenAIProvider {
    /// Construct a managed transport with bounded retries before stream consumption.
    ///
    /// `issuer_root` must be a trusted, validated issuer origin supplied by the
    /// caller. The explicit catalog mode selects the fixed `/v1` endpoint;
    /// compatibility overrides cannot redirect it. Set `compat.image_input`
    /// to `Supported` only for a verified image-input grant on this request.
    /// All other values reject image blocks, including prior turns.
    ///
    /// This does not constrain gateway retries or the caller's agent retry policy.
    /// A gateway may opt into byte-exact stream reattachment. Dropping the stream
    /// receiver cancels even a silent upstream response.
    /// Neither a lost initial response nor an interrupted event stream triggers
    /// a replacement inference request.
    pub fn new_managed(
        api_key: &str,
        issuer_root: &str,
        mode: OpenAiApiMode,
        mut compat: ProviderCompat,
    ) -> Result<Self, ProviderError> {
        compat.transport.api_path = Some(
            match mode {
                OpenAiApiMode::ChatCompletions => "/v1/chat/completions",
                OpenAiApiMode::Responses => "/v1/responses",
            }
            .to_string(),
        );
        compat.transport.openai_api_mode = Some(mode);
        let transport = ProviderTransport::OpenAi(OpenAiTransport::new_managed(api_key, issuer_root)?);
        Ok(Self {
            inner: ComposedProvider::new(transport, compat),
        })
    }

    pub fn new(api_key: &str, base_url: &str, compat: ProviderCompat) -> Self {
        let transport = ProviderTransport::OpenAi(OpenAiTransport::new(api_key, base_url));
        let inner = ComposedProvider::new(transport, compat.clone());

        Self { inner }
    }

    /// Revalidate the original managed selection after each backoff and before
    /// another POST, including corrected requests. The first request remains
    /// authorized by the caller. The permit is released at the first send poll.
    /// Only trusted local error classifications may be returned by this hook.
    #[must_use]
    pub fn with_managed_retry_guard<F, Fut>(mut self, guard: F) -> Self
    where
        F: Fn() -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<Box<dyn Send + Sync>, ProviderError>> + Send + 'static,
    {
        self.inner.set_managed_retry_guard(Arc::new(move || Box::pin(guard())));
        self
    }
}

#[async_trait]
impl LlmProvider for OpenAIProvider {
    fn is_managed(&self) -> bool {
        self.inner.is_managed()
    }

    async fn stream(&self, request: &LlmRequest) -> Result<mpsc::Receiver<LlmEvent>, ProviderError> {
        self.inner.stream(request).await
    }
}

/// State for accumulating tool call deltas by index
struct ToolCallAccumulator {
    id: String,
    name: String,
    arguments: String,
    extra: Option<Value>,
}

pub(crate) struct StreamState {
    /// Managed calls must retain parse failures instead of normalizing them.
    pub(crate) managed: bool,
    tool_calls: Vec<ToolCallAccumulator>,
    input_tokens: u64,
    output_tokens: u64,
    cache_read_tokens: u64,
    diagnostics: OpenAiStreamDiagnostics,
    /// Deferred Done event: populated when finish_reason arrives, emitted on
    /// [DONE] so the final usage-only chunk has a chance to update token counts.
    pending_done: Option<LlmEvent>,
    /// Error payload carried inside a data frame of a 200-status stream
    /// (e.g. `data: {"error": ...}`); the stream processor fails the stream
    /// with it instead of letting the turn end as an empty success.
    stream_error: Option<ProviderError>,
}

impl StreamState {
    pub(crate) fn new() -> Self {
        Self {
            managed: false,
            tool_calls: Vec::new(),
            input_tokens: 0,
            output_tokens: 0,
            cache_read_tokens: 0,
            diagnostics: OpenAiStreamDiagnostics::default(),
            pending_done: None,
            stream_error: None,
        }
    }

    /// Take the provider error recorded from an in-stream error frame, if any.
    pub(crate) fn take_stream_error(&mut self) -> Option<ProviderError> {
        self.stream_error.take()
    }

    /// Emit the deferred Done event with up-to-date token counts.
    ///
    /// OpenAI sends usage in a separate trailing chunk (choices:[]) *after* the
    /// chunk that carries `finish_reason`. We defer the Done event until [DONE]
    /// so that token counts are always accurate.
    pub(crate) fn flush_done(&mut self) -> Option<LlmEvent> {
        let pending = self.pending_done.take()?;
        Some(match pending {
            LlmEvent::Done { stop_reason, .. } => LlmEvent::Done {
                stop_reason,
                usage: TokenUsage {
                    input_tokens: self.input_tokens,
                    output_tokens: self.output_tokens,
                    cache_creation_tokens: 0,
                    cache_read_tokens: self.cache_read_tokens,
                },
            },
            other => other,
        })
    }

    fn get_or_create_tool(&mut self, index: usize) -> &mut ToolCallAccumulator {
        while self.tool_calls.len() <= index {
            self.tool_calls.push(ToolCallAccumulator {
                id: String::new(),
                name: String::new(),
                arguments: String::new(),
                extra: None,
            });
        }
        &mut self.tool_calls[index]
    }

    pub(crate) fn diagnostics_mut(&mut self) -> &mut OpenAiStreamDiagnostics {
        &mut self.diagnostics
    }

    pub(crate) fn emit_diagnostics(&self, termination: StreamTermination, duration: Duration) {
        self.diagnostics
            .emit_summary(termination, duration, self.input_tokens, self.output_tokens);
    }
}

pub(crate) fn parse_sse_chunk(data: &str, state: &mut StreamState, auto_tool_id: bool) -> Vec<LlmEvent> {
    let json: Value = match serde_json::from_str(data) {
        Ok(v) => v,
        Err(_) => {
            state.diagnostics.observe_invalid_json();
            if state.managed {
                state.stream_error = Some(ProviderError::Parse("Malformed managed stream frame".into()));
            }
            return Vec::new();
        }
    };
    parse_sse_value(&json, data.as_bytes(), state, auto_tool_id)
}

pub(crate) fn parse_sse_value(json: &Value, raw: &[u8], state: &mut StreamState, auto_tool_id: bool) -> Vec<LlmEvent> {
    let mut events = Vec::new();
    state.diagnostics.observe_json(json);

    // Some gateways deliver terminal errors as a data frame in a 200-status
    // stream (`data: {"error": ...}`). Record the error so the stream
    // processor fails the stream instead of producing an empty outcome.
    if json.get("error").is_some_and(|error| !error.is_null()) {
        state.stream_error = Some(provider_error_from_json_body(json, raw).unwrap_or_else(|| {
            ProviderError::Parse("Provider returned an error payload inside a successful stream".to_string())
        }));
        return events;
    }

    // Extract usage if present
    if let Some(usage) = json.get("usage") {
        state.input_tokens = usage["prompt_tokens"].as_u64().unwrap_or(state.input_tokens);
        state.output_tokens = usage["completion_tokens"].as_u64().unwrap_or(state.output_tokens);
        state.cache_read_tokens = usage
            .pointer("/prompt_tokens_details/cached_tokens")
            .and_then(Value::as_u64)
            .or_else(|| usage["cached_tokens"].as_u64())
            .or_else(|| usage["prompt_cache_hit_tokens"].as_u64())
            .unwrap_or(state.cache_read_tokens);
    }

    let Some(choice) = json["choices"].as_array().and_then(|c| c.first()) else {
        return events;
    };
    if state.managed && state.pending_done.is_some() {
        state.stream_error = Some(ProviderError::Parse("Unexpected delta after completion".into()));
        return events;
    }

    let delta = &choice["delta"];

    // Reasoning content (OpenAI reasoning models). Some OpenAI-compatible
    // gateways stream it under `reasoning` instead of `reasoning_content`,
    // and some send an empty `reasoning_content` placeholder alongside the
    // real `reasoning` payload — an empty field must not shadow the other.
    if let Some(reasoning) = delta["reasoning_content"]
        .as_str()
        .filter(|text| !text.is_empty())
        .or_else(|| delta["reasoning"].as_str().filter(|text| !text.is_empty()))
    {
        events.push(LlmEvent::ThinkingDelta(reasoning.to_string()));
    }

    // Text content
    if let Some(content) = delta["content"].as_str()
        && !content.is_empty()
    {
        events.push(LlmEvent::TextDelta(content.to_string()));
    }

    // Tool calls
    if let Some(tool_calls) = delta["tool_calls"].as_array() {
        for tc in tool_calls {
            let index = tc["index"].as_u64().unwrap_or(0) as usize;
            // Never grow a vector to an arbitrary upstream-supplied index.
            if state.managed && (index >= 4096 || (!tc["index"].is_null() && !tc["index"].is_u64())) {
                state.stream_error = Some(ProviderError::Parse("Invalid managed tool index".into()));
                return Vec::new();
            }
            let managed = state.managed;
            let acc = state.get_or_create_tool(index);

            if let Some(id) = tc["id"].as_str() {
                if managed && !acc.id.is_empty() && acc.id != id {
                    state.stream_error = Some(ProviderError::Parse("Conflicting managed tool ID".into()));
                    return Vec::new();
                }
                acc.id = id.to_string();
            }
            // Only overwrite when non-empty — some third-party APIs send `"name":""`
            // in every delta chunk which would erase the real name from the first chunk.
            if let Some(name) = tc["function"]["name"].as_str().filter(|n| !n.is_empty()) {
                if managed && !acc.name.is_empty() && acc.name != name {
                    state.stream_error = Some(ProviderError::Parse("Conflicting managed tool name".into()));
                    return Vec::new();
                }
                acc.name = name.to_string();
            }
            if let Some(args) = tc["function"]["arguments"].as_str() {
                acc.arguments.push_str(args);
            }
            if let Some(extra) = tc.get("extra_content").filter(|v| !v.is_null()) {
                acc.extra = Some(extra.clone());
            }
        }
    }

    // Check finish_reason — defer Done until [DONE] so the trailing usage
    // chunk (choices:[]) can update token counts first.
    if let Some(finish_reason) = choice["finish_reason"].as_str() {
        // A length stop can cut through any call, including a later parallel
        // one. Keep this frame's text and wait for usage, but discard all calls.
        if state.managed && finish_reason == "length" {
            state.tool_calls.clear();
        }
        // Validate only the completed accumulation: arguments may be fragmented
        // across deltas. Do this before BYOK's ID/default-object normalization.
        let mut call_ids = std::collections::HashSet::new();
        if state.managed
            && ((finish_reason == "tool_calls" && state.tool_calls.is_empty())
                || (!state.tool_calls.is_empty() && !matches!(finish_reason, "tool_calls" | "stop"))
                || state
                    .tool_calls
                    .iter()
                    .any(|tc| tc.id.trim().is_empty() || !call_ids.insert(&tc.id) || tc.name.trim().is_empty()))
        {
            state.stream_error = Some(ProviderError::Parse("Malformed managed tool call".into()));
            return Vec::new();
        }
        match finish_reason {
            "tool_calls" | "stop" => {
                if !state.tool_calls.is_empty() {
                    // Emit accumulated tool calls. Gemini uses "stop" instead of
                    // "tool_calls" as finish_reason, so we handle both here.
                    for tc in state.tool_calls.drain(..) {
                        let id = if tc.id.is_empty() && auto_tool_id {
                            generate_call_id()
                        } else {
                            tc.id
                        };
                        let input = match serde_json::from_str::<Value>(&tc.arguments) {
                            Ok(input) if !state.managed || input.is_object() => input,
                            _ if state.managed => {
                                state.stream_error = Some(ProviderError::Parse("Malformed managed tool call".into()));
                                return Vec::new();
                            }
                            _ => Value::Object(serde_json::Map::new()),
                        };
                        if tc.name.is_empty() {
                            tracing::warn!(
                                target: "aion_providers",
                                tool_call_id = %id,
                                "provider emitted tool_call with empty function name; recorded to history as-is"
                            );
                        }
                        events.push(LlmEvent::ToolUse {
                            id,
                            name: tc.name,
                            input,
                            extra: tc.extra,
                        });
                    }
                    state.pending_done = Some(LlmEvent::Done {
                        stop_reason: StopReason::ToolUse,
                        usage: TokenUsage::default(),
                    });
                } else if finish_reason == "stop" {
                    state.pending_done = Some(LlmEvent::Done {
                        stop_reason: StopReason::EndTurn,
                        usage: TokenUsage::default(),
                    });
                } else {
                    // "tool_calls" with empty accumulator — shouldn't happen,
                    // but treat as ToolUse for safety.
                    state.pending_done = Some(LlmEvent::Done {
                        stop_reason: StopReason::ToolUse,
                        usage: TokenUsage::default(),
                    });
                }
            }
            "length" => {
                state.pending_done = Some(LlmEvent::Done {
                    stop_reason: StopReason::MaxTokens,
                    usage: TokenUsage::default(),
                });
            }
            _ => {}
        }
    }

    events
}

#[cfg(test)]
#[path = "openai_test.rs"]
mod openai_test;
