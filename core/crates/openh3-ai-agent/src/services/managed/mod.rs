//! Trusted per-request account resolution. No credential enters aion configuration.
use aion_config::compat::{OpenAiApiMode, ProviderCompat};
pub use aion_providers::ProviderError;
use aion_providers::{LlmProvider, openai::OpenAIProvider};
use aion_types::llm::{LlmEvent, LlmRequest};
use aion_types::message::{
    ContentBlock, ImageUrl, Message, Role, StopReason, TokenUsage, extension_to_image_media_type,
};
use aion_types::tool::ToolDef;
use base64::Engine as _;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use tokio::io::AsyncReadExt;
use tokio::sync::{mpsc, watch};

const OPENAI_RESPONSES_ITEM_OWNER: &str = "openai_responses";
// The account gateway caps a JSON request at 32 MiB. Keep encoded media below
// that limit and leave room for the conversation, tools, and request metadata.
const MAX_MANAGED_MEDIA_DATA_URL_BYTES: usize = 28 * 1024 * 1024;
const MAX_MANAGED_VIDEO_READ_ROUNDS: usize = 8;
static NEXT_MANAGED_VIDEO_ID: AtomicU64 = AtomicU64::new(1);

mod video_read;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ManagedInputCapability {
    Image,
    Audio,
    File,
    Video,
}

pub const MANAGED_KEY_PLACEHOLDER: &str = "openh3-managed-credential-resolver";
pub(crate) const TOOL_CAPABILITY_ERROR: &str = "Managed model tools changed or this text-only model cannot continue tool history; choose a tools-capable model or start a new conversation";

/// Deliberately neither Debug nor Serialize; scoped to one model request.
pub struct ManagedCredentials {
    endpoint: String,
    key: String,
}
impl ManagedCredentials {
    pub fn new(endpoint: String, key: String) -> Self {
        Self { endpoint, key }
    }
}

/// Nonsecret identity tied to the exact lifetime returned by the resolver.
pub struct ManagedAccountIdentity {
    pub owner: String,
    pub issuer: String,
    pub subject: String,
    pub provider_id: String,
    pub generation: i64,
}
pub struct ManagedAccountBinding {
    pub lifetime: watch::Receiver<bool>,
    pub identity: Option<ManagedAccountIdentity>,
}

/// The composition root bridges this port to the account domain.
#[async_trait::async_trait]
pub trait ManagedCredentialResolver: Send + Sync {
    /// Read the verified capability under the same original grant as resolution.
    async fn supports_tools(
        &self,
        owner: &str,
        provider: &str,
        model: &str,
        mode: OpenAiApiMode,
    ) -> Result<bool, ProviderError>;
    async fn supports_input(
        &self,
        _owner: &str,
        _provider: &str,
        _model: &str,
        _mode: OpenAiApiMode,
        _capability: ManagedInputCapability,
    ) -> Result<bool, ProviderError> {
        Ok(false)
    }
    async fn subscribe(&self, owner: &str, provider: &str) -> Result<watch::Receiver<bool>, ProviderError>;
    /// Legacy/test resolvers without authenticated identity stay unavailable.
    async fn binding(&self, owner: &str, provider: &str) -> Result<ManagedAccountBinding, ProviderError> {
        Ok(ManagedAccountBinding {
            lifetime: self.subscribe(owner, provider).await?,
            identity: None,
        })
    }
    async fn resolve(
        &self,
        owner: &str,
        provider: &str,
        model: &str,
        mode: OpenAiApiMode,
    ) -> Result<ManagedCredentials, ProviderError>;
}

