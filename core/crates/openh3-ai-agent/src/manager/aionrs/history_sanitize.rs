//! Repair legacy histories before provider replay. Current interrupted rounds
//! are paired by SessionManager::load, including calls with an unknown outcome.
//! Provider call ids can repeat in later rounds, so keep all matching local
//! to the assistant message and the result blocks that immediately follow it.

use std::collections::{HashMap, VecDeque};

use aion_types::message::{ContentBlock, Message, Role};

/// Remove malformed calls and their results, preserving valid pairs and
/// visible text. Returns the number of messages removed.
pub fn sanitize_session_messages(messages: &mut Vec<Message>) -> usize {
    let original_len = messages.len();
    for round in messages.chunk_by_mut(|_, next| next.role != Role::Assistant) {
        let Some((assistant, replies)) = round.split_first_mut() else {
            continue;
        };
        if assistant.role != Role::Assistant {
            continue;
        }

        // Preserve occurrence order even for duplicate ids in the same round.
        let mut calls = HashMap::<&str, VecDeque<bool>>::new();
        let mut has_text = false;
        for block in &assistant.content {
            match block {
                ContentBlock::ToolUse { id, name, .. } => {
                    calls
                        .entry(id)
                        .or_default()
                        .push_back(!id.trim().is_empty() && !name.trim().is_empty());
                }
                ContentBlock::Text { text } => has_text |= !text.trim().is_empty(),
                _ => {}
            }
        }
        if calls.is_empty() {
            continue;
        }

        for reply in replies {
            let mut has_result = false;
            reply.content.retain(|block| {
                let ContentBlock::ToolResult { tool_use_id, .. } = block else {
                    return true;
                };
                has_result = true;
                calls
                    .get_mut(tool_use_id.as_str())
                    .and_then(VecDeque::pop_front)
                    .unwrap_or(true)
            });
            if !has_result {
                break;
            }
        }
        if !has_text && calls.values().flatten().any(|valid| *valid) {
            assistant.content.clear();
        } else {
            assistant.content.retain(|block| {
                !matches!(block, ContentBlock::ToolUse { id, name, .. } if id.trim().is_empty() || name.trim().is_empty())
            });
        }
    }
    messages.retain(|message| !message.content.is_empty());
    original_len - messages.len()
}

#[cfg(test)]
#[path = "history_sanitize_test.rs"]
mod history_sanitize_test;
