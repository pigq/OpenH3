//! Autocompact: context-threshold-triggered LLM summarization.
//!
//! When the best-known context size exceeds the configured threshold, this module
//! calls the LLM to produce a structured summary of the conversation,
//! then replaces the full history with a compact boundary marker and the
//! summary.  A circuit breaker prevents runaway retries.

use std::collections::HashSet;
use std::ops::Range;

use aion_config::compact::CompactConfig;
use aion_providers::{LlmProvider, ProviderError};
use aion_types::compact::{CompactMetadata, CompactTrigger};
use aion_types::llm::{LlmEvent, LlmRequest, ThinkingConfig};
use aion_types::message::{ContentBlock, Message, Role, StopReason};
use tokio::sync::mpsc;

use super::prompt::{
    COMPACT_MAX_OUTPUT_TOKENS, COMPACT_SYSTEM_PROMPT, TASK_SUMMARY_HEADER, TASK_SUMMARY_PROMPT, build_compact_prompt,
    build_summary_content, format_compact_summary,
};
use super::state::CompactState;
use crate::context_usage::{estimate_messages_tokens, estimate_text_tokens};
use crate::error::AgentError;

/// Maximum number of prompt-too-long retries.
const MAX_PTL_RETRIES: u32 = 2;

/// Content prefix for the compact boundary marker message.
pub const BOUNDARY_PREFIX: &str = "[Conversation compacted]";

// ── Public types ────────────────────────────────────────────────────────────

/// Result of a successful autocompact operation.
#[derive(Debug, Clone)]
pub struct CompactResult {
    /// Replaces the first `messages_summarized` messages of the conversation.
    /// Contains a boundary marker and a summary message.
    pub messages: Vec<Message>,
    /// How many original messages were summarized.
    pub messages_summarized: usize,
    /// Best-known context token count before compaction.
    pub pre_compact_tokens: u64,
}

