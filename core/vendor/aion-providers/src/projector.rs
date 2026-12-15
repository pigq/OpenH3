use aion_config::compat::{self, OpenAiApiMode, ProviderCompat, ToolWireShape};
use aion_config::schema::legalize_json_schema;
use aion_types::llm::{LlmRequest, ThinkingConfig};
use aion_types::message::{ContentBlock, Message, Role};
use aion_types::tool::{ToolDef, truncate_deferred_description};
use serde_json::{Value, json};
use std::collections::HashSet;
use std::fmt;

use crate::ProviderError;
use crate::openai_responses::PROVIDER_ITEM_OWNER;
use crate::openai_responses_projector::OpenAiResponsesProjector;
use crate::{anthropic_shared, openai_messages};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum WireProvider {
    OpenAi,
    Anthropic,
    Bedrock,
    Vertex,
}

impl WireProvider {
    fn as_str(self) -> &'static str {
        match self {
            Self::OpenAi => "openai",
            Self::Anthropic => "anthropic",
            Self::Bedrock => "bedrock",
            Self::Vertex => "vertex",
        }
    }
}

impl fmt::Display for WireProvider {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(self.as_str())
    }
}

#[derive(Debug, thiserror::Error)]
pub(crate) enum ProjectionError {
    #[error("{provider} tools count {count} exceeds configured limit {max}")]
    ToolLimitExceeded {
        provider: WireProvider,
        count: usize,
        max: usize,
    },
    #[error("{provider} request body is {bytes} bytes, exceeding configured limit {max_bytes} bytes")]
    BodyLimitExceeded {
        provider: WireProvider,
        bytes: usize,
        max_bytes: usize,
    },
    #[error("{provider} tool schema for {tool_name} is invalid: {reason}")]
    SchemaInvalid {
        provider: WireProvider,
        tool_name: String,
        reason: String,
    },
}