/// Shared by the parent engine and native child agents. Its identity/model is immutable.
#[derive(Clone)]
pub struct ManagedProvider {
    resolver: Arc<dyn ManagedCredentialResolver>,
    owner: String,
    provider: String,
    model: String,
    mode: OpenAiApiMode,
    lifetime: watch::Receiver<bool>,
    source: Option<openh3_common::HistoricalModelSource>,
    supports_tools: bool,
}
impl ManagedProvider {
    pub async fn bind(
        resolver: Arc<dyn ManagedCredentialResolver>,
        owner: String,
        provider: String,
        model: String,
        mode: OpenAiApiMode,
    ) -> Result<Arc<Self>, ProviderError> {
        let binding = resolver.binding(&owner, &provider).await?;
        let lifetime = binding.lifetime;
        let source = match binding.identity {
            Some(identity) => {
                if identity.owner != owner
                    || identity.provider_id != provider
                    || identity.subject.is_empty()
                    || identity.issuer.is_empty()
                    || identity.generation < 0
                {
                    return Err(cancelled_error());
                }
                Some(openh3_common::HistoricalModelSource::CloudAccount {
                    issuer: identity.issuer,
                    subject: identity.subject,
                    provider_id: provider.clone(),
                    model: model.clone(),
                    protocol: protocol_name(mode).into(),
                })
            }
            None => None,
        };
        if *lifetime.borrow() {
            return Err(cancelled_error());
        }
        let supports_tools = resolver.supports_tools(&owner, &provider, &model, mode).await?;
        Ok(Arc::new(Self {
            resolver,
            owner,
            provider,
            model,
            mode,
            lifetime,
            source,
            supports_tools,
        }))
    }
    pub fn tool_policy(&self) -> aion_agent::tool_policy::ToolPolicy {
        if self.supports_tools {
            aion_agent::tool_policy::ToolPolicy::Unrestricted
        } else {
            aion_agent::tool_policy::ToolPolicy::allow_only(std::iter::empty::<String>())
        }
    }
    /// No account reads: only facts captured with this binding's lifetime.
    pub fn historical_source(&self, owner: &str) -> Option<openh3_common::HistoricalModelSource> {
        if owner != self.owner || *self.lifetime.borrow() || self.lifetime.has_changed().is_err() {
            return None;
        }
        self.source.clone()
    }
    pub async fn cancelled(&self) {
        cancelled(self.lifetime.clone()).await
    }
}

pub(crate) fn protocol_name(mode: OpenAiApiMode) -> &'static str {
    match mode {
        OpenAiApiMode::ChatCompletions => "chat_completions",
        OpenAiApiMode::Responses => "responses",
    }
}

fn cancelled_error() -> ProviderError {
    ProviderError::Connection("Managed account invocation cancelled".into())
}
async fn cancelled(mut lifetime: watch::Receiver<bool>) {
    loop {
        if *lifetime.borrow_and_update() {
            return;
        }
        if lifetime.changed().await.is_err() {
            return;
        }
    }
}

impl ManagedProvider {
    async fn authorize_request(&self, request: &LlmRequest) -> Result<(), ProviderError> {
        if request.model != self.model {
            return Err(ProviderError::Parse(
                "Managed model differs from verified selection".into(),
            ));
        }
        let supports_tools = tokio::select! {
            biased;
            _ = self.cancelled() => return Err(cancelled_error()),
            result = self.resolver.supports_tools(&self.owner, &self.provider, &self.model, self.mode) => result?,
        };
        if supports_tools != self.supports_tools {
            return Err(ProviderError::Parse(TOOL_CAPABILITY_ERROR.into()));
        }
        let (needs_image, needs_audio, needs_file, needs_video) = request_input_capabilities(request);
        for (needed, capability) in [
            (needs_image, ManagedInputCapability::Image),
            (needs_audio, ManagedInputCapability::Audio),
            (needs_file, ManagedInputCapability::File),
            (needs_video, ManagedInputCapability::Video),
        ] {
            if !needed {
                continue;
            }
            if capability == ManagedInputCapability::Video && self.mode != OpenAiApiMode::Responses {
                return Err(ProviderError::Api {
                    status: 400,
                    message: "Managed provider request failed".into(),
                });
            }
            if capability == ManagedInputCapability::File
                && self.mode == OpenAiApiMode::ChatCompletions
                && request_has_non_pdf_file(request)
            {
                return Err(ProviderError::Api {
                    status: 400,
                    message: "Managed provider request failed".into(),
                });
            }
            let allowed = tokio::select! {
                biased;
                _ = self.cancelled() => return Err(cancelled_error()),
                result = self.resolver.supports_input(
                    &self.owner,
                    &self.provider,
                    &self.model,
                    self.mode,
                    capability,
                ) => result?,
            };
            if !allowed {
                return Err(ProviderError::Api {
                    status: 403,
                    message: "Managed provider request failed".into(),
                });
            }
        }
        if !supports_tools
            && (!request.tools.is_empty()
                || request.messages.iter().any(|message| {
                    message.content.iter().any(|block| {
                        matches!(
                            block,
                            aion_types::message::ContentBlock::ToolUse { .. }
                                | aion_types::message::ContentBlock::ToolResult { .. }
                        )
                    })
                }))
        {
            return Err(ProviderError::Parse(TOOL_CAPABILITY_ERROR.into()));
        }
        Ok(())
    }

