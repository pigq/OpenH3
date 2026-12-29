//! Microcompact: clear old tool result content without any LLM call.
//!
//! This is the lightest compaction level.  It walks the conversation,
//! identifies tool results from compactable tools, and replaces the
//! content of all but the N most recent with a short placeholder.

use std::collections::{HashMap, HashSet};

use aion_config::compact::CompactConfig;
use aion_types::message::{ContentBlock, Message, Role};
use chrono::Utc;

/// Placeholder that replaces cleared tool result content.
pub const CLEARED_TOOL_RESULT: &str = "[Tool result cleared]";

/// Statistics returned after a microcompact pass.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MicrocompactResult {
    /// Number of tool results whose content was cleared.
    pub cleared_count: usize,
    /// Rough estimate of tokens freed (content bytes / 4).
    pub estimated_tokens_freed: usize,
}

// ── Trigger checks ──────────────────────────────────────────────────────────

/// Decide whether microcompact should run.
///
/// Returns `true` if **either** trigger fires:
/// - **Time**: the most recent assistant message is older than
///   `config.micro_gap_seconds`.
/// - **Count**: total compactable (non-cleared) tool results exceed
///   `config.micro_keep_recent * 2`.
pub fn should_microcompact(messages: &[Message], config: &CompactConfig) -> bool {
    if !config.enabled {
        return false;
    }
    time_trigger(messages, config) || count_trigger(messages, config)
}

/// Time-based trigger: last assistant timestamp older than gap threshold.
fn time_trigger(messages: &[Message], config: &CompactConfig) -> bool {
    let last_assistant_ts = messages
        .iter()
        .rev()
        .filter(|m| m.role == Role::Assistant)
        .find_map(|m| m.timestamp);

    let Some(ts) = last_assistant_ts else {
        return false;
    };

    let gap = Utc::now().signed_duration_since(ts);
    gap.num_seconds() >= config.micro_gap_seconds as i64
}

/// Count-based trigger: compactable tool results > keep_recent * 2.
fn count_trigger(messages: &[Message], config: &CompactConfig) -> bool {
    let mut count = 0;
    visit_compactable(messages, config, |_, _| count += 1);
    count > config.micro_keep_recent.saturating_mul(2)
}

// ── Core compaction ─────────────────────────────────────────────────────────

/// Clear old tool result content in-place.
///
/// Keeps the `config.micro_keep_recent` most recent compactable results
/// (minimum 1) and replaces older ones with [`CLEARED_TOOL_RESULT`].
/// Already-cleared results are left untouched and do not count toward
/// the keep budget.
pub fn microcompact(messages: &mut [Message], config: &CompactConfig) -> MicrocompactResult {
    let mut targets = Vec::new();
    visit_compactable(messages, config, |mi, bi| targets.push((mi, bi)));

    let keep = config.micro_keep_recent.max(1);
    if targets.len() <= keep {
        return MicrocompactResult {
            cleared_count: 0,
            estimated_tokens_freed: 0,
        };
    }

    let to_clear = &targets[..targets.len() - keep];

    let mut cleared_count = 0usize;
    let mut tokens_freed = 0usize;

    for &(mi, bi) in to_clear {
        if let ContentBlock::ToolResult { content, .. } = &mut messages[mi].content[bi] {
            // Rough token estimate: ~4 chars per token.
            tokens_freed += content.len() / 4;
            *content = CLEARED_TOOL_RESULT.to_string();
            cleared_count += 1;
        }
    }

    MicrocompactResult {
        cleared_count,
        estimated_tokens_freed: tokens_freed,
    }
}

// ── Helpers ─────────────────────────────────────────────────────────────────

/// Call IDs are scoped to one assistant batch, not the whole conversation.
/// Skip ambiguous batches rather than clearing a result under the wrong name.
fn index_calls<'a>(pending: &mut HashMap<&'a str, &'a str>, blocks: &'a [ContentBlock]) {
    pending.clear();
    for block in blocks {
        if let ContentBlock::ToolUse { id, name, .. } = block
            && (id.is_empty() || pending.insert(id, name).is_some())
        {
            pending.clear();
            break;
        }
    }
}

/// Both the trigger and the clearing pass use the same ordered pairing.
fn visit_compactable(messages: &[Message], config: &CompactConfig, mut visit: impl FnMut(usize, usize)) {
    let compactable: HashSet<&str> = config.compactable_tools.iter().map(String::as_str).collect();
    let mut pending = HashMap::new();
    let mut turn = None;
    for (mi, msg) in messages.iter().enumerate() {
        if msg.role == Role::Assistant {
            index_calls(&mut pending, &msg.content);
            turn = msg.turn_id.as_deref();
            continue;
        }
        if msg.turn_id.as_deref() != turn || !matches!(msg.role, Role::User | Role::Tool) {
            pending.clear();
            continue;
        }
        for (bi, block) in msg.content.iter().enumerate() {
            if is_compactable_and_live(block, &mut pending, &compactable) {
                visit(mi, bi);
            }
        }
    }
}

/// Even a previously cleared result consumes its matching call exactly once.
fn is_compactable_and_live(
    block: &ContentBlock,
    pending: &mut HashMap<&str, &str>,
    compactable_set: &HashSet<&str>,
) -> bool {
    let ContentBlock::ToolResult {
        tool_use_id, content, ..
    } = block
    else {
        return false;
    };
    pending
        .remove(tool_use_id.as_str())
        .is_some_and(|name| compactable_set.contains(name))
        && content != CLEARED_TOOL_RESULT
}

#[cfg(test)]
#[path = "micro_test.rs"]
mod micro_test;