pub(crate) fn projection_to_provider_error(error: ProjectionError) -> ProviderError {
    ProviderError::PromptTooLong(error.to_string())
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct WireParams {
    pub provider: WireProvider,
    pub anthropic_version: Option<&'static str>,
    pub include_model_in_body: bool,
    pub include_stream: bool,
    pub cache_enabled: bool,
    pub sanitize_schema: bool,
}

pub(crate) struct AnthropicWireProjector;

impl AnthropicWireProjector {
    pub(crate) fn resolved_tool_wire_shape(compat: &ProviderCompat) -> ResolvedToolWireShape {
        resolve_tool_wire_shape(compat, ResolvedToolWireShape::AnthropicInputSchema)
    }

    pub(crate) fn project(
        request: &LlmRequest,
        compat: &ProviderCompat,
        params: WireParams,
    ) -> Result<Value, ProjectionError> {
        let system = if params.cache_enabled {
            json!([{
                "type": "text",
                "text": &request.system,
                "cache_control": { "type": "ephemeral" }
            }])
        } else {
            json!(&request.system)
        };

        let max_tokens = request
            .max_tokens
            .or_else(|| compat.default_max_tokens_for_model(&request.model));

        let mut body = json!({
            "system": system,
            "messages": anthropic_shared::build_messages(&request.messages, compat)
        });
        if let Some(max_tokens) = max_tokens {
            body["max_tokens"] = json!(max_tokens);
        }

        if params.include_model_in_body {
            body["model"] = json!(request.model);
        }

        if let Some(version) = params.anthropic_version {
            body["anthropic_version"] = json!(version);
        }

        if params.include_stream {
            body["stream"] = json!(true);
        }

        let mut tool_count = 0;
        if !request.tools.is_empty() {
            let tool_wire_shape = Self::resolved_tool_wire_shape(compat);
            let mut tools = project_tools(&request.tools, tool_wire_shape);
            tool_count = tools.len();
            if params.sanitize_schema {
                for tool in &mut tools {
                    if let Some(schema) = projected_tool_schema_mut(tool, tool_wire_shape) {
                        *schema = compat::sanitize_json_schema(schema);
                    }
                }
            }
            if let Some(last) = tools
                .last_mut()
                .filter(|_| params.cache_enabled && tool_wire_shape == ResolvedToolWireShape::AnthropicInputSchema)
            {
                last["cache_control"] = json!({ "type": "ephemeral" });
            }
            body["tools"] = json!(tools);
        }

        if let Some(ThinkingConfig::Enabled { budget_tokens }) = &request.thinking {
            body["thinking"] = json!({
                "type": "enabled",
                "budget_tokens": budget_tokens
            });
        }

        preflight_projected_body(params.provider, &body, tool_count, compat)?;

        Ok(body)
    }
}

pub(crate) struct OpenAiProjector;

impl OpenAiProjector {
    pub(crate) fn resolved_tool_wire_shape(compat: &ProviderCompat) -> ResolvedToolWireShape {
        resolve_tool_wire_shape(compat, ResolvedToolWireShape::OpenAiFunction)
    }

    pub(crate) fn project(request: &LlmRequest, compat: &ProviderCompat) -> Result<Value, ProjectionError> {
        let messages = openai_messages::build_messages(&request.messages, &request.system, compat);
        Self::project_with_messages(request, compat, messages)
    }

    fn project_with_messages(
        request: &LlmRequest,
        compat: &ProviderCompat,
        messages: Vec<Value>,
    ) -> Result<Value, ProjectionError> {
        let max_tokens_field = compat.max_tokens_field();
        let max_tokens = request
            .max_tokens
            .or_else(|| compat.default_max_tokens_for_model(&request.model));

        let mut body = json!({
            "model": request.model,
            "stream": true
        });
        body["messages"] = Value::Array(messages);
        if let Some(max_tokens) = max_tokens {
            body[max_tokens_field] = json!(max_tokens);
        }

        if compat.include_stream_options() {
            body["stream_options"] = json!({ "include_usage": true });
        }

        let mut tool_count = 0;
        if !request.tools.is_empty() && compat.emit_tools() {
            let tools = project_tools(&request.tools, Self::resolved_tool_wire_shape(compat));
            tool_count = tools.len();
            body["tools"] = json!(tools);
        } else if !request.tools.is_empty() {
            tracing::warn!(
                target: "aion_providers",
                "OpenAI-compatible outgoing tools omitted because compat.emit_tools is disabled"
            );
        }

        if let Some(effort) = &request.reasoning_effort {
            if compat.supports_effort() {
                body["reasoning_effort"] = json!(effort);
            } else {
                tracing::warn!(
                    target: "aion_providers",
                    "OpenAI-compatible reasoning_effort omitted because compat.supports_effort is disabled"
                );
            }
        }

        if let Some(thinking) = &request.thinking {
            match thinking {
                ThinkingConfig::Enabled { .. } => {
                    body["thinking"] = json!({ "type": "enabled" });
                }
                ThinkingConfig::Disabled => {
                    body["thinking"] = json!({ "type": "disabled" });
                }
            }
        }

        preflight_projected_body(WireProvider::OpenAi, &body, tool_count, compat)?;

        Ok(body)
    }
}

/// Check the structure of a saved managed conversation before changing its
/// binding or appending another turn. The caller checks the new grant, which
/// is also enforced on the actual request, including images from earlier turns.
pub fn validate_managed_history(messages: &[Message], mode: OpenAiApiMode) -> Result<(), ProviderError> {
    validate_managed_input(messages, mode, true)
}

fn validate_managed_input(messages: &[Message], mode: OpenAiApiMode, allow_images: bool) -> Result<(), ProviderError> {
    use ProviderError::ManagedHistoryIncompatible as Incompatible;
    let mut pending = HashSet::new();
    let mut turn = None;
    for message in messages {
        if !pending.is_empty()
            && (!matches!(message.role, Role::User | Role::Tool)
                || turn.zip(message.turn_id.as_deref()).is_some_and(|(a, b)| a != b))
        {
            return Err(Incompatible);
        }
        let mixed_reply = mode == OpenAiApiMode::Responses
            && message
                .content
                .iter()
                .any(|block| matches!(block, ContentBlock::ToolResult { .. }));
        for block in &message.content {
            match (message.role, block) {
                (Role::Assistant, ContentBlock::ToolUse { id, name, input, extra }) => {
                    if id.trim().is_empty()
                        || name.trim().is_empty()
                        || !input.is_object()
                        || !pending.insert(id.as_str())
                    {
                        return Err(Incompatible);
                    }
                    turn = message.turn_id.as_deref();
                    if let Some(raw) = response_call(extra)
                        && (raw["type"] != "function_call"
                            || raw["name"] != *name
                            || raw["call_id"] != *id
                            || !valid_item_fields(raw)
                            || !raw["arguments"]
                                .as_str()
                                .and_then(|s| serde_json::from_str::<Value>(s).ok())
                                .is_some_and(|arguments| arguments == *input))
                    {
                        return Err(Incompatible);
                    }
                }
                (Role::User | Role::Tool, ContentBlock::ToolResult { tool_use_id, .. }) => {
                    if !pending.remove(tool_use_id.as_str()) {
                        return Err(Incompatible);
                    }
                }
                (Role::Assistant, ContentBlock::ProviderItem { provider, item }) => {
                    if provider == PROVIDER_ITEM_OWNER
                        && (item["type"] != "reasoning" || mode == OpenAiApiMode::Responses && !valid_reasoning(item))
                    {
                        return Err(Incompatible);
                    }
                }
                (Role::Assistant, ContentBlock::Thinking { .. }) => {}
                (Role::Assistant, ContentBlock::Text { .. })
                    if pending.is_empty() || mode == OpenAiApiMode::Responses => {}
                (Role::User | Role::System, ContentBlock::Text { .. }) if pending.is_empty() || mixed_reply => {}
                (Role::User, ContentBlock::Image { image_url })
                    if allow_images
                        && (pending.is_empty() || mixed_reply)
                        && image_url.decoded_byte_size().is_some_and(|size| size > 0)
                        && image_url.validate().is_ok() => {}
                // Chat cannot represent text between calls and their tool replies.
                // A missing result must never be borrowed from a subsequent round.
                _ => return Err(Incompatible),
            }
        }
    }
    if pending.is_empty() { Ok(()) } else { Err(Incompatible) }
}

fn response_call(extra: &Option<Value>) -> Option<&Value> {
    extra.as_ref()?.get(PROVIDER_ITEM_OWNER)?.get("function_call")
}

fn valid_item_fields(item: &Value) -> bool {
    ["id", "status"]
        .iter()
        .all(|key| item[*key].is_null() || item[*key].is_string())
}

fn valid_reasoning(item: &Value) -> bool {
    valid_item_fields(item)
        && (item["encrypted_content"].is_null() || item["encrypted_content"].is_string())
        && (item["summary"].is_null()
            || item["summary"].as_array().is_some_and(|parts| {
                parts
                    .iter()
                    .all(|part| part["type"] == "summary_text" && part["text"].is_string())
            }))
}

fn copy_item_fields(source: &Value, dest: &mut Value) {
    for key in ["id", "status"] {
        if let Some(field) = source[key].as_str() {
            dest[key] = json!(field);
        }
    }
}

fn response_reasoning(item: &Value) -> Value {
    let mut result = json!({"type":"reasoning"});
    copy_item_fields(item, &mut result);
    if let Some(encrypted) = item["encrypted_content"].as_str() {
        result["encrypted_content"] = json!(encrypted);
    }
    if let Some(parts) = item["summary"].as_array() {
        result["summary"] = Value::Array(
            parts
                .iter()
                .map(|part| json!({"type":"summary_text","text":part["text"]}))
                .collect(),
        );
    }
    result
}

pub(crate) fn project_managed(
    request: &LlmRequest,
    compat: &ProviderCompat,
) -> Result<(Value, ResolvedToolWireShape), ProviderError> {
    let mode = compat.openai_api_mode();
    validate_managed_input(&request.messages, mode, compat.image_input().supports_images())?;
    let mut names = HashSet::new();
    if !request.tools.is_empty()
        && (!compat.emit_tools()
            || OpenAiProjector::resolved_tool_wire_shape(compat) != ResolvedToolWireShape::OpenAiFunction
            || request
                .tools
                .iter()
                .any(|tool| tool.name.trim().is_empty() || !names.insert(&tool.name)))
    {
        return Err(ProviderError::Api {
            status: 400,
            message: "Managed transport configuration invalid".into(),
        });
    }
    let input = managed_input(request, mode);
    let body = match mode {
        OpenAiApiMode::ChatCompletions => OpenAiProjector::project_with_messages(request, compat, input),
        OpenAiApiMode::Responses => OpenAiResponsesProjector::project_with_input(request, compat, input),
    }
    .map_err(projection_to_provider_error)?;
    Ok((body, ResolvedToolWireShape::OpenAiFunction))
}

/// Only called after validation. Keep immutable canonical blocks separate from
/// owner-specific replay items, especially on Responses -> Chat transitions.
fn managed_input(request: &LlmRequest, mode: OpenAiApiMode) -> Vec<Value> {
    let chat = mode == OpenAiApiMode::ChatCompletions;
    let mut wire = Vec::new();
    if chat && !request.system.is_empty() {
        wire.push(json!({"role":"system","content":request.system}));
    }
    for message in &request.messages {
        let mut content = Vec::new();
        let mut calls = Vec::new();
        for block in &message.content {
            match block {
                ContentBlock::Text { .. } | ContentBlock::Image { .. } => content.push(block),
                ContentBlock::ToolUse { id, name, input, extra } => {
                    let arguments = input.to_string();
                    if chat {
                        calls.push(json!({"id":id,"type":"function","function":{"name":name,"arguments":arguments}}));
                    } else {
                        flush_content(&mut wire, &mut content, message.role, chat);
                        let mut call = json!({"type":"function_call","call_id":id,"name":name,"arguments":arguments});
                        if let Some(raw) = response_call(extra) {
                            copy_item_fields(raw, &mut call);
                        }
                        wire.push(call);
                    }
                }
                ContentBlock::ToolResult {
                    tool_use_id,
                    content: result,
                    is_error,
                } => {
                    flush_content(&mut wire, &mut content, message.role, chat);
                    // Neither native protocol accepts is_error as an output field.
                    // Preserve the status and exact error text inside its string.
                    let output = if *is_error {
                        json!({"is_error":true,"content":result}).to_string()
                    } else {
                        result.clone()
                    };
                    wire.push(if chat {
                        json!({"role":"tool","tool_call_id":tool_use_id,"content":output})
                    } else {
                        json!({"type":"function_call_output","call_id":tool_use_id,"output":output})
                    });
                }
                ContentBlock::ProviderItem { provider, item } if !chat && provider == PROVIDER_ITEM_OWNER => {
                    flush_content(&mut wire, &mut content, message.role, chat);
                    wire.push(response_reasoning(item));
                }
                // Thinking has no owner tag. Never turn it into text, or
                // submit one protocol's private reasoning to another.
                ContentBlock::Thinking { .. } | ContentBlock::ProviderItem { .. } => {}
            }
        }
        if !calls.is_empty() && content.is_empty() {
            wire.push(json!({"role":"assistant","tool_calls":calls}));
        } else {
            flush_content(&mut wire, &mut content, message.role, chat);
            if !calls.is_empty() {
                wire.last_mut().expect("assistant content was flushed")["tool_calls"] = Value::Array(calls);
            }
        }
    }
    wire
}

fn flush_content(wire: &mut Vec<Value>, blocks: &mut Vec<&ContentBlock>, role: Role, chat: bool) {
    if blocks.is_empty() {
        return;
    }
    let content = if role == Role::User && (!chat || blocks.iter().any(|b| matches!(b, ContentBlock::Image { .. }))) {
        Value::Array(
            blocks
                .drain(..)
                .map(|block| match block {
                    ContentBlock::Image { image_url } if chat => json!({"type":"image_url","image_url":image_url}),
                    ContentBlock::Image { image_url } => json!({"type":"input_image","image_url":image_url.url}),
                    ContentBlock::Text { text } if chat => json!({"type":"text","text":text}),
                    ContentBlock::Text { text } => json!({"type":"input_text","text":text}),
                    _ => unreachable!("only text and images are buffered"),
                })
                .collect(),
        )
    } else {
        let parts = blocks
            .drain(..)
            .filter_map(|block| match block {
                ContentBlock::Text { text } => Some(text.as_str()),
                _ => None,
            })
            .collect::<Vec<_>>();
        Value::String(parts.join(if role == Role::Assistant { "" } else { "\n" }))
    };
    wire.push(json!({"role":role,"content":content}));
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum ResolvedToolWireShape {
    OpenAiFunction,
    AnthropicInputSchema,
}

impl ResolvedToolWireShape {
    pub(crate) const fn as_config_value(self) -> &'static str {
        match self {
            Self::OpenAiFunction => "openai_function",
            Self::AnthropicInputSchema => "anthropic_input_schema",
        }
    }
}

fn resolve_tool_wire_shape(compat: &ProviderCompat, native: ResolvedToolWireShape) -> ResolvedToolWireShape {
    match compat.tool_wire_shape() {
        ToolWireShape::Native => native,
        ToolWireShape::OpenAiFunction => ResolvedToolWireShape::OpenAiFunction,
        ToolWireShape::AnthropicInputSchema => ResolvedToolWireShape::AnthropicInputSchema,
    }
}

pub(crate) fn project_tools(tools: &[ToolDef], shape: ResolvedToolWireShape) -> Vec<Value> {
    tools.iter().map(|tool| project_tool(tool, shape)).collect()
}

fn project_tool(tool: &ToolDef, shape: ResolvedToolWireShape) -> Value {
    match shape {
        ResolvedToolWireShape::OpenAiFunction => project_openai_function_tool(tool),
        ResolvedToolWireShape::AnthropicInputSchema => project_anthropic_input_schema_tool(tool),
    }
}

fn project_openai_function_tool(tool: &ToolDef) -> Value {
    let (description, parameters) = tool_description_and_schema(tool);
    json!({
        "type": "function",
        "function": {
            "name": tool.name,
            "description": description,
            "parameters": parameters
        }
    })
}

fn project_anthropic_input_schema_tool(tool: &ToolDef) -> Value {
    let (description, input_schema) = tool_description_and_schema(tool);
    json!({
        "name": tool.name,
        "description": description,
        "input_schema": input_schema
    })
}

fn tool_description_and_schema(tool: &ToolDef) -> (String, Value) {
    if tool.deferred {
        let short_desc = truncate_deferred_description(&tool.description);
        (
            format!("(Deferred) {short_desc} — Use ToolSearch to load full schema before calling."),
            legalize_json_schema(&json!({
                "type": "object",
                "properties": {}
            })),
        )
    } else {
        (tool.description.clone(), legalize_json_schema(&tool.input_schema))
    }
}

fn projected_tool_schema_mut(tool: &mut Value, shape: ResolvedToolWireShape) -> Option<&mut Value> {
    match shape {
        ResolvedToolWireShape::OpenAiFunction => tool
            .get_mut("function")
            .and_then(|function| function.get_mut("parameters")),
        ResolvedToolWireShape::AnthropicInputSchema => tool.get_mut("input_schema"),
    }
}

pub(crate) fn classify_tools_wire_shape_mismatch(
    status: u16,
    body_text: &str,
    configured_shape: ResolvedToolWireShape,
) -> Option<String> {
    if status != 400 {
        return None;
    }

    let lower = body_text.to_ascii_lowercase();
    let expected_shape =
        if lower.contains("body.tools[0].function") && (lower.contains("missing") || lower.contains("required")) {
            Some(ResolvedToolWireShape::OpenAiFunction)
        } else if lower.contains("input tag function does not match expected custom") {
            Some(ResolvedToolWireShape::AnthropicInputSchema)
        } else {
            None
        }?;

    Some(format!(
        "tools wire shape mismatch: configured tool_wire_shape resolved to {}; upstream appears to expect {}; upstream error: {}",
        configured_shape.as_config_value(),
        expected_shape.as_config_value(),
        body_text
    ))
}

pub(crate) fn preflight_projected_body(
    provider: WireProvider,
    body: &Value,
    tool_count: usize,
    compat: &ProviderCompat,
) -> Result<(), ProjectionError> {
    if let Some(max) = compat.max_tool_count()
        && tool_count > max
    {
        return Err(ProjectionError::ToolLimitExceeded {
            provider,
            count: tool_count,
            max,
        });
    }

    if let Some(max_bytes) = compat.max_request_body_bytes() {
        let bytes = serde_json::to_vec(body)
            .map_err(|error| ProjectionError::SchemaInvalid {
                provider,
                tool_name: "<request-body>".to_string(),
                reason: error.to_string(),
            })?
            .len();
        if bytes > max_bytes {
            return Err(ProjectionError::BodyLimitExceeded {
                provider,
                bytes,
                max_bytes,
            });
        }
    }

    Ok(())
}

#[cfg(test)]
#[path = "projector_test.rs"]
mod projector_test;
