use std::collections::HashSet;

use aion_config::compat::{OpenAiApiMode::Responses, ProviderCompat};
use aion_types::llm::LlmRequest;
use aion_types::message::{ContentBlock, Message, Role};
use serde_json::{Value, json};

use crate::openai_messages::{self, generate_call_id, strip_patterns};
use crate::openai_responses::PROVIDER_ITEM_OWNER;
use crate::projector::{
    ProjectionError, WireProvider, openai_max_tokens, preflight_projected_body, project_openai_function,
};

pub(crate) struct OpenAiResponsesProjector;

impl OpenAiResponsesProjector {
    pub(crate) fn project(request: &LlmRequest, compat: &ProviderCompat) -> Result<Value, ProjectionError> {
        Self::project_with_input(request, compat, project_input(&request.messages, compat), false)
    }

    pub(crate) fn project_with_input(
        request: &LlmRequest,
        compat: &ProviderCompat,
        input: Vec<Value>,
        managed_account: bool,
    ) -> Result<Value, ProjectionError> {
        let mut body = json!({
            "model": request.model,
            "instructions": request.system,
            "stream": true,
            "store": false,
            "include": ["reasoning.encrypted_content"]
        });
        body["input"] = Value::Array(input);

        if let Some(max_tokens) = openai_max_tokens(request, compat, managed_account) {
            body["max_output_tokens"] = json!(max_tokens);
        }

        let has_video_read = managed_account && request.tools.iter().any(|tool| tool.name == "video_read");
        let mut tool_count = 0;
        if !request.tools.is_empty() && compat.emit_tools() {
            let mut tools = request
                .tools
                .iter()
                .filter(|tool| !has_video_read || tool.name != "video_read")
                .map(|tool| {
                    let mut function = project_openai_function(tool);
                    function["type"] = json!("function");
                    // Match the non-strict default of Chat Completions tools.
                    function["strict"] = Value::Bool(false);
                    function
                })
                .collect::<Vec<_>>();
            if has_video_read {
                tools.push(json!({"type":"video_read","execution":"client"}));
            }
            tool_count = tools.len();
            body["tools"] = Value::Array(tools);
        } else if !request.tools.is_empty() {
            tracing::warn!(
                target: "aion_providers",
                "OpenAI Responses outgoing tools omitted because compat.emit_tools is disabled"
            );
        }

        if let Some(effort) = &request.reasoning_effort {
            if compat.supports_effort() {
                body["reasoning"] = json!({ "effort": effort });
            } else {
                tracing::warn!(
                    target: "aion_providers",
                    "OpenAI Responses reasoning effort omitted because compat.supports_effort is disabled"
                );
            }
        }

        preflight_projected_body(WireProvider::OpenAi, &body, tool_count, compat)?;
        Ok(body)
    }
}

fn project_input(messages: &[Message], compat: &ProviderCompat) -> Vec<Value> {
    let mut input = Vec::new();
    let mut tool_use_ids = HashSet::new();
    let mut tool_result_ids = HashSet::new();
    for (index, message) in messages.iter().enumerate() {
        project_provider_items(message, &mut input);
        match message.role {
            Role::User | Role::Tool => project_user_message(message, compat, &tool_use_ids, &mut input),
            Role::Assistant => {
                // Match only this round. A later assistant may legally reuse an ID.
                tool_use_ids.clear();
                tool_result_ids.clear();
                for block in &message.content {
                    if let ContentBlock::ToolUse { id, name, .. } = block
                        && !id.is_empty()
                        && (!compat.sanitize_malformed_tool_calls() || !name.is_empty())
                    {
                        tool_use_ids.insert(id.as_str());
                    }
                }
                for next in &messages[index + 1..] {
                    if next.role == Role::Assistant {
                        break;
                    }
                    for block in &next.content {
                        if let ContentBlock::ToolResult { tool_use_id, .. } = block {
                            tool_result_ids.insert(tool_use_id.as_str());
                        }
                    }
                }
                project_assistant_message(message, compat, &tool_result_ids, &mut input);
            }
            Role::System => {}
        }
    }
    input
}

fn project_provider_items(message: &Message, input: &mut Vec<Value>) {
    if message.role != Role::Assistant {
        return;
    }
    for block in &message.content {
        if let ContentBlock::ProviderItem { provider, item } = block
            && provider == PROVIDER_ITEM_OWNER
        {
            input.push(item.clone());
        }
    }
}

