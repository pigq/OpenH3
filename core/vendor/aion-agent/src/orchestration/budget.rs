//! A managed tool round shares a byte budget. The engine serializes rounds,
//! including the calls to authorize and checkpoint each desktop tool.
use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

use aion_protocol::events::ToolCategory;
use aion_tools::{Tool, registry::ToolRegistry};
use aion_types::{message::ContentBlock, tool::ToolResult};
use async_trait::async_trait;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::compact::estimate::estimate_tokens_from_tool_image;
use crate::tool_policy::ToolPolicy;

pub(crate) const READ_OUTPUT: &str = "ReadToolOutput";
const ROUND_BYTES: usize = 24 * 1024;
const RESULT_BYTES: usize = 12 * 1024;
const PAGE_BYTES: usize = 8 * 1024;
pub(super) const CACHE_BYTES: usize = 8 * 1024 * 1024;
const CACHE_ENTRIES: usize = 32;

struct Entry {
    id: String,
    source: Arc<str>,
    text: Box<str>,
}

#[derive(Default)]
struct State {
    entries: VecDeque<Entry>,
    bytes_left: usize,
    calls_left: usize,
}

impl State {
    fn share(&self) -> usize {
        // Even at the boundary, retain a reference/status for each call.
        (self.bytes_left / self.calls_left.max(1)).clamp(128, RESULT_BYTES)
    }

    /// A repeated read must keep a stable reference for the engine's progress
    /// check. Compare all bytes, including those omitted from the preview.
    fn reuse(&mut self, source: &str, text: &str) -> Option<String> {
        let index = self
            .entries
            .iter()
            .rposition(|entry| entry.source.as_ref() == source && entry.text.as_ref() == text)?;
        let entry = self.entries.remove(index)?;
        let id = entry.id.clone();
        self.entries.push_back(entry);
        Some(id)
    }

    fn insert(&mut self, entry: Entry) {
        let mut size = self.entries.iter().map(|entry| entry.text.len()).sum::<usize>() + entry.text.len();
        while self.entries.len() >= CACHE_ENTRIES || size > CACHE_BYTES {
            let Some(oldest) = self.entries.pop_front() else {
                return;
            };
            size -= oldest.text.len();
        }
        self.entries.push_back(entry);
    }
}

/// One live engine owns the only copy. Never serialize raw overflow to the
/// session, progress journal, logs, or a temporary file.
#[derive(Default)]
pub(crate) struct ToolOutputs {
    state: Option<Arc<Mutex<State>>>,
    registered: bool,
}

impl ToolOutputs {
    pub(crate) fn round(
        &mut self,
        registry: &ToolRegistry,
        policy: &ToolPolicy,
        available_tokens: u64,
        calls: usize,
    ) -> RoundBudget {
        let state = self.state.get_or_insert_with(Default::default);
        let can_read = policy.allows(READ_OUTPUT) && (self.registered || registry.get(READ_OUTPUT).is_none());
        {
            let mut round = state.lock().unwrap_or_else(|e| e.into_inner());
            // Leave space for framing and token-dense logs.
            let available = (available_tokens.min(ROUND_BYTES as u64) as usize * 2).min(ROUND_BYTES);
            round.bytes_left = available;
            round.calls_left = calls;
        }
        RoundBudget {
            state: Arc::clone(state),
            can_read,
        }
    }

    /// Do not add a schema (or change discovery) for ordinary turns.
    pub(crate) fn register(&mut self, registry: &mut ToolRegistry) -> bool {
        if let Some(state) = &self.state
            && !self.registered
            && !state.lock().unwrap_or_else(|e| e.into_inner()).entries.is_empty()
            && registry.get(READ_OUTPUT).is_none()
        {
            registry.register(Box::new(Reader(Arc::clone(state))));
            self.registered = true;
            return true;
        }
        false
    }

    pub(crate) fn advertise(&self, name: &str) -> bool {
        name != READ_OUTPUT
            || !self.registered
            || self
                .state
                .as_ref()
                .is_some_and(|state| !state.lock().unwrap_or_else(|e| e.into_inner()).entries.is_empty())
    }

    pub(crate) fn retain(&self, allowed: impl Fn(&str) -> bool) {
        let Some(state) = &self.state else { return };
        // The policy callback can itself consult the reader's visibility.
        // Check distinct tool names outside the mutex, never copy results.
        let mut denied: Vec<_> = state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .entries
            .iter()
            .map(|e| Arc::clone(&e.source))
            .collect();
        denied.sort_unstable();
        denied.dedup();
        denied.retain(|name| !allowed(name));
        if !denied.is_empty() {
            state
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .entries
                .retain(|entry| !denied.contains(&entry.source));
        }
    }

    pub(crate) fn clear(&self) {
        if let Some(state) = &self.state {
            state.lock().unwrap_or_else(|e| e.into_inner()).entries.clear();
        }
    }
}

pub(crate) struct RoundBudget {
    state: Arc<Mutex<State>>,
    can_read: bool,
}

impl RoundBudget {
    fn charge(&self, bytes: usize, max_size: usize, follow_up: &[ContentBlock]) -> usize {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        for block in follow_up {
            let cost = estimate_tokens_from_tool_image(block) as usize * 2;
            state.bytes_left = state.bytes_left.saturating_sub(cost);
        }
        let limit = state.share().min(max_size);
        state.bytes_left = state.bytes_left.saturating_sub(bytes.min(limit));
        state.calls_left = state.calls_left.saturating_sub(1);
        limit
    }

