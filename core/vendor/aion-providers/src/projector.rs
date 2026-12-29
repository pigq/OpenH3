use aion_config::compat::{self, OpenAiApiMode, ProviderCompat, ToolWireShape};
use aion_config::schema::legalize_json_schema;
use aion_types::llm::{LlmRequest, ThinkingConfig};
use aion_types::message::{ContentBlock, Message, Role, SUPPORTED_IMAGE_MEDIA_TYPES};
use aion_types::tool::{ToolDef, truncate_deferred_description};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::fmt;

use crate::ProviderError;
use crate::openai_responses::PROVIDER_ITEM_OWNER;
use crate::openai_responses_projector::{OpenAiResponsesProjector, recorded_call};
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

/// Managed requests already carry the budget selected for this turn, including
/// any legacy gateway cap. Only custom providers apply compatibility defaults.
pub(crate) fn openai_max_tokens(request: &LlmRequest, compat: &ProviderCompat, managed: bool) -> Option<u32> {
    if managed {
        request.max_tokens.filter(|&tokens| tokens > 0)
    } else {
        request
            .max_tokens
            .or_else(|| compat.default_max_tokens_for_model(&request.model))
    }
}

pub(crate) struct OpenAiProjector;

impl OpenAiProjector {
    pub(crate) fn resolved_tool_wire_shape(compat: &ProviderCompat) -> ResolvedToolWireShape {
        resolve_tool_wire_shape(compat, ResolvedToolWireShape::OpenAiFunction)
    }

    pub(crate) fn project(request: &LlmRequest, compat: &ProviderCompat) -> Result<Value, ProjectionError> {
        let messages = openai_messages::build_messages(&request.messages, &request.system, compat);
        Self::project_with_messages(request, compat, messages, false)
    }

