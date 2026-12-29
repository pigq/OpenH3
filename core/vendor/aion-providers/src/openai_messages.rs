use std::collections::{HashMap, HashSet, VecDeque};

use aion_config::compat::{OpenAiApiMode, ProviderCompat};
use aion_types::message::{ContentBlock, Message, Role};
use serde_json::{Value, json};

use crate::tool_call_sanitize::{DroppedToolCallReason, format_dropped_tool_call};

use OpenAiApiMode::{ChatCompletions, Responses};

// Share only the native wire shapes. The caller owns history validation,
// compatibility cleanup and any provider-specific metadata.
pub(crate) fn function_call(mode: OpenAiApiMode, id: &str, name: &str, arguments: String) -> Value {
    match mode {
        ChatCompletions => {
            let mut call = json!({"id":id,"type":"function","function":{"name":name}});
            call["function"]["arguments"] = Value::String(arguments);
            call
        }
        Responses => {
            let mut call = json!({"type":"function_call","call_id":id,"name":name});
            call["arguments"] = Value::String(arguments);
            call
        }
    }
}

pub(crate) fn function_output(mode: OpenAiApiMode, id: &str, output: String) -> Value {
    let (mut item, field) = match mode {
        ChatCompletions => (json!({"role":"tool","tool_call_id":id}), "content"),
        Responses => (json!({"type":"function_call_output","call_id":id}), "output"),
    };
    item[field] = Value::String(output);
    item
}

pub(crate) fn text_part(mode: OpenAiApiMode, text: String) -> Value {
    let mut part = match mode {
        ChatCompletions => json!({"type":"text"}),
        Responses => json!({"type":"input_text"}),
    };
    part["text"] = Value::String(text);
    part
}

pub(crate) fn image_part(mode: OpenAiApiMode, url: &str) -> Value {
    match mode {
        ChatCompletions => json!({"type":"image_url","image_url":{"url":url}}),
        Responses => json!({"type":"input_image","image_url":url}),
    }
}

pub(crate) fn message(role: Role, content: Value) -> Value {
    let mut message = json!({"role":role});
    message["content"] = content;
    message
}