    async fn open_stream(
        &self,
        request: &LlmRequest,
    ) -> Result<(OpenAIProvider, mpsc::Receiver<LlmEvent>), ProviderError> {
        let credentials = tokio::select! {
            biased;
            _ = self.cancelled() => return Err(cancelled_error()),
            result = self.resolver.resolve(&self.owner, &self.provider, &self.model, self.mode) => result?,
        };
        let provider = OpenAIProvider::new_managed(
            &credentials.key,
            &credentials.endpoint,
            self.mode,
            ProviderCompat::openai_defaults(),
        )?;
        let events = tokio::select! {
            biased;
            _ = self.cancelled() => Err(cancelled_error()),
            result = provider.stream(request) => result,
        }?;
        Ok((provider, events))
    }
}

#[async_trait::async_trait]
impl LlmProvider for ManagedProvider {
    async fn stream(&self, request: &LlmRequest) -> Result<mpsc::Receiver<LlmEvent>, ProviderError> {
        let mut request = request.clone();
        if self.mode == OpenAiApiMode::Responses {
            classify_webm(&mut request).await?;
        }
        self.authorize_request(&request).await?;
        let (video_sources, initial_media_bytes) = materialize_managed_media(&mut request, self.mode).await?;
        if !video_sources.is_empty() {
            if !self.supports_tools {
                return Err(ProviderError::Parse(TOOL_CAPABILITY_ERROR.into()));
            }
            request.tools.push(ToolDef {
                name: "video_read".into(),
                description: "Read the requested time range of an attached video, including selected frames and audio."
                    .into(),
                input_schema: serde_json::json!({"type":"object"}),
                deferred: false,
            });
        }
        let (upstream_provider, initial_upstream) = self.open_stream(&request).await?;
        let (tx, rx) = mpsc::channel(64);
        let lifetime = self.lifetime.clone();
        let provider = self.clone();
        tokio::spawn(async move {
            let forwarding = forward_managed_stream(
                provider,
                upstream_provider,
                initial_upstream,
                request,
                video_sources,
                initial_media_bytes,
                tx.clone(),
            );
            tokio::select! {
                biased;
                _ = cancelled(lifetime) => {
                    // The forwarding future (and upstream receiver) is already
                    // dropped. Deliver an error even if buffered text filled the channel.
                    let _ = tx.send(LlmEvent::Error("Managed account invocation cancelled".into())).await;
                }
                _ = tx.closed() => {}
                _ = forwarding => {}
            }
        });
        Ok(rx)
    }
}