    fn project_with_messages(
        request: &LlmRequest,
        compat: &ProviderCompat,
        messages: Vec<Value>,
        managed_account: bool,
    ) -> Result<Value, ProjectionError> {
        let mut body = json!({
            "model": request.model,
            "stream": true
        });
        body["messages"] = Value::Array(messages);
        if let Some(tokens) = openai_max_tokens(request, compat, managed_account) {
            let field = match compat.max_tokens_field() {
                "max_completion_tokens" => "max_completion_tokens",
                _ if managed_account => "max_tokens",
                field => field,
            };
            body[field] = json!(tokens);
        }

        if compat.include_stream_options() {
            body["stream_options"] = json!({ "include_usage": true });
        }

        let mut tool_count = 0;
        if !request.tools.is_empty() && compat.emit_tools() {
            let tools = project_tools(&request.tools, Self::resolved_tool_wire_shape(compat));
            tool_count = tools.len();
            body["tools"] = Value::Array(tools);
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

        // Compaction sets Disabled internally, but even that vendor extension
        // is outside the managed Chat schema.
        if !managed_account && let Some(thinking) = &request.thinking {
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
    managed_input(messages, mode, None).map(drop)
}

// Only saved history may contain unresolved local references. The host checks
// grants and materializes them before submission. Never project a local path.
fn managed_input(
    messages: &[Message],
    mode: OpenAiApiMode,
    submission: Option<(&str, &ProviderCompat)>,
) -> Result<Vec<Value>, ProviderError> {
    use ProviderError::ManagedHistoryIncompatible as Incompatible;
    let chat = mode == OpenAiApiMode::ChatCompletions;
    let mut wire = Vec::new();
    let mut content = Vec::new();
    if let Some((system, _)) = submission {
        wire.reserve(messages.len() + 1);
        if chat && !system.is_empty() {
            wire.push(openai_messages::message(Role::System, Value::String(system.to_owned())));
        }
    }
    let mut pending = HashSet::new();
    let mut turn = None;
    let mut videos = HashSet::new();
    for message in messages {
        let mut calls = Vec::new();
        // Native video calls and their outputs belong to one assistant round.
        let mut video_calls = HashMap::new();
        if !pending.is_empty() {
            if !matches!(message.role, Role::User | Role::Tool)
                || turn.zip(message.turn_id.as_deref()).is_some_and(|(a, b)| a != b)
            {
                return Err(Incompatible);
            }
            // Legacy calls can lack a turn ID. The first tagged reply still
            // binds all remaining parallel replies to that same turn.
            turn = turn.or(message.turn_id.as_deref());
        }
        let mixed_reply = !pending.is_empty()
            && mode == OpenAiApiMode::Responses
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
                        || video_calls.contains_key(id.as_str())
                        || !pending.insert(id.as_str())
                    {
                        return Err(Incompatible);
                    }
                    turn = message.turn_id.as_deref();
                    let raw = recorded_call(extra);
                    let arguments = submission
                        .map(|_| serde_json::to_string(input))
                        .transpose()
                        .map_err(|_| Incompatible)?;
                    if let Some(raw) = raw
                        && !matches_recorded_call(raw, id, name, input, arguments.as_deref())
                    {
                        return Err(Incompatible);
                    }
                    if let Some(arguments) = arguments {
                        let mut call = openai_messages::function_call(mode, id, name, arguments);
                        if chat {
                            calls.push(call);
                        } else {
                            flush_content(&mut wire, &mut content, message.role, mode);
                            if let Some(raw) = raw {
                                copy_item_fields(raw, &mut call);
                            }
                            wire.push(call);
                        }
                    }
                    continue;
                }
                (
                    Role::User | Role::Tool,
                    ContentBlock::ToolResult {
                        tool_use_id,
                        content: result,
                        is_error,
                    },
                ) => {
                    if !pending.remove(tool_use_id.as_str()) {
                        return Err(Incompatible);
                    }
                    if submission.is_some() {
                        flush_content(&mut wire, &mut content, message.role, mode);
                        // Native protocols have no is_error field on outputs.
                        let output = if *is_error {
                            json!({"is_error":true,"content":result}).to_string()
                        } else {
                            result.clone()
                        };
                        wire.push(openai_messages::function_output(mode, tool_use_id, output));
                    }
                    continue;
                }
                (Role::Assistant, ContentBlock::ProviderItem { provider, item }) => {
                    let reasoning = item["type"] == "reasoning";
                    if provider != PROVIDER_ITEM_OWNER || (chat && reasoning) {
                        continue;
                    }
                    if chat || (reasoning && !valid_reasoning(item)) {
                        return Err(Incompatible);
                    }
                    if !reasoning {
                        check_video_exchange(item, &videos, &pending, &mut video_calls)?;
                    }
                    if submission.is_some() {
                        flush_content(&mut wire, &mut content, message.role, mode);
                        wire.push(if reasoning {
                            response_reasoning(item)
                        } else {
                            response_video(item)
                        });
                    }
                    continue;
                }
                // Untagged private thinking never becomes visible text.
                (Role::Assistant, ContentBlock::Thinking { .. }) => continue,
                (Role::Assistant, ContentBlock::Text { .. })
                    if pending.is_empty() || mode == OpenAiApiMode::Responses => {}
                (Role::User | Role::System, ContentBlock::Text { .. }) if pending.is_empty() || mixed_reply => {}
                (Role::User, ContentBlock::Image { image_url })
                    if submission.is_none_or(|(_, compat)| compat.image_input().supports_images())
                        && (pending.is_empty() || mixed_reply)
                        && valid_image(&image_url.url) => {}
                (Role::User, ContentBlock::ProviderItem { provider, item }) if pending.is_empty() || mixed_reply => {
                    if submission.is_none()
                        && provider == "openh3_managed_media_reference"
                        && valid_media_reference(item, mode)
                    {
                        continue;
                    }
                    if provider != PROVIDER_ITEM_OWNER {
                        return Err(Incompatible);
                    }
                    match item["type"].as_str() {
                        Some("input_audio") if audio_data(item, mode).is_some_and(|(_, data)| valid_base64(data)) => {}
                        Some("input_file") if valid_file(item, mode) => {}
                        Some("input_video_reference")
                            if mode == OpenAiApiMode::Responses
                                && item["execution"] == "client"
                                && videos.insert(nonempty(&item["video_id"]).ok_or(Incompatible)?) => {}
                        _ => return Err(Incompatible),
                    }
                }
                // Chat cannot represent text between calls and their tool replies.
                // A missing result must never be borrowed from a subsequent round.
                _ => return Err(Incompatible),
            }
            if submission.is_some() {
                content.push(block);
            }
        }
        if video_calls.values().any(Option::is_some) {
            return Err(Incompatible);
        }
        if !calls.is_empty() && content.is_empty() {
            wire.push(json!({"role":"assistant"}));
        } else {
            flush_content(&mut wire, &mut content, message.role, mode);
        }
        if !calls.is_empty() {
            wire.last_mut().expect("assistant message was flushed")["tool_calls"] = Value::Array(calls);
        }
    }
    if pending.is_empty() {
        Ok(wire)
    } else {
        Err(Incompatible)
    }
}