pub(crate) fn build_messages(messages: &[Message], system: &str, compat: &ProviderCompat) -> Vec<Value> {
    let mut result: Vec<Value> = Vec::new();
    let sanitize = compat.sanitize_malformed_tool_calls();
    let auto_tool_id = compat.auto_tool_id();
    let clean_orphan_tool_results = compat.clean_orphan_tool_results();
    // tool_call ids dropped as malformed; their paired tool results must be
    // skipped later to avoid orphan "tool" messages.
    let mut dropped_ids: HashMap<String, VecDeque<DroppedToolCallReason>> = HashMap::new();
    let mut available_tool_call_ids: HashSet<String> = HashSet::new();
    let mut generated_tool_call_ids: HashMap<String, VecDeque<String>> = HashMap::new();

    // System message first
    if !system.is_empty() {
        result.push(json!({
            "role": "system",
            "content": system
        }));
    }

    for msg in messages {
        match msg.role {
            Role::User => {
                // Check if this contains tool results
                let has_tool_results = msg.content.iter().any(|b| matches!(b, ContentBlock::ToolResult { .. }));

                if has_tool_results {
                    // Each tool result becomes a separate "tool" role message
                    for block in &msg.content {
                        if let ContentBlock::ToolResult {
                            tool_use_id, content, ..
                        } = block
                        {
                            if let Some(reasons) = dropped_ids.get_mut(tool_use_id)
                                && reasons.pop_front().is_some()
                            {
                                continue;
                            }
                            let projected_tool_use_id = generated_tool_call_ids
                                .get_mut(tool_use_id)
                                .and_then(VecDeque::pop_front)
                                .unwrap_or_else(|| tool_use_id.clone());
                            if clean_orphan_tool_results && !available_tool_call_ids.contains(&projected_tool_use_id) {
                                tracing::warn!(
                                    target: "aion_providers",
                                    tool_call_id = %tool_use_id,
                                    reason = "orphan_result",
                                    "dropped orphan tool_result in outgoing request"
                                );
                                continue;
                            }
                            result.push(function_output(
                                ChatCompletions,
                                &projected_tool_use_id,
                                content.clone(),
                            ));
                        }
                    }
                } else {
                    // Check for native image, audio, or PDF/file content blocks.
                    let has_multimodal = msg.content.iter().any(|b| {
                        matches!(b, ContentBlock::Image { .. })
                            || matches!(b, ContentBlock::ProviderItem { provider, item }
                                if provider == "openai_responses"
                                    && matches!(item.get("type").and_then(Value::as_str), Some("input_audio" | "input_file")))
                    });

                    if has_multimodal {
                        // Build content as array of blocks for multimodal support
                        let mut content_array: Vec<Value> = Vec::new();

                        for block in &msg.content {
                            match block {
                                ContentBlock::Text { text } => {
                                    let text = strip_patterns(text.clone(), compat);
                                    if !text.is_empty() {
                                        content_array.push(text_part(ChatCompletions, text));
                                    }
                                }
                                ContentBlock::Image { image_url } => {
                                    if let Err(error) = image_url.validate() {
                                        tracing::warn!(
                                            target: "aion_providers",
                                            error = %error,
                                            "skipping invalid image block in OpenAI projection"
                                        );
                                        continue;
                                    }
                                    content_array.push(image_part(ChatCompletions, &image_url.url));
                                }
                                ContentBlock::ProviderItem { provider, item }
                                    if provider == "openai_responses"
                                        && item.get("type").and_then(Value::as_str) == Some("input_file") =>
                                {
                                    let Some(file_data) = item.get("file_data").and_then(Value::as_str) else {
                                        continue;
                                    };
                                    let filename = item.get("filename").and_then(Value::as_str).unwrap_or("attachment");
                                    content_array.push(json!({
                                        "type": "file",
                                        "file": {
                                            "filename": filename,
                                            "file_data": file_data
                                        }
                                    }));
                                }
                                ContentBlock::ProviderItem { provider, item }
                                    if provider == "openai_responses"
                                        && item.get("type").and_then(Value::as_str) == Some("input_audio")
                                        && item.get("input_audio").is_some() =>
                                {
                                    content_array.push(item.clone());
                                }
                                _ => {} // Skip other block types for user messages
                            }
                        }

                        result.push(message(Role::User, Value::Array(content_array)));
                    } else {
                        // Plain text content (backward compatible)
                        let text: String = msg
                            .content
                            .iter()
                            .filter_map(|b| {
                                if let ContentBlock::Text { text } = b {
                                    Some(text.as_str())
                                } else {
                                    None
                                }
                            })
                            .collect::<Vec<_>>()
                            .join("\n");
                        let text = strip_patterns(text, compat);
                        result.push(message(Role::User, Value::String(text)));
                    }
                }
            }
            Role::Assistant => {
                // A provider can reuse a call ID even on the next request.
                available_tool_call_ids.clear();
                dropped_ids.clear();
                generated_tool_call_ids.clear();
                let mut msg_json = json!({ "role": "assistant" });

                // Preserve only reasoning content that belongs to this
                // assistant message. Provider-specific blanket replay
                // policy must remain an explicit compat decision.
                let thinking: String = msg
                    .content
                    .iter()
                    .filter_map(|b| {
                        if let ContentBlock::Thinking { thinking, .. } = b {
                            Some(thinking.as_str())
                        } else {
                            None
                        }
                    })
                    .collect::<Vec<_>>()
                    .join("");

                if !thinking.is_empty() {
                    msg_json["reasoning_content"] = Value::String(thinking);
                }

                let text: String = msg
                    .content
                    .iter()
                    .filter_map(|b| {
                        if let ContentBlock::Text { text } = b {
                            Some(text.as_str())
                        } else {
                            None
                        }
                    })
                    .collect::<Vec<_>>()
                    .join("");
                let text = strip_patterns(text, compat);

                let mut tool_calls: Vec<Value> = Vec::new();
                let mut dropped_lines: Vec<String> = Vec::new();
                for b in &msg.content {
                    if let ContentBlock::ToolUse { id, name, input, extra } = b {
                        if sanitize && name.is_empty() {
                            dropped_ids
                                .entry(id.clone())
                                .or_default()
                                .push_back(DroppedToolCallReason::EmptyName);
                            dropped_lines.push(format_dropped_tool_call(DroppedToolCallReason::EmptyName, input));
                            tracing::warn!(
                                target: "aion_providers",
                                tool_call_id = %id,
                                reason = DroppedToolCallReason::EmptyName.log_reason(),
                                "downgraded malformed tool_call to text in outgoing request"
                            );
                            continue;
                        }

                        if sanitize && id.is_empty() && !auto_tool_id {
                            dropped_ids
                                .entry(id.clone())
                                .or_default()
                                .push_back(DroppedToolCallReason::EmptyId);
                            dropped_lines.push(format_dropped_tool_call(DroppedToolCallReason::EmptyId, input));
                            tracing::warn!(
                                target: "aion_providers",
                                tool_call_id = %id,
                                reason = DroppedToolCallReason::EmptyId.log_reason(),
                                "downgraded malformed tool_call to text in outgoing request"
                            );
                            continue;
                        }

                        let tool_id = if id.is_empty() && auto_tool_id {
                            generate_call_id()
                        } else {
                            id.clone()
                        };
                        if id.is_empty() && auto_tool_id {
                            generated_tool_call_ids
                                .entry(id.clone())
                                .or_default()
                                .push_back(tool_id.clone());
                        }
                        available_tool_call_ids.insert(tool_id.clone());
                        let mut tc_json = function_call(
                            ChatCompletions,
                            &tool_id,
                            name,
                            serde_json::to_string(input).unwrap_or_default(),
                        );
                        if let Some(extra_val) = extra {
                            tc_json["extra_content"] = extra_val.clone();
                        }
                        tool_calls.push(tc_json);
                    }
                }

                // Compose content: original text + downgrade lines.
                let mut content_parts: Vec<String> = Vec::new();
                if !text.is_empty() {
                    content_parts.push(text);
                }
                content_parts.extend(dropped_lines);
                let combined = content_parts.join("\n\n");

                if !combined.is_empty() {
                    msg_json["content"] = Value::String(combined);
                } else if tool_calls.is_empty() {
                    msg_json["content"] = json!("");
                }

                if !tool_calls.is_empty() {
                    msg_json["tool_calls"] = Value::Array(tool_calls);
                }

                result.push(msg_json);
            }
            Role::System => {
                // Already handled above
            }
            Role::Tool => {
                for block in &msg.content {
                    if let ContentBlock::ToolResult {
                        tool_use_id, content, ..
                    } = block
                    {
                        if let Some(reasons) = dropped_ids.get_mut(tool_use_id)
                            && reasons.pop_front().is_some()
                        {
                            continue;
                        }
                        let projected_tool_use_id = generated_tool_call_ids
                            .get_mut(tool_use_id)
                            .and_then(VecDeque::pop_front)
                            .unwrap_or_else(|| tool_use_id.clone());
                        if clean_orphan_tool_results && !available_tool_call_ids.contains(&projected_tool_use_id) {
                            tracing::warn!(
                                target: "aion_providers",
                                tool_call_id = %tool_use_id,
                                reason = "orphan_result",
                                "dropped orphan tool_result in outgoing request"
                            );
                            continue;
                        }
                        result.push(function_output(
                            ChatCompletions,
                            &projected_tool_use_id,
                            content.clone(),
                        ));
                    }
                }
            }
        }
    }

    // Dedup tool results: keep last occurrence of each tool_call_id
    if compat.dedup_tool_results() {
        dedup_tool_results(&mut result);
    }

    // Clean orphan tool calls: remove tool_call entries with no matching tool result
    if compat.clean_orphan_tool_calls() {
        clean_orphaned_tool_calls(&mut result, !sanitize);
    }

    // Merge consecutive assistant messages
    if compat.merge_assistant_messages() {
        merge_consecutive_assistant(&mut result);
    }

    result
}