async fn forward_managed_stream(
    provider: ManagedProvider,
    upstream_provider: OpenAIProvider,
    initial_upstream: mpsc::Receiver<LlmEvent>,
    mut request: LlmRequest,
    video_sources: HashMap<String, String>,
    mut media_bytes: usize,
    tx: mpsc::Sender<LlmEvent>,
) {
    let mut video_rounds = 0;
    let mut total_usage = TokenUsage::default();
    let mut next_upstream = Some(initial_upstream);
    loop {
        let mut upstream = match next_upstream.take() {
            Some(upstream) => upstream,
            None => match async {
                provider.authorize_request(&request).await?;
                tokio::select! {
                    biased;
                    _ = provider.cancelled() => Err(cancelled_error()),
                    result = upstream_provider.stream(&request) => result,
                }
            }
            .await
            {
                Ok(upstream) => upstream,
                Err(_) => {
                    let _ = tx.send(LlmEvent::Error("Managed provider stream failed".into())).await;
                    return;
                }
            },
        };
        let mut terminal = None;
        let mut saw_text = false;
        let mut saw_function = false;
        let mut video_calls = Vec::new();
        let mut assistant_content = Vec::new();
        while let Some(event) = upstream.recv().await {
            match event {
                LlmEvent::Done { stop_reason, usage } => terminal = Some((stop_reason, usage)),
                LlmEvent::Error(_) => {
                    let _ = tx.send(LlmEvent::Error("Managed provider stream failed".into())).await;
                    return;
                }
                LlmEvent::TextDelta(delta) => {
                    saw_text |= !delta.trim().is_empty();
                    assistant_content.push(ContentBlock::Text { text: delta.clone() });
                    if tx.send(LlmEvent::TextDelta(delta)).await.is_err() {
                        return;
                    }
                }
                LlmEvent::ToolUse { id, name, input, extra } => {
                    if id.trim().is_empty() || name.trim().is_empty() || !input.is_object() {
                        let _ = tx
                            .send(LlmEvent::Error("Managed provider returned an invalid tool call".into()))
                            .await;
                        return;
                    }
                    saw_function = true;
                    assistant_content.push(ContentBlock::ToolUse {
                        id: id.clone(),
                        name: name.clone(),
                        input: input.clone(),
                        extra: extra.clone(),
                    });
                    if tx.send(LlmEvent::ToolUse { id, name, input, extra }).await.is_err() {
                        return;
                    }
                }
                LlmEvent::ProviderItem {
                    provider: item_provider,
                    item,
                } if item_provider == OPENAI_RESPONSES_ITEM_OWNER
                    && matches!(
                        item.get("type").and_then(Value::as_str),
                        Some("video_metadata_call" | "video_read_call")
                    ) =>
                {
                    assistant_content.push(ContentBlock::ProviderItem {
                        provider: item_provider,
                        item: item.clone(),
                    });
                    video_calls.push(item);
                }
                LlmEvent::ProviderItem {
                    provider: item_provider,
                    item,
                } => {
                    assistant_content.push(ContentBlock::ProviderItem {
                        provider: item_provider.clone(),
                        item: item.clone(),
                    });
                    if tx
                        .send(LlmEvent::ProviderItem {
                            provider: item_provider,
                            item,
                        })
                        .await
                        .is_err()
                    {
                        return;
                    }
                }
                event => {
                    if tx.send(event).await.is_err() {
                        return;
                    }
                }
            }
        }
        let Some((stop_reason, usage)) = terminal else {
            let _ = tx
                .send(LlmEvent::Error("Managed provider response incomplete or empty".into()))
                .await;
            return;
        };
        total_usage = add_usage(total_usage, usage);
        if video_calls.is_empty() {
            if stop_reason == StopReason::ToolUse && !saw_function {
                let _ = tx
                    .send(LlmEvent::Error("Managed provider tool response is empty".into()))
                    .await;
                return;
            }
            if !saw_text && !saw_function {
                let _ = tx
                    .send(LlmEvent::Error("Managed provider response incomplete or empty".into()))
                    .await;
                return;
            }
            let _ = tx
                .send(LlmEvent::Done {
                    stop_reason,
                    usage: total_usage,
                })
                .await;
            return;
        }
        if video_sources.is_empty() || video_rounds >= MAX_MANAGED_VIDEO_READ_ROUNDS {
            let _ = tx
                .send(LlmEvent::Error(
                    "Managed video reading exceeded its processing limit".into(),
                ))
                .await;
            return;
        }
        for call in video_calls {
            let output = match call.get("type").and_then(Value::as_str) {
                Some("video_metadata_call") => {
                    let video_id = call.get("video_id").and_then(Value::as_str).unwrap_or_default();
                    match video_sources.get(video_id) {
                        Some(path) => match video_read::probe(path).await {
                            Ok(metadata) => video_read::metadata_output(&call, &metadata),
                            Err(message) => video_diagnostic_output(&call, message),
                        },
                        None => video_diagnostic_output(&call, "The attached video is unavailable."),
                    }
                }
                Some("video_read_call") => {
                    let video_id = call.get("video_id").and_then(Value::as_str).unwrap_or_default();
                    match video_sources.get(video_id) {
                        Some(path) => match video_read::read(path, &call).await {
                            Ok(output) => {
                                if let Ok(bytes) = managed_media_json_bytes(&output)
                                    && bytes <= MAX_MANAGED_MEDIA_DATA_URL_BYTES - media_bytes
                                {
                                    media_bytes += bytes;
                                    video_read_output(&call, output)
                                } else {
                                    video_diagnostic_output(
                                        &call,
                                        "The requested video segment is too large. Read a shorter range or fewer frames.",
                                    )
                                }
                            }
                            Err(message) => video_diagnostic_output(&call, message),
                        },
                        None => video_diagnostic_output(&call, "The attached video is unavailable."),
                    }
                }
                _ => {
                    let _ = tx
                        .send(LlmEvent::Error(
                            "Managed provider returned an invalid video read call".into(),
                        ))
                        .await;
                    return;
                }
            };
            assistant_content.push(ContentBlock::ProviderItem {
                provider: OPENAI_RESPONSES_ITEM_OWNER.into(),
                item: output,
            });
        }
        if !assistant_content.is_empty() {
            request.messages.push(Message::new(Role::Assistant, assistant_content));
        }
        video_rounds += 1;
    }
}