fn matches_recorded_call(raw: &Value, id: &str, name: &str, input: &Value, encoded: Option<&str>) -> bool {
    raw["type"] == "function_call"
        && raw["name"] == name
        && raw["call_id"] == id
        && complete_call_fields(raw)
        && raw["arguments"].as_str().is_some_and(|args| {
            // A byte match with the outgoing canonical arguments needs no
            // second JSON tree. Older recordings can differ in spacing or key order.
            Some(args) == encoded || serde_json::from_str::<Value>(args).is_ok_and(|parsed| parsed == *input)
        })
}

type VideoCalls<'a> = HashMap<&'a str, Option<(&'a str, &'a str)>>;

fn check_video_exchange<'a>(
    item: &'a Value,
    videos: &HashSet<&str>,
    pending: &HashSet<&str>,
    video_calls: &mut VideoCalls<'a>,
) -> Result<(), ProviderError> {
    use ProviderError::ManagedHistoryIncompatible as Incompatible;
    let id = item["call_id"].as_str().ok_or(Incompatible)?;
    match item["type"].as_str() {
        Some(kind @ ("video_metadata_call" | "video_read_call"))
            if valid_video_call(item)
                && !videos.is_empty()
                && !pending.contains(id)
                && video_calls
                    .insert(id, Some((kind, item["video_id"].as_str().ok_or(Incompatible)?)))
                    .is_none() => {}
        Some("video_metadata_call_output" | "video_read_call_output") => {
            let (kind, video_id) = video_calls.get_mut(id).and_then(Option::take).ok_or(Incompatible)?;
            // An unavailable reference gets a diagnostic string from the host.
            // Only a known attachment can produce a metadata or media object.
            if item["type"].as_str().and_then(|s| s.strip_suffix("_output")) != Some(kind)
                || item["execution"] != "client"
                || (!item["status"].is_null() && item["status"] != "completed")
                || (nonempty(&item["output"]).is_none()
                    && !(videos.contains(video_id) && valid_video_output(kind, &item["output"])))
            {
                return Err(Incompatible);
            }
        }
        _ => return Err(Incompatible),
    }
    Ok(())
}

fn nonempty(value: &Value) -> Option<&str> {
    value.as_str().filter(|s| !s.trim().is_empty())
}

fn valid_media_reference(item: &Value, mode: OpenAiApiMode) -> bool {
    let Some(path) = nonempty(&item["path"]) else {
        return false;
    };
    let extension = std::path::Path::new(path).extension();
    match item["type"].as_str() {
        Some("image_reference") => true,
        Some("audio_reference") => {
            mode == OpenAiApiMode::Responses
                || extension.is_some_and(|ext| ext.eq_ignore_ascii_case("wav") || ext.eq_ignore_ascii_case("mp3"))
        }
        Some("file_reference") => {
            mode == OpenAiApiMode::Responses || extension.is_some_and(|ext| ext.eq_ignore_ascii_case("pdf"))
        }
        Some("video_reference") => mode == OpenAiApiMode::Responses,
        _ => false,
    }
}

pub(crate) fn valid_video_call(item: &Value) -> bool {
    if nonempty(&item["call_id"]).is_none() || nonempty(&item["video_id"]).is_none() {
        return false;
    }
    match item["type"].as_str() {
        Some("video_metadata_call") => {
            complete_call_fields(item) && (item["execution"].is_null() || item["execution"] == "client")
        }
        Some("video_read_call") => {
            // Validate the same completed client request before local access
            // and replay. The host owns decoder limits and crop validation.
            let Some(start) = item["start_seconds"].as_f64() else {
                return false;
            };
            let Some(modalities) = item["modalities"].as_array() else {
                return false;
            };
            let frames = &item["frames"];
            nonempty(&item["id"]).is_some()
                && item["execution"] == "client"
                && item["status"] == "completed"
                && start >= 0.0
                && item["end_seconds"].as_f64().is_some_and(|end| end > start)
                && (item["compression"].is_null()
                    || item["compression"].as_f64().is_some_and(|n| (0.0..=1.0).contains(&n)))
                && !modalities.is_empty()
                && modalities.iter().all(|mode| match mode.as_str() {
                    Some("audio") => true,
                    Some("frames") => {
                        frames["fps"].as_f64().is_some_and(|fps| fps > 0.0)
                            && frames["size"]["width"].as_u64().is_some_and(|width| width > 0)
                            && frames["size"]["height"].as_u64().is_some_and(|height| height > 0)
                    }
                    _ => false,
                })
        }
        _ => false,
    }
}