/// Errors specific to autocompact.
#[derive(Debug, thiserror::Error)]
pub enum CompactError {
    #[error("LLM provider error: {0}")]
    Provider(#[from] ProviderError),
    #[error("Prompt too long after {attempts} retries")]
    PromptTooLong { attempts: u32 },
    #[error("Empty response from LLM")]
    EmptyResponse,
    #[error("Stream error: {0}")]
    StreamError(String),
    #[error("Circuit breaker tripped after {failures} consecutive failures")]
    CircuitBroken { failures: u32 },
}

impl CompactError {
    /// Both automatic and manual compaction report through the managed host.
    pub(crate) fn into_managed_error(self) -> AgentError {
        match self {
            Self::Provider(error) => AgentError::Provider(error),
            Self::StreamError(message) => AgentError::ApiError(message),
            Self::PromptTooLong { .. } => AgentError::Provider(ProviderError::PromptTooLong(String::new())),
            _ => AgentError::ApiError("Managed provider response incomplete or empty".into()),
        }
    }
}

// ── Trigger check ───────────────────────────────────────────────────────────

/// Check if autocompact should trigger based on the best-known context size.
///
/// When `autocompact_threshold_pct` is set, threshold = context_window * pct / 100.
/// Otherwise falls back to: `threshold = context_window - output_reserve - autocompact_buffer`
pub fn should_autocompact(context_tokens: u64, config: &CompactConfig) -> bool {
    if !config.enabled {
        return false;
    }
    let threshold = if let Some(pct) = config.autocompact_threshold_pct {
        config.context_window * pct as usize / 100
    } else {
        let effective_window = config.context_window.saturating_sub(config.output_reserve);
        effective_window.saturating_sub(config.autocompact_buffer)
    };
    context_tokens as usize >= threshold
}

// ── Core autocompact ────────────────────────────────────────────────────────

/// Execute autocompact: call LLM to summarize the conversation.
///
/// 1. Build a summary prompt and send conversation + prompt to the LLM.
/// 2. Non-managed providers may truncate the oldest 20% of messages and
///    retry a prompt-too-long rejection (up to [`MAX_PTL_RETRIES`] times).
/// 3. Parse the `<summary>` from the response.
/// 4. Return a [`CompactResult`] with boundary marker + summary messages.
///
/// On failure, increments `state.consecutive_failures`.
/// On success, resets the failure counter.
pub async fn autocompact(
    provider: &dyn LlmProvider,
    messages: &[Message],
    model: &str,
    config: &CompactConfig,
    state: &mut CompactState,
) -> Result<CompactResult, CompactError> {
    state.pending_summary_usage = None;
    // Circuit breaker check
    if state.is_circuit_broken(config) {
        return Err(CompactError::CircuitBroken {
            failures: state.consecutive_failures,
        });
    }

    let pre_compact_tokens = state.last_input_tokens;
    let prompt = build_compact_prompt();
    let (messages_summarized, output) = if provider.is_managed() {
        let Some(plan) = managed_summary_plan(messages, &prompt, config) else {
            state.record_failure();
            return Err(CompactError::PromptTooLong { attempts: 0 });
        };
        plan
    } else {
        (messages.len(), COMPACT_MAX_OUTPUT_TOKENS)
    };
    let mut conv_messages = Vec::with_capacity(messages_summarized + 1);
    conv_messages.extend_from_slice(&messages[..messages_summarized]);
    conv_messages.push(Message::new(Role::User, vec![ContentBlock::Text { text: prompt }]));

    let formatted = generate_summary(provider, model, conv_messages, output, state)
        .await
        .inspect_err(|_| state.record_failure())?;
    let summary_content = build_summary_content(&formatted, true);
    let boundary = compact_boundary(messages_summarized, pre_compact_tokens);
    let summary = ContentBlock::Text { text: summary_content };
    state.record_success();

    Ok(CompactResult {
        messages: vec![
            Message::new(Role::User, vec![boundary]),
            Message::new(Role::User, vec![summary]),
        ],
        messages_summarized,
        pre_compact_tokens,
    })
}

fn compact_boundary(messages_summarized: usize, pre_compact_tokens: u64) -> ContentBlock {
    let metadata = CompactMetadata {
        trigger: CompactTrigger::Auto,
        pre_compact_tokens,
        messages_summarized,
    };
    ContentBlock::Text {
        text: format!(
            "{BOUNDARY_PREFIX}\n{}",
            serde_json::to_string(&metadata).expect("CompactMetadata serialization cannot fail")
        ),
    }
}

async fn generate_summary(
    provider: &dyn LlmProvider,
    model: &str,
    mut conv_messages: Vec<Message>,
    output: u32,
    state: &mut CompactState,
) -> Result<String, CompactError> {
    let mut ptl_attempts = 0u32;

    let summary_text = loop {
        let request = LlmRequest {
            model: model.to_string(),
            system: COMPACT_SYSTEM_PROMPT.to_string(),
            messages: conv_messages,
            tools: vec![],
            max_tokens: Some(output),
            thinking: Some(ThinkingConfig::Disabled),
            reasoning_effort: None,
        };

        match provider.stream(&request).await {
            Ok(rx) => break collect_stream_text(rx, provider.is_managed().then_some(state)).await?,
            Err(error) if provider.is_managed() => {
                // Shortening an already validated managed history can split
                // a tool pair and would submit a second paid request.
                return Err(CompactError::Provider(error));
            }
            Err(ProviderError::PromptTooLong(_)) if ptl_attempts < MAX_PTL_RETRIES => {
                ptl_attempts += 1;
                // Remove the summary prompt (last msg), truncate, re-add prompt
                let conversation_part = &request.messages[..request.messages.len() - 1];
                match truncate_for_retry(conversation_part) {
                    Some(mut truncated) => {
                        truncated.push(Message::new(
                            Role::User,
                            vec![ContentBlock::Text {
                                text: build_compact_prompt(),
                            }],
                        ));
                        conv_messages = truncated;
                    }
                    None => return Err(CompactError::PromptTooLong { attempts: ptl_attempts }),
                }
            }
            Err(ProviderError::PromptTooLong(_)) => {
                return Err(CompactError::PromptTooLong { attempts: ptl_attempts });
            }
            Err(e) => return Err(CompactError::Provider(e)),
        }
    };

    if summary_text.trim().is_empty() {
        return Err(CompactError::EmptyResponse);
    }

    // Format and build post-compact messages
    let formatted = format_compact_summary(&summary_text);
    if provider.is_managed()
        && (formatted.trim().is_empty()
            || formatted.contains("<analysis>")
            || formatted.contains("</analysis>")
            || formatted.contains("<summary>")
            || formatted.contains("</summary>"))
    {
        return Err(CompactError::EmptyResponse);
    }
    Ok(formatted)
}

// ── Helpers ─────────────────────────────────────────────────────────────────

/// A smaller window after a catalog refresh can make the whole history too
/// large even for a summary. Pack the oldest complete turns in one request.
/// Untagged history stays together so tool calls never lose their results.
fn managed_summary_plan(messages: &[Message], prompt: &str, config: &CompactConfig) -> Option<(usize, u32)> {
    let mut used = estimate_text_tokens(COMPACT_SYSTEM_PROMPT) + estimate_text_tokens(prompt);
    let mut count = 0;
    for turn in messages.chunk_by(|a, b| a.turn_id == b.turn_id) {
        let next = used.saturating_add(estimate_messages_tokens(turn));
        if super::emergency::is_at_emergency_limit(next, config) {
            break;
        }
        used = next;
        count += turn.len();
    }
    if count == 0 {
        return None;
    }
    let output = (config.context_window - used as usize).min(COMPACT_MAX_OUTPUT_TOKENS as usize);
    Some((count, output as u32))
}

/// Only the selected whole rounds will be replaced. No edits or copies of
/// the live history are made until both requests have a feasible budget.
pub(crate) struct TaskPlan {
    selected: Vec<Range<usize>>,
    output: u32,
}

impl TaskPlan {
    pub(crate) fn prepare(
        messages: &[Message],
        active_start: usize,
        system_and_tools: u64,
        context_tokens: u64,
        config: &CompactConfig,
    ) -> Option<Self> {
        let active = &messages[active_start..];
        // A reused host ID with intervening turns is not one contiguous task.
        if active.first()?.turn_id.is_none() || active.iter().any(|msg| msg.turn_id != active[0].turn_id) {
            return None;
        }
        let latest = active.iter().rposition(|message| {
            message.role == Role::Assistant
                && message
                    .content
                    .iter()
                    .any(|block| matches!(block, ContentBlock::ToolUse { .. }))
        })?;
        let history = &messages[..active_start];
        // Prefer the ordinary completed-turn path while the task itself is
        // small. Re-summarizing a lone boundary would make no progress.
        if !history.is_empty()
            && !(history.len() == 2 && is_compact_boundary(&history[0]))
            && !should_autocompact(
                system_and_tools.saturating_add(estimate_messages_tokens(active)),
                config,
            )
        {
            return None;
        }

        // Budget both the no-tools summary request and the subsequent main
        // request. The latter must still fit the original instructions, all
        // host continuations, attachments, and the latest batch and replies.
        let limit = config.context_window.saturating_sub(config.emergency_buffer) as u64;
        let reserve = (config.context_window / 16).clamp(64, 1024);
        let input_limit = limit.min(config.context_window.saturating_sub(reserve) as u64);
        let mut used = estimate_text_tokens(COMPACT_SYSTEM_PROMPT) + estimate_text_tokens(TASK_SUMMARY_PROMPT);
        let mut retained = system_and_tools.saturating_add(estimate_messages_tokens(&active[latest..]));
        let mut selected = Vec::new();
        let mut offset = active_start;
        let mut fresh = false;
        for batch in active[..latest].chunk_by(|_, next| next.role != Role::Assistant) {
            let start = offset;
            offset += batch.len();
            let checkpoint = is_task_checkpoint(&batch[0]);
            let count = if checkpoint {
                1
            } else {
                completed_round_len(batch).unwrap_or(0)
            };
            let cost = estimate_messages_tokens(&batch[..count]);
            // Leave room for message framing, which is not counted by the
            // shared content estimator. Never clip a result or split a batch.
            let next = used.saturating_add(cost).saturating_add(8 * count as u64);
            if count > 0 && next < input_limit {
                selected.push(start..start + count);
                fresh |= !checkpoint;
                used = next;
            } else {
                retained = retained.saturating_add(cost);
            }
            retained = retained.saturating_add(estimate_messages_tokens(&batch[count..]));
        }
        if !fresh {
            return None;
        }
        let history_tokens = estimate_messages_tokens(history);
        let note_tokens = estimate_text_tokens(TASK_SUMMARY_HEADER) + 64; // boundary metadata and framing
        if !history.is_empty()
            && retained.saturating_add(note_tokens).saturating_add(history_tokens) >= limit
            && used
                .saturating_add(history_tokens)
                .saturating_add(8 * history.len() as u64)
                < input_limit
        {
            // A single large result can push both portions over the window.
            // Include complete previous turns only if they also fit this call.
            selected.insert(0, 0..active_start);
            used += history_tokens + 8 * history.len() as u64;
        } else {
            retained = retained.saturating_add(history_tokens);
        }
        // Aim to reclaim at least half the removable occupancy. Otherwise a
        // verbose checkpoint could itself trigger another paid summary on
        // the very next tool step, even below the emergency limit.
        let removable = limit
            .min(context_tokens)
            .saturating_sub(retained)
            .saturating_sub(note_tokens);
        let output = (config.context_window as u64)
            .saturating_sub(used)
            .min(removable / 2)
            .min(u64::from(COMPACT_MAX_OUTPUT_TOKENS)) as u32;
        (output >= 64).then_some(Self { selected, output })
    }