fn video_read_output(call: &Value, output: Value) -> Value {
    json!({
        "type": "video_read_call_output",
        "execution": "client",
        "call_id": call["call_id"],
        "status": "completed",
        "output": output,
    })
}

fn video_diagnostic_output(call: &Value, message: &str) -> Value {
    json!({
        "type": if call["type"] == "video_metadata_call" { "video_metadata_call_output" } else { "video_read_call_output" },
        "execution": "client",
        "call_id": call["call_id"],
        "status": "completed",
        "output": message,
    })
}

fn managed_media_json_bytes(output: &Value) -> Result<usize, ProviderError> {
    serde_json::to_vec(output)
        .map(|encoded| encoded.len())
        .map_err(|_| managed_media_request_error())
}

fn add_usage(mut left: TokenUsage, right: TokenUsage) -> TokenUsage {
    left.input_tokens = left.input_tokens.saturating_add(right.input_tokens);
    left.output_tokens = left.output_tokens.saturating_add(right.output_tokens);
    left.cache_creation_tokens = left.cache_creation_tokens.saturating_add(right.cache_creation_tokens);
    left.cache_read_tokens = left.cache_read_tokens.saturating_add(right.cache_read_tokens);
    left
}

fn request_input_capabilities(request: &LlmRequest) -> (bool, bool, bool, bool) {
    request.messages.iter().flat_map(|message| &message.content).fold(
        (false, false, false, false),
        |(image, audio, file, video), block| match block {
            ContentBlock::Image { .. } => (true, audio, file, video),
            ContentBlock::ProviderItem { provider, item }
                if provider == crate::types::MANAGED_MEDIA_REFERENCE_OWNER =>
            {
                match item.get("type").and_then(serde_json::Value::as_str) {
                    Some(crate::types::MANAGED_IMAGE_REFERENCE_TYPE) => (true, audio, file, video),
                    Some(crate::types::MANAGED_AUDIO_REFERENCE_TYPE) => (image, true, file, video),
                    Some(crate::types::MANAGED_FILE_REFERENCE_TYPE) => (image, audio, true, video),
                    Some(crate::types::MANAGED_VIDEO_REFERENCE_TYPE) => (image, audio, file, true),
                    _ => (image, audio, file, video),
                }
            }
            ContentBlock::ProviderItem { provider, item }
                if provider == OPENAI_RESPONSES_ITEM_OWNER
                    && item.get("type").and_then(serde_json::Value::as_str) == Some("input_audio") =>
            {
                (image, true, file, video)
            }
            ContentBlock::ProviderItem { provider, item }
                if provider == OPENAI_RESPONSES_ITEM_OWNER
                    && item.get("type").and_then(serde_json::Value::as_str) == Some("input_file") =>
            {
                (image, audio, true, video)
            }
            ContentBlock::ProviderItem { provider, item }
                if provider == OPENAI_RESPONSES_ITEM_OWNER
                    && item.get("type").and_then(serde_json::Value::as_str) == Some("input_video_reference") =>
            {
                (image, audio, file, true)
            }
            _ => (image, audio, file, video),
        },
    )
}

fn request_has_non_pdf_file(request: &LlmRequest) -> bool {
    request
        .messages
        .iter()
        .flat_map(|message| &message.content)
        .any(|block| {
            let ContentBlock::ProviderItem { provider, item } = block else {
                return false;
            };
            provider == crate::types::MANAGED_MEDIA_REFERENCE_OWNER
                && item.get("type").and_then(serde_json::Value::as_str)
                    == Some(crate::types::MANAGED_FILE_REFERENCE_TYPE)
                && item
                    .get("path")
                    .and_then(serde_json::Value::as_str)
                    .and_then(|path| Path::new(path).extension())
                    .and_then(|extension| extension.to_str())
                    .is_none_or(|extension| !extension.eq_ignore_ascii_case("pdf"))
        })
}