fn valid_base64(data: &str) -> bool {
    use base64::{Engine, engine::general_purpose::STANDARD};
    // Validate large attachments in bounded space without keeping decoded bytes.
    let mut scratch = [0; 3072];
    !data.is_empty()
        && data.as_bytes().chunks(4096).enumerate().all(|(index, chunk)| {
            STANDARD
                .decode_slice(chunk, &mut scratch)
                .is_ok_and(|len| len == scratch.len() || index * 4096 + chunk.len() == data.len())
        })
}

fn valid_image(url: &str) -> bool {
    data_url(url).is_some_and(|(mime, data)| SUPPORTED_IMAGE_MEDIA_TYPES.contains(&mime) && valid_base64(data))
}

fn data_url(url: &str) -> Option<(&str, &str)> {
    url.strip_prefix("data:")?.split_once(";base64,")
}

fn valid_video_output(kind: &str, output: &Value) -> bool {
    if kind == "video_metadata_call" {
        return output.is_object();
    }
    // Only the client can supply frame pixels or audio. A saved path or
    // remote URL is not an inline payload and must never leave the client.
    let frames = &output["frames"];
    let audio = &output["audio"];
    (frames.as_array().is_some_and(|parts| !parts.is_empty()) || !audio.is_null())
        && (frames.is_null()
            || frames.as_array().is_some_and(|parts| {
                parts
                    .iter()
                    .all(|part| part["image_url"].as_str().is_some_and(valid_image))
            }))
        && (audio.is_null()
            || audio["audio_url"]
                .as_str()
                .and_then(data_url)
                .is_some_and(|(mime, data)| matches!(mime, "audio/wav" | "audio/mp4") && valid_base64(data)))
}

fn audio_data(item: &Value, mode: OpenAiApiMode) -> Option<(&str, &str)> {
    match (item.get("audio_url"), item.get("input_audio")) {
        (Some(url), None) => {
            let (mime, data) = data_url(url.as_str()?)?;
            let format = match mime {
                "audio/wav" => "wav",
                "audio/mpeg" => "mp3",
                "audio/mp4" | "audio/ogg" | "audio/webm" if mode == OpenAiApiMode::Responses => mime,
                _ => return None,
            };
            Some((format, data))
        }
        (None, Some(audio)) => match audio["format"].as_str()? {
            format @ ("wav" | "mp3") => Some((format, audio["data"].as_str()?)),
            _ => None,
        },
        _ => None,
    }
}

fn valid_file(item: &Value, mode: OpenAiApiMode) -> bool {
    nonempty(&item["filename"]).is_some_and(|name| !name.contains(['/', '\\']))
        && item["file_data"]
            .as_str()
            .and_then(data_url)
            .is_some_and(|(mime, data)| {
                (mime == "application/pdf"
                    || (mode == OpenAiApiMode::Responses
                        && (mime.starts_with("application/") || mime.starts_with("text/"))
                        && mime.bytes().all(|b| b.is_ascii_alphanumeric() || b"/.-+".contains(&b))))
                    && valid_base64(data)
            })
}

fn complete_call_fields(item: &Value) -> bool {
    (item["id"].is_null() || item["id"].is_string()) && (item["status"].is_null() || item["status"] == "completed")
}