fn project_user_message(
    message: &Message,
    compat: &ProviderCompat,
    tool_use_ids: &HashSet<&str>,
    input: &mut Vec<Value>,
) {
    let mut content = Vec::new();
    for block in &message.content {
        match block {
            ContentBlock::Text { text } => {
                let text = strip_patterns(text.clone(), compat);
                if !text.is_empty() {
                    content.push(openai_messages::text_part(Responses, text));
                }
            }
            ContentBlock::Image { image_url } => {
                if let Err(error) = image_url.validate() {
                    tracing::warn!(
                        target: "aion_providers",
                        error = %error,
                        "skipping invalid image block in OpenAI Responses projection"
                    );
                    continue;
                }
                content.push(openai_messages::image_part(Responses, &image_url.url));
            }
            ContentBlock::ToolResult {
                tool_use_id,
                content: output,
                ..
            } => {
                if compat.clean_orphan_tool_results() && !tool_use_ids.contains(tool_use_id.as_str()) {
                    tracing::warn!(
                        target: "aion_providers",
                        tool_call_id = %tool_use_id,
                        reason = "orphan_result",
                        "dropped orphan function_call_output in OpenAI Responses request"
                    );
                    continue;
                }
                input.push(openai_messages::function_output(Responses, tool_use_id, output.clone()));
            }
            ContentBlock::ProviderItem { provider, item }
                if provider == PROVIDER_ITEM_OWNER
                    && item.get("type").and_then(Value::as_str) == Some("input_audio") =>
            {
                content.push(item.clone());
            }
            ContentBlock::ProviderItem { provider, item }
                if provider == PROVIDER_ITEM_OWNER
                    && item.get("type").and_then(Value::as_str) == Some("input_file") =>
            {
                content.push(item.clone());
            }
            ContentBlock::ProviderItem { provider, item }
                if provider == PROVIDER_ITEM_OWNER
                    && item.get("type").and_then(Value::as_str) == Some("input_video_reference") =>
            {
                content.push(item.clone());
            }
            ContentBlock::ToolUse { .. } | ContentBlock::Thinking { .. } | ContentBlock::ProviderItem { .. } => {}
        }
    }

    if !content.is_empty() {
        input.push(openai_messages::message(Role::User, Value::Array(content)));
    }
}

fn project_assistant_message(
    message: &Message,
    compat: &ProviderCompat,
    tool_result_ids: &HashSet<&str>,
    input: &mut Vec<Value>,
) {
    let text = message
        .content
        .iter()
        .filter_map(|block| match block {
            ContentBlock::Text { text } => Some(text.as_str()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("");
    let text = strip_patterns(text, compat);
    if !text.is_empty() {
        input.push(openai_messages::message(Role::Assistant, Value::String(text)));
    }

    for block in &message.content {
        let ContentBlock::ToolUse {
            id,
            name,
            input: arguments,
            extra,
        } = block
        else {
            continue;
        };

        if compat.sanitize_malformed_tool_calls() && name.is_empty() {
            tracing::warn!(
                target: "aion_providers",
                tool_call_id = %id,
                reason = "empty_name",
                "dropped malformed function_call in OpenAI Responses request"
            );
            continue;
        }
        if compat.clean_orphan_tool_calls() && !tool_result_ids.contains(id.as_str()) {
            tracing::warn!(
                target: "aion_providers",
                tool_call_id = %id,
                reason = "orphan_call",
                "dropped orphan function_call in OpenAI Responses request"
            );
            continue;
        }

        if let Some(item) = recorded_call(extra).filter(|item| item["type"] == "function_call") {
            input.push(item.clone());
            continue;
        }

        let call_id = if id.is_empty() && compat.auto_tool_id() {
            generate_call_id()
        } else {
            id.clone()
        };
        input.push(openai_messages::function_call(
            Responses,
            &call_id,
            name,
            serde_json::to_string(arguments).unwrap_or_default(),
        ));
    }
}

pub(crate) fn recorded_call(extra: &Option<Value>) -> Option<&Value> {
    extra.as_ref()?.get(PROVIDER_ITEM_OWNER)?.get("function_call")
}

#[cfg(test)]
#[path = "openai_responses_projector_test.rs"]
mod openai_responses_projector_test;