// WebM carries either audio-only recordings or a video track. Resolve this
// locally before checking the exact grant, without changing persisted history.
async fn classify_webm(request: &mut LlmRequest) -> Result<(), ProviderError> {
    for message in &mut request.messages {
        if message.role != Role::User {
            continue;
        }
        for block in &mut message.content {
            let ContentBlock::ProviderItem { provider, item } = block else {
                continue;
            };
            if provider != crate::types::MANAGED_MEDIA_REFERENCE_OWNER
                || !matches!(
                    item["type"].as_str(),
                    Some(crate::types::MANAGED_AUDIO_REFERENCE_TYPE | crate::types::MANAGED_VIDEO_REFERENCE_TYPE)
                )
            {
                continue;
            }
            let Some(path) = item["path"].as_str().filter(|path| {
                Path::new(path)
                    .extension()
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("webm"))
            }) else {
                continue;
            };
            let has_video = video_read::has_video_track(path)
                .await
                .map_err(|_| managed_media_request_error())?;
            classify_webm_reference(item, has_video);
        }
    }
    Ok(())
}

fn classify_webm_reference(item: &mut Value, has_video: bool) {
    item["type"] = json!(if has_video {
        crate::types::MANAGED_VIDEO_REFERENCE_TYPE
    } else {
        crate::types::MANAGED_AUDIO_REFERENCE_TYPE
    });
}