    /// The checkpoint is assistant context, never a new user instruction.
    /// The original task and all later user messages stay verbatim, in order.
    pub(crate) async fn summarize(
        self,
        provider: &dyn LlmProvider,
        model: &str,
        messages: &[Message],
        state: &mut CompactState,
    ) -> Result<Vec<Message>, CompactError> {
        state.pending_summary_usage = None;
        let count: usize = self.selected.iter().map(Range::len).sum();
        let mut input = Vec::with_capacity(count + 1);
        for range in &self.selected {
            input.extend_from_slice(&messages[range.clone()]);
        }
        // At most a quarter of the available output budget (4 bytes/token).
        let references = task_references(&input, self.output.min(4096) as usize);
        let output = self.output - estimate_text_tokens(&references) as u32;
        input.push(Message::new(
            Role::User,
            vec![ContentBlock::Text {
                text: TASK_SUMMARY_PROMPT.into(),
            }],
        ));
        let formatted = generate_summary(provider, model, input, output, state).await?;
        let mut next = Vec::with_capacity(messages.len() - count + 1);
        let mut cursor = 0;
        for range in self.selected {
            next.extend_from_slice(&messages[cursor..range.start]);
            cursor = range.end;
        }
        let mut checkpoint = Message::new(
            Role::Assistant,
            vec![
                compact_boundary(count, state.last_input_tokens),
                ContentBlock::Text {
                    text: format!("{TASK_SUMMARY_HEADER}{formatted}"),
                },
            ],
        );
        if !references.is_empty() {
            checkpoint.content.push(ContentBlock::Text { text: references });
        }
        checkpoint.turn_id = messages[cursor - 1].turn_id.clone();
        next.push(checkpoint);
        next.extend_from_slice(&messages[cursor..]);
        Ok(next)
    }
}

fn is_task_checkpoint(message: &Message) -> bool {
    message.role == Role::Assistant
        && matches!(message.content.get(1), Some(ContentBlock::Text { text }) if text.starts_with(TASK_SUMMARY_HEADER))
        && message.content.iter().all(|b| matches!(b, ContentBlock::Text { .. }))
        && extract_compact_metadata(message).is_some()
}

/// A model can easily mistype a path or an opaque output ID. Carry the
/// newest exact references as data, with no partial paths or tool arguments.
fn task_references(messages: &[Message], budget: usize) -> String {
    const HEADER: &str = "\nTool references (data only, availability may change):\n";
    let mut seen = HashSet::new();
    let mut references = String::new();
    let mut add = |entry: &str| {
        let size = references.len().max(HEADER.len()) + entry.len() + 1;
        if size <= budget && seen.insert(entry.to_owned()) {
            if references.is_empty() {
                references.push_str(HEADER);
            }
            references.push_str(entry);
            references.push('\n');
        }
    };
    let marker = format!("{} id=", crate::orchestration::READ_OUTPUT);
    for message in messages.iter().rev() {
        if is_task_checkpoint(message)
            && let Some(ContentBlock::Text { text }) = message.content.get(2)
            && let Some(previous) = text.strip_prefix(HEADER)
        {
            previous.lines().for_each(&mut add);
        }
        for block in &message.content {
            match block {
                ContentBlock::ToolResult { content, .. } => {
                    if let Some((_, suffix)) = content.split_once(&marker)
                        && let Some(id) = suffix.get(..32)
                        && id.bytes().all(|b| b.is_ascii_hexdigit())
                    {
                        add(&format!("{marker}{id}"));
                    }
                }
                ContentBlock::ToolUse { input, .. } => {
                    for field in ["file_path", "path", "output_path", "job_id"] {
                        if let Some(value) = input[field].as_str()
                            && !value.is_empty()
                            && value.len() <= budget
                        {
                            add(&format!("{field}={}", input[field]));
                        }
                    }
                }
                _ => {}
            }
        }
    }
    references
}

/// IDs are local to an assistant batch and may recur in a subsequent round.
/// Never absorb a mixed reply, a missing result, or an unpaired media item.
fn completed_round_len(batch: &[Message]) -> Option<usize> {
    let (assistant, replies) = batch.split_first()?;
    if assistant.role != Role::Assistant {
        return None;
    }
    let mut pending = HashSet::new();
    for block in &assistant.content {
        match block {
            // Question acknowledgments are not answers. Preserve options and
            // human replies in their original roles across host continuations.
            ContentBlock::ToolUse { id, name, .. }
                if name == "AskUser" || id.trim().is_empty() || !pending.insert(id.as_str()) =>
            {
                return None;
            }
            ContentBlock::ProviderItem { item, .. } if item["type"] != "reasoning" => return None,
            _ => {}
        }
    }
    if pending.is_empty() {
        return None;
    }
    for (i, reply) in replies.iter().enumerate() {
        if !matches!(reply.role, Role::User | Role::Tool) || reply.turn_id != assistant.turn_id {
            return None;
        }
        for block in &reply.content {
            let ContentBlock::ToolResult { tool_use_id, .. } = block else {
                return None;
            };
            if !pending.remove(tool_use_id.as_str()) {
                return None;
            }
        }
        if pending.is_empty() {
            return Some(i + 2);
        }
    }
    None
}

/// Collect all text from a streaming LLM response.
async fn collect_stream_text(
    mut rx: mpsc::Receiver<LlmEvent>,
    managed: Option<&mut CompactState>,
) -> Result<String, CompactError> {
    let mut text = String::new();
    let mut saw_tool = false;

    while let Some(event) = rx.recv().await {
        match event {
            LlmEvent::TextDelta(delta) => text.push_str(&delta),
            LlmEvent::ToolUse { .. } => saw_tool = true,
            LlmEvent::Done { stop_reason, usage } => {
                if let Some(state) = managed {
                    // Record the single terminal report before checking whether
                    // it is safe to replace any conversation history.
                    state.pending_summary_usage = Some(usage);
                    if stop_reason == StopReason::MaxTokens {
                        return Err(CompactError::StreamError(
                            aion_providers::error::ManagedStreamFailure::output_limit(),
                        ));
                    }
                    if saw_tool || stop_reason != StopReason::EndTurn {
                        return Err(CompactError::EmptyResponse);
                    }
                }
                return Ok(text);
            }
            LlmEvent::Error(e) => return Err(CompactError::StreamError(e)),
            // Ignore thinking and provider metadata in summaries.
            _ => {}
        }
    }

    // Channel closed without a Done event
    Err(CompactError::EmptyResponse)
}

/// Truncate the oldest ~20% of messages for PTL retry.
///
/// Returns `None` if there are too few messages to truncate meaningfully.
fn truncate_for_retry(messages: &[Message]) -> Option<Vec<Message>> {
    if messages.len() < 2 {
        return None;
    }

    let drop_count = (messages.len() / 5).max(1);
    if drop_count >= messages.len() {
        return None;
    }

    let remaining = &messages[drop_count..];
    let mut result = Vec::with_capacity(remaining.len() + 1);

    // Ensure the first message is User role for API compatibility
    if remaining.first().map(|m| m.role) != Some(Role::User) {
        result.push(Message::new(
            Role::User,
            vec![ContentBlock::Text {
                text: "[earlier conversation truncated for compaction retry]".to_string(),
            }],
        ));
    }

    result.extend_from_slice(remaining);
    Some(result)
}

/// Check if a message is a compact boundary marker.
pub fn is_compact_boundary(message: &Message) -> bool {
    message.content.iter().any(|block| {
        if let ContentBlock::Text { text } = block {
            text.starts_with(BOUNDARY_PREFIX)
        } else {
            false
        }
    })
}

/// Extract [`CompactMetadata`] from a boundary marker message.
pub fn extract_compact_metadata(message: &Message) -> Option<CompactMetadata> {
    for block in &message.content {
        if let ContentBlock::Text { text } = block
            && let Some(json_str) = text.strip_prefix(BOUNDARY_PREFIX)
        {
            let json_str = json_str.trim_start_matches('\n');
            return serde_json::from_str(json_str).ok();
        }
    }
    None
}

#[cfg(test)]
#[path = "auto_test.rs"]
mod auto_test;