pub(crate) fn valid_reasoning(item: &Value) -> bool {
    // Optional output id/status are copied only if strings. The replay
    // payload itself must remain intact even for older stored responses.
    (item["encrypted_content"].is_null() || item["encrypted_content"].is_string())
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

// Rebuild the client exchange instead of echoing provider output. Unlike
// function arguments, video calls have a closed set of nested media fields.
fn response_video(item: &Value) -> Value {
    fn fields(source: &Value, keys: &[&str]) -> Value {
        let mut result = json!({});
        for &key in keys {
            let field = &source[key];
            if field.is_string() || field.is_number() || field.is_boolean() {
                result[key] = field.clone();
            }
        }
        result
    }

    let mut result = fields(item, &["type", "call_id", "execution", "status"]);
    if item["type"] != "video_read_call_output" && item["id"].is_string() {
        result["id"] = item["id"].clone();
    }
    match item["type"].as_str() {
        Some("video_metadata_call") => result["video_id"] = item["video_id"].clone(),
        Some("video_read_call") => {
            result["video_id"] = item["video_id"].clone();
            result["modalities"] = item["modalities"].clone();
            for key in ["start_seconds", "end_seconds", "compression"] {
                if item[key].is_number() {
                    result[key] = item[key].clone();
                }
            }
            let spec = &item["frames"];
            if spec.is_object() {
                let mut frames = fields(spec, &["fps"]);
                if spec["size"].is_object() {
                    frames["size"] = fields(&spec["size"], &["width", "height"]);
                }
                if spec["crop"].is_object() {
                    frames["crop"] = fields(&spec["crop"], &["x", "y", "width", "height"]);
                }
                result["frames"] = frames;
            }
        }
        _ if item["output"].is_string() => result["output"] = item["output"].clone(),
        Some("video_metadata_call_output") => {
            result["output"] = fields(
                &item["output"],
                &["duration_seconds", "width", "height", "source_fps", "has_audio"],
            );
        }
        Some("video_read_call_output") => {
            let output = &item["output"];
            if let Some(frames) = output["frames"].as_array() {
                result["output"]["frames"] = Value::Array(
                    frames
                        .iter()
                        .map(|frame| fields(frame, &["timestamp_seconds", "image_url"]))
                        .collect(),
                );
            }
            if output["audio"].is_object() {
                result["output"]["audio"] = fields(&output["audio"], &["start_seconds", "audio_url"]);
            }
        }
        _ => unreachable!("only validated video calls and outputs are replayed"),
    }
    result
}

pub(crate) fn project_managed(
    request: &LlmRequest,
    compat: &ProviderCompat,
) -> Result<(Value, ResolvedToolWireShape), ProviderError> {
    let mode = compat.openai_api_mode();
    let input = managed_input(&request.messages, mode, Some((&request.system, compat)))?;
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
    let body = match mode {
        OpenAiApiMode::ChatCompletions => OpenAiProjector::project_with_messages(request, compat, input, true),
        OpenAiApiMode::Responses => OpenAiResponsesProjector::project_with_input(request, compat, input, true),
    }
    .map_err(projection_to_provider_error)?;
    Ok((body, ResolvedToolWireShape::OpenAiFunction))
}

fn flush_content(wire: &mut Vec<Value>, blocks: &mut Vec<&ContentBlock>, role: Role, mode: OpenAiApiMode) {
    if blocks.is_empty() {
        return;
    }
    let chat = mode == OpenAiApiMode::ChatCompletions;
    let content = if role == Role::User && (!chat || blocks.iter().any(|b| !matches!(b, ContentBlock::Text { .. }))) {
        Value::Array(
            blocks
                .drain(..)
                .map(|block| match block {
                    ContentBlock::Image { image_url } => openai_messages::image_part(mode, &image_url.url),
                    ContentBlock::Text { text } => openai_messages::text_part(mode, text.clone()),
                    ContentBlock::ProviderItem { item, .. } => project_media(item, chat),
                    _ => unreachable!("only text and validated user media are buffered"),
                })
                .collect(),
        )
    } else if let [ContentBlock::Text { text }] = blocks.as_slice() {
        let text = text.clone();
        blocks.clear();
        Value::String(text)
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
    wire.push(openai_messages::message(role, content));
}

fn project_media(item: &Value, chat: bool) -> Value {
    match item["type"].as_str() {
        Some("input_audio") if chat => {
            let (format, data) = audio_data(item, OpenAiApiMode::ChatCompletions).expect("validated audio");
            json!({"type":"input_audio","input_audio":{"data":data,"format":format}})
        }
        Some("input_audio") => {
            let mut audio = json!({"type":"input_audio"});
            audio["audio_url"] = if let Some(url) = item.get("audio_url") {
                url.clone()
            } else {
                let (format, data) = audio_data(item, OpenAiApiMode::Responses).expect("validated audio");
                let mime = if format == "wav" { "audio/wav" } else { "audio/mpeg" };
                Value::String(format!("data:{mime};base64,{data}"))
            };
            audio
        }
        Some("input_file") if chat => {
            json!({"type":"file","file":{"filename":item["filename"],"file_data":item["file_data"]}})
        }
        Some("input_file") => json!({"type":"input_file","filename":item["filename"],"file_data":item["file_data"]}),
        Some("input_video_reference") => {
            json!({"type":"input_video_reference","execution":"client","video_id":item["video_id"]})
        }
        _ => unreachable!("only validated user media are buffered"),
    }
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
        ResolvedToolWireShape::OpenAiFunction => {
            let mut result = json!({"type":"function"});
            result["function"] = project_openai_function(tool);
            result
        }
        ResolvedToolWireShape::AnthropicInputSchema => project_anthropic_input_schema_tool(tool),
    }
}

pub(crate) fn project_openai_function(tool: &ToolDef) -> Value {
    let (description, parameters) = tool_description_and_schema(tool);
    let mut function = json!({"name":tool.name});
    function["description"] = Value::String(description);
    function["parameters"] = parameters;
    function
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