async fn materialize_managed_media(
    request: &mut LlmRequest,
    mode: OpenAiApiMode,
) -> Result<(HashMap<String, String>, usize), ProviderError> {
    let mut media_bytes = managed_media_data_url_bytes(request)?;
    let mut video_sources = HashMap::new();
    for message in &mut request.messages {
        for block in &mut message.content {
            let ContentBlock::ProviderItem { provider, item } = block else {
                continue;
            };
            if provider != crate::types::MANAGED_MEDIA_REFERENCE_OWNER {
                continue;
            }
            if message.role != Role::User {
                return Err(managed_media_request_error());
            }
            let reference_type = item
                .get("type")
                .and_then(serde_json::Value::as_str)
                .map(str::to_owned)
                .ok_or_else(managed_media_request_error)?;
            let path = item
                .get("path")
                .and_then(serde_json::Value::as_str)
                .filter(|path| !path.trim().is_empty())
                .map(str::to_owned)
                .ok_or_else(managed_media_request_error)?;
            match reference_type.as_str() {
                value if value == crate::types::MANAGED_IMAGE_REFERENCE_TYPE => {
                    let Some(mime) = Path::new(&path)
                        .extension()
                        .and_then(|extension| extension.to_str())
                        .and_then(extension_to_image_media_type)
                        .filter(|mime| *mime != "image/svg+xml")
                    else {
                        return Err(managed_media_request_error());
                    };
                    let remaining_media_bytes = MAX_MANAGED_MEDIA_DATA_URL_BYTES - media_bytes;
                    let max_file_bytes = max_managed_data_url_file_bytes(mime, remaining_media_bytes)
                        .min(crate::types::MAX_MANAGED_IMAGE_BYTES as usize);
                    let bytes = read_managed_media(&path, max_file_bytes).await?;
                    let image_url = ImageUrl {
                        url: format!(
                            "data:{mime};base64,{}",
                            base64::engine::general_purpose::STANDARD.encode(bytes)
                        ),
                    };
                    reserve_managed_media_bytes(&mut media_bytes, image_url.url.len())?;
                    *block = ContentBlock::Image { image_url };
                }
                value if value == crate::types::MANAGED_AUDIO_REFERENCE_TYPE => {
                    let Some(mime) = audio_mime_for_path(&path) else {
                        return Err(managed_media_request_error());
                    };
                    let chat_audio_format = match mime {
                        "audio/wav" => Some("wav"),
                        "audio/mpeg" => Some("mp3"),
                        _ => None,
                    };
                    if mode == OpenAiApiMode::ChatCompletions && chat_audio_format.is_none() {
                        return Err(managed_media_request_error());
                    }
                    let remaining_media_bytes = MAX_MANAGED_MEDIA_DATA_URL_BYTES - media_bytes;
                    let max_file_bytes = max_managed_data_url_file_bytes(mime, remaining_media_bytes);
                    let bytes = read_managed_media(&path, max_file_bytes).await?;
                    let encoded = base64::engine::general_purpose::STANDARD.encode(bytes);
                    let encoded_len = encoded.len();
                    let audio_input = match mode {
                        OpenAiApiMode::ChatCompletions => serde_json::json!({
                            "type": "input_audio",
                            "input_audio": {
                                "data": encoded,
                                "format": chat_audio_format.expect("Chat audio format was verified"),
                            },
                        }),
                        OpenAiApiMode::Responses => serde_json::json!({
                            "type": "input_audio",
                            "audio_url": format!("data:{mime};base64,{encoded}"),
                        }),
                    };
                    let sent_bytes = match mode {
                        OpenAiApiMode::ChatCompletions => encoded_len,
                        OpenAiApiMode::Responses => encoded_len + format!("data:{mime};base64,").len(),
                    };
                    reserve_managed_media_bytes(&mut media_bytes, sent_bytes)?;
                    *block = ContentBlock::ProviderItem {
                        provider: OPENAI_RESPONSES_ITEM_OWNER.into(),
                        item: audio_input,
                    };
                }
                value if value == crate::types::MANAGED_FILE_REFERENCE_TYPE => {
                    let Some(mime) = file_mime_for_path(&path, mode) else {
                        return Err(managed_media_request_error());
                    };
                    let remaining_media_bytes = MAX_MANAGED_MEDIA_DATA_URL_BYTES - media_bytes;
                    let max_file_bytes = max_managed_data_url_file_bytes(mime, remaining_media_bytes)
                        .min(crate::types::MAX_MANAGED_FILE_BYTES as usize);
                    let bytes = read_managed_media(&path, max_file_bytes).await?;
                    let filename = Path::new(&path)
                        .file_name()
                        .and_then(|name| name.to_str())
                        .filter(|name| !name.is_empty())
                        .ok_or_else(managed_media_request_error)?;
                    let file_data = format!(
                        "data:{mime};base64,{}",
                        base64::engine::general_purpose::STANDARD.encode(bytes)
                    );
                    reserve_managed_media_bytes(&mut media_bytes, file_data.len())?;
                    *block = ContentBlock::ProviderItem {
                        provider: OPENAI_RESPONSES_ITEM_OWNER.into(),
                        item: serde_json::json!({
                            "type": "input_file",
                            "filename": filename,
                            "file_data": file_data,
                        }),
                    };
                }
                value if value == crate::types::MANAGED_VIDEO_REFERENCE_TYPE => {
                    if mode != OpenAiApiMode::Responses || managed_video_mime(&path).is_none() {
                        return Err(managed_media_request_error());
                    }
                    let video_id = format!(
                        "openh3-video-{}-{}",
                        std::process::id(),
                        NEXT_MANAGED_VIDEO_ID.fetch_add(1, Ordering::Relaxed)
                    );
                    *block = ContentBlock::ProviderItem {
                        provider: OPENAI_RESPONSES_ITEM_OWNER.into(),
                        item: serde_json::json!({
                            "type": "input_video_reference",
                            "execution": "client",
                            "video_id": video_id,
                        }),
                    };
                    video_sources.insert(video_id, path);
                }
                _ => return Err(managed_media_request_error()),
            }
        }
    }
    Ok((video_sources, media_bytes))
}

fn managed_video_mime(path: &str) -> Option<&'static str> {
    match Path::new(path).extension()?.to_str()?.to_ascii_lowercase().as_str() {
        "mp4" | "m4v" | "mov" | "webm" | "mkv" => Some("video/*"),
        _ => None,
    }
}