/// Generate a unique tool call ID in OpenAI `call_xxx` format.
pub(crate) fn generate_call_id() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let rand: u64 = (ts as u64).wrapping_mul(6364136223846793005);
    format!("call_{:016x}", rand)
}

/// Strip configured patterns from text content.
pub(crate) fn strip_patterns(mut text: String, compat: &ProviderCompat) -> String {
    if let Some(patterns) = &compat.messages.strip_patterns {
        for pattern in patterns {
            text = text.replace(pattern, "");
        }
    }
    text
}

/// Provider call IDs may recur in later rounds. Keep only the last
/// result of each ID within its own contiguous batch of tool responses.
fn dedup_tool_results(messages: &mut Vec<Value>) {
    let mut seen = HashSet::new();
    messages.reverse();
    messages.retain(|msg| {
        if msg["role"] != "tool" {
            seen.clear();
            return true;
        }
        msg["tool_call_id"].as_str().is_none_or(|id| seen.insert(id.to_owned()))
    });
    messages.reverse();
}

/// Only the results following this assistant message can answer its calls.
fn clean_orphaned_tool_calls(messages: &mut [Value], retain_empty_name_tool_calls: bool) {
    let mut answered_ids = HashSet::new();
    for msg in messages.iter_mut().rev() {
        if msg["role"] == "tool" {
            if let Some(id) = msg["tool_call_id"].as_str() {
                answered_ids.insert(id.to_owned());
            }
            continue;
        }

        if msg["role"].as_str() == Some("assistant")
            && let Some(tcs) = msg.get_mut("tool_calls").and_then(Value::as_array_mut)
        {
            tcs.retain(|tc| {
                if retain_empty_name_tool_calls && tc["function"]["name"].as_str() == Some("") {
                    return true;
                }
                tc["id"].as_str().map(|id| answered_ids.contains(id)).unwrap_or(true)
            });
            if tcs.is_empty() {
                msg.as_object_mut().unwrap().remove("tool_calls");
                if msg.get("content").is_none() {
                    msg["content"] = json!("");
                }
            }
        }
        answered_ids.clear();
    }
}