    /// A blocked call has no tool output. Account for the notice without
    /// putting a user's denial or a hook's error into the reader.
    pub(super) fn notice(&self, text: &mut String) {
        let limit = self.charge(text.len(), RESULT_BYTES, &[]);
        if text.len() > limit {
            *text = super::truncate_result(text, limit);
        }
    }

    /// Charge a share when a result arrives, returning unused bytes to later
    /// siblings. Never hold the mutex during a hook, tool call or await.
    pub(super) fn fit(
        &self,
        name: &str,
        text: String,
        max_size: usize,
        follow_up: &[ContentBlock],
        level: aion_compact::CompactLevel,
        toon_enabled: bool,
    ) -> String {
        let limit = self.charge(text.len(), max_size, follow_up);
        if text.len() <= limit {
            // TOON can rewrite an embedded adjustments array into a table,
            // leaving invalid JSON for the next checkpoint's receipt parser.
            let toon_enabled = toon_enabled && !(text.starts_with('{') && super::Receipt::source(name).is_some());
            if name == READ_OUTPUT || (level == aion_compact::CompactLevel::Off && !toon_enabled) {
                return text;
            }
            let compacted = super::compact(&text, level, toon_enabled);
            return if compacted.len() <= text.len() { compacted } else { text };
        }

        let cache = self.can_read && name != READ_OUTPUT && text.len() <= CACHE_BYTES && limit >= 96;
        let existing = if cache {
            self.state.lock().unwrap_or_else(|e| e.into_inner()).reuse(name, &text)
        } else {
            None
        };
        let new_id = (cache && existing.is_none()).then(|| uuid::Uuid::now_v7().simple().to_string());
        let result = super::preview::excerpt(name, &text, limit, existing.as_deref().or(new_id.as_deref()));
        let result = if level != aion_compact::CompactLevel::Off && result.contains('\x1b') {
            aion_compact::sanitize::strip_ansi(&result)
        } else {
            result
        };
        // A tiny preview can fit the receipt or a reader link, but not both.
        // Don't evict a reachable output for an ID the model never received.
        let cached = cache
            && (super::Receipt::source(name).is_none()
                || existing
                    .as_ref()
                    .or(new_id.as_ref())
                    .is_some_and(|id| result.contains(id)));
        tracing::debug!(
            target: "aion_agent", input_bytes = text.len(), retained_bytes = result.len(),
            cached, "bounded managed tool result"
        );
        if cached && let Some(id) = new_id {
            self.state.lock().unwrap_or_else(|e| e.into_inner()).insert(Entry {
                id,
                source: Arc::from(name),
                text: text.into_boxed_str(),
            });
        }
        result
    }
}

/// Retrieval runs through the normal registry, authorization, approval and
/// hook path. It has no reference to the original executable or arguments.
struct Reader(Arc<Mutex<State>>);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    id: String,
    #[serde(default)]
    offset: usize,
    limit: Option<usize>,
    find: Option<String>,
}

impl Reader {
    fn read(&self, input: Value) -> Result<String, &'static str> {
        let request: Request = serde_json::from_value(input).map_err(|_| "Expected id, optional offset and find.")?;
        if request.id.len() != 32
            || request
                .find
                .as_ref()
                .is_some_and(|s| s.is_empty() || s.chars().count() > 256)
        {
            return Err("Invalid output id or search text.");
        }
        let page_size = request.limit.unwrap_or(PAGE_BYTES);
        if !(4..=PAGE_BYTES).contains(&page_size) {
            return Err("Expected a page limit between 4 and 8192 bytes.");
        }
        let state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let entry = state
            .entries
            .iter()
            .find(|e| e.id == request.id)
            .ok_or("Output expired or unavailable in this session.")?;
        let text = &entry.text;
        if request.offset >= text.len() {
            return Err("Offset outside output.");
        }
        let mut start = text.floor_char_boundary(request.offset);
        if let Some(needle) = request.find {
            start += text[start..]
                .find(&needle)
                .ok_or("No matching text at or after offset.")?;
        }
        // JSON escaping keeps control characters safe and lets a caller
        // reconstruct the exact UTF-8 bytes, including trailing whitespace.
        let limit = state.share().min(PAGE_BYTES);
        let mut end = text.floor_char_boundary((start + page_size.min(limit.saturating_sub(64))).min(text.len()));
        while end > start {
            let page =
                json!({"offset":start, "next_offset":(end < text.len()).then_some(end), "text":&text[start..end]})
                    .to_string();
            if page.len() <= limit {
                return Ok(page);
            }
            end = text.floor_char_boundary(start + (end - start) / 2);
        }
        Err("Insufficient space for an output page.")
    }
}

#[async_trait]
impl Tool for Reader {
    fn name(&self) -> &str {
        READ_OUTPUT
    }
    fn description(&self) -> &str {
        "Read a recent truncated result in this live session without rerunning it. Offset, next_offset and limit are UTF-8 bytes. Search with literal find from offset."
    }
    fn input_schema(&self) -> Value {
        json!({"type":"object","required":["id"],"additionalProperties":false,"properties":{
            "id":{"type":"string","minLength":32,"maxLength":32},
            "offset":{"type":"integer","minimum":0},
            "limit":{"type":"integer","minimum":4,"maximum":PAGE_BYTES},
            "find":{"type":"string","minLength":1,"maxLength":256}
        }})
    }
    fn category(&self) -> ToolCategory {
        ToolCategory::Info
    }
    fn is_concurrency_safe(&self, _: &Value) -> bool {
        true
    }
    async fn execute(&self, input: Value) -> ToolResult {
        match self.read(input) {
            Ok(content) => ToolResult {
                content,
                is_error: false,
            },
            Err(message) => ToolResult {
                content: message.into(),
                is_error: true,
            },
        }
    }
}