fn managed_media_data_url_bytes(request: &LlmRequest) -> Result<usize, ProviderError> {
    let mut total = 0;
    for block in request.messages.iter().flat_map(|message| &message.content) {
        let data_url = match block {
            ContentBlock::Image { image_url } => Some(image_url.url.as_str()),
            ContentBlock::ProviderItem { provider, item }
                if provider == OPENAI_RESPONSES_ITEM_OWNER
                    && item.get("type").and_then(serde_json::Value::as_str) == Some("input_audio") =>
            {
                item.get("audio_url")
                    .and_then(serde_json::Value::as_str)
                    .filter(|value| value.starts_with("data:"))
            }
            ContentBlock::ProviderItem { provider, item }
                if provider == OPENAI_RESPONSES_ITEM_OWNER
                    && item.get("type").and_then(serde_json::Value::as_str) == Some("input_file") =>
            {
                item.get("file_data").and_then(serde_json::Value::as_str)
            }
            _ => None,
        };
        if let Some(data_url) = data_url.filter(|value| value.starts_with("data:")) {
            reserve_managed_media_bytes(&mut total, data_url.len())?;
        }
        if let ContentBlock::ProviderItem { provider, item } = block
            && provider == OPENAI_RESPONSES_ITEM_OWNER
            && item.get("type").and_then(serde_json::Value::as_str) == Some("input_audio")
            && let Some(audio_data) = item.pointer("/input_audio/data").and_then(serde_json::Value::as_str)
        {
            reserve_managed_media_bytes(&mut total, audio_data.len())?;
        }
    }
    Ok(total)
}

fn reserve_managed_media_bytes(total: &mut usize, bytes: usize) -> Result<(), ProviderError> {
    *total = total
        .checked_add(bytes)
        .filter(|total| *total <= MAX_MANAGED_MEDIA_DATA_URL_BYTES)
        .ok_or_else(managed_media_too_large_error)?;
    Ok(())
}

async fn read_managed_media(path: &str, max_bytes: usize) -> Result<Vec<u8>, ProviderError> {
    let path = Path::new(path);
    if !path.is_absolute() {
        return Err(managed_media_request_error());
    }
    let file = tokio::fs::File::open(path)
        .await
        .map_err(|_| managed_media_request_error())?;
    let metadata = file.metadata().await.map_err(|_| managed_media_request_error())?;
    if !metadata.is_file() {
        return Err(managed_media_request_error());
    }
    if metadata.len() > max_bytes as u64 {
        return Err(managed_media_too_large_error());
    }
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    file.take(max_bytes as u64 + 1)
        .read_to_end(&mut bytes)
        .await
        .map_err(|_| managed_media_request_error())?;
    if bytes.len() > max_bytes {
        return Err(managed_media_too_large_error());
    }
    Ok(bytes)
}

fn audio_mime_for_path(path: &str) -> Option<&'static str> {
    let extension = Path::new(path).extension()?.to_str()?;
    if extension.eq_ignore_ascii_case("wav") {
        Some("audio/wav")
    } else if extension.eq_ignore_ascii_case("mp3") {
        Some("audio/mpeg")
    } else if extension.eq_ignore_ascii_case("m4a") {
        Some("audio/mp4")
    } else if extension.eq_ignore_ascii_case("webm") {
        Some("audio/webm")
    } else if extension.eq_ignore_ascii_case("ogg") {
        Some("audio/ogg")
    } else {
        None
    }
}

fn file_mime_for_path(path: &str, mode: OpenAiApiMode) -> Option<&'static str> {
    let extension = Path::new(path).extension()?.to_str()?.to_ascii_lowercase();
    match extension.as_str() {
        "pdf" => Some("application/pdf"),
        _ if mode == OpenAiApiMode::ChatCompletions => None,
        "txt" => Some("text/plain"),
        "md" | "markdown" => Some("text/markdown"),
        "csv" => Some("text/csv"),
        "json" => Some("application/json"),
        "html" | "htm" => Some("text/html"),
        "xml" => Some("application/xml"),
        "doc" => Some("application/msword"),
        "docx" => Some("application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
        "ppt" => Some("application/vnd.ms-powerpoint"),
        "pptx" => Some("application/vnd.openxmlformats-officedocument.presentationml.presentation"),
        "xls" => Some("application/vnd.ms-excel"),
        "xlsx" => Some("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"),
        _ => None,
    }
}

fn max_managed_data_url_file_bytes(mime: &str, data_url_budget_bytes: usize) -> usize {
    let prefix_bytes = format!("data:{mime};base64,").len();
    ((data_url_budget_bytes.saturating_sub(prefix_bytes)) / 4) * 3
}

fn managed_media_request_error() -> ProviderError {
    ProviderError::Api {
        status: 400,
        message: "Managed provider request failed".into(),
    }
}

fn managed_media_too_large_error() -> ProviderError {
    ProviderError::Api {
        status: 413,
        message: "Managed provider request failed".into(),
    }
}

#[cfg(test)]
mod tests;