/// Merge consecutive assistant messages into one.
fn merge_consecutive_assistant(messages: &mut Vec<Value>) {
    let mut i = 0;
    while i + 1 < messages.len() {
        if messages[i]["role"].as_str() == Some("assistant") && messages[i + 1]["role"].as_str() == Some("assistant") {
            let next = messages.remove(i + 1);

            // Merge text content
            let curr_text = messages[i]["content"].as_str().unwrap_or("").to_string();
            let next_text = next["content"].as_str().unwrap_or("").to_string();
            let merged_text = match (curr_text.is_empty(), next_text.is_empty()) {
                (true, true) => String::new(),
                (true, false) => next_text,
                (false, true) => curr_text,
                (false, false) => format!("{}{}", curr_text, next_text),
            };

            if !merged_text.is_empty() {
                messages[i]["content"] = json!(merged_text);
            }

            // Merge reasoning_content
            let curr_rc = messages[i]["reasoning_content"].as_str().unwrap_or("").to_string();
            let next_rc = next["reasoning_content"].as_str().unwrap_or("").to_string();
            let merged_rc = match (curr_rc.is_empty(), next_rc.is_empty()) {
                (true, true) => String::new(),
                (true, false) => next_rc,
                (false, true) => curr_rc,
                (false, false) => format!("{}{}", curr_rc, next_rc),
            };

            if !merged_rc.is_empty() {
                messages[i]["reasoning_content"] = json!(merged_rc);
            } else if let Some(obj) = messages[i].as_object_mut() {
                obj.remove("reasoning_content");
            }

            // Merge tool_calls
            if let Some(next_tcs) = next["tool_calls"].as_array() {
                let curr_tcs = messages[i]
                    .as_object_mut()
                    .unwrap()
                    .entry("tool_calls")
                    .or_insert_with(|| json!([]));
                if let Some(arr) = curr_tcs.as_array_mut() {
                    arr.extend(next_tcs.iter().cloned());
                }
            }

            // Don't increment i - check the merged result against the next message
        } else {
            i += 1;
        }
    }
}

#[cfg(test)]
#[path = "openai_messages_test.rs"]
mod openai_messages_test;
