//! Trusted per-request account resolution. No credential enters aion configuration.
use aion_config::compat::{OpenAiApiMode, ProviderCompat};
pub use aion_providers::ProviderError;
use aion_providers::{LlmProvider, openai::OpenAIProvider};
use aion_types::llm::{LlmEvent, LlmRequest};
use aion_types::message::{ContentBlock, ImageUrl, Role, StopReason, extension_to_image_media_type};
use base64::Engine as _;
use std::path::Path;
use std::sync::Arc;
use tokio::io::AsyncReadExt;
use tokio::sync::{mpsc, watch};

const OPENAI_RESPONSES_ITEM_OWNER: &str = "openai_responses";
// The account gateway caps a JSON request at 32 MiB. Keep encoded media below
// that limit and leave room for the conversation, tools, and request metadata.
const MAX_MANAGED_MEDIA_DATA_URL_BYTES: usize = 28 * 1024 * 1024;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ManagedInputCapability {
    Image,
    Audio,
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

#[async_trait::async_trait]
impl LlmProvider for ManagedProvider {
    async fn stream(&self, request: &LlmRequest) -> Result<mpsc::Receiver<LlmEvent>, ProviderError> {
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
        let (needs_image, needs_audio) = request_input_capabilities(request);
        for (needed, capability) in [
            (needs_image, ManagedInputCapability::Image),
            (needs_audio, ManagedInputCapability::Audio),
        ] {
            if !needed {
                continue;
            }
            if capability == ManagedInputCapability::Audio && self.mode != OpenAiApiMode::Responses {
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
        let materialized = materialize_managed_media(request).await?;
        let request = materialized.as_ref().unwrap_or(request);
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
        let mut upstream = tokio::select! {
            biased;
            _ = self.cancelled() => return Err(cancelled_error()),
            result = provider.stream(request) => result?,
        };
        let (tx, rx) = mpsc::channel(64);
        let lifetime = self.lifetime.clone();
        tokio::spawn(async move {
            let forward_tx = tx.clone();
            let forwarding = async move {
                let tx = forward_tx;
                let mut terminal = None;
                let mut text = false;
                let mut tools = false;
                while let Some(event) = upstream.recv().await {
                    match event {
                        LlmEvent::Done { .. } => terminal = Some(event),
                        LlmEvent::Error(_) => {
                            let _ = tx.send(LlmEvent::Error("Managed provider stream failed".into())).await;
                            return;
                        }
                        event => {
                            match &event {
                                LlmEvent::TextDelta(delta) => text |= !delta.trim().is_empty(),
                                LlmEvent::ToolUse { id, name, input, .. } => {
                                    if id.trim().is_empty() || name.trim().is_empty() || !input.is_object() {
                                        let _ = tx
                                            .send(LlmEvent::Error(
                                                "Managed provider returned an invalid tool call".into(),
                                            ))
                                            .await;
                                        return;
                                    }
                                    tools = true;
                                }
                                _ => {}
                            }
                            if tx.send(event).await.is_err() {
                                return;
                            }
                        }
                    }
                }
                // Pinned engine consumes EOF as EndTurn and retries EmptyFinal.
                // Hold Done until clean provider-channel completion, protecting compaction
                // consumers that stop reading on Done. Never reparse SSE here.
                let terminal = match terminal {
                    Some(LlmEvent::Done {
                        stop_reason: StopReason::ToolUse,
                        ..
                    }) if !tools => LlmEvent::Error("Managed provider tool response is empty".into()),
                    Some(done) if text || tools => done,
                    _ => LlmEvent::Error("Managed provider response incomplete or empty".into()),
                };
                let _ = tx.send(terminal).await;
            };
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

fn request_input_capabilities(request: &LlmRequest) -> (bool, bool) {
    request
        .messages
        .iter()
        .flat_map(|message| &message.content)
        .fold((false, false), |(image, audio), block| match block {
            ContentBlock::Image { .. } => (true, audio),
            ContentBlock::ProviderItem { provider, item }
                if provider == crate::types::MANAGED_MEDIA_REFERENCE_OWNER =>
            {
                match item.get("type").and_then(serde_json::Value::as_str) {
                    Some(crate::types::MANAGED_IMAGE_REFERENCE_TYPE) => (true, audio),
                    Some(crate::types::MANAGED_AUDIO_REFERENCE_TYPE) => (image, true),
                    _ => (image, audio),
                }
            }
            ContentBlock::ProviderItem { provider, item }
                if provider == OPENAI_RESPONSES_ITEM_OWNER
                    && item.get("type").and_then(serde_json::Value::as_str) == Some("input_audio") =>
            {
                (image, true)
            }
            _ => (image, audio),
        })
}

async fn materialize_managed_media(request: &LlmRequest) -> Result<Option<LlmRequest>, ProviderError> {
    let mut media_bytes = managed_media_data_url_bytes(request)?;
    let has_managed_media = request.messages.iter().any(|message| {
        message.content.iter().any(|block| {
            matches!(
                block,
                ContentBlock::ProviderItem { provider, .. }
                    if provider == crate::types::MANAGED_MEDIA_REFERENCE_OWNER
            )
        })
    });
    if !has_managed_media {
        return Ok(None);
    }

    let mut materialized = request.clone();
    let mut changed = false;
    for message in &mut materialized.messages {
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
            let path = item
                .get("path")
                .and_then(serde_json::Value::as_str)
                .filter(|path| !path.trim().is_empty())
                .ok_or_else(managed_media_request_error)?;
            match item.get("type").and_then(serde_json::Value::as_str) {
                Some(crate::types::MANAGED_IMAGE_REFERENCE_TYPE) => {
                    let Some(mime) = Path::new(path)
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
                    let bytes = read_managed_media(path, max_file_bytes).await?;
                    let image_url = ImageUrl {
                        url: format!(
                            "data:{mime};base64,{}",
                            base64::engine::general_purpose::STANDARD.encode(bytes)
                        ),
                    };
                    reserve_managed_media_bytes(&mut media_bytes, image_url.url.len())?;
                    *block = ContentBlock::Image { image_url };
                    changed = true;
                }
                Some(crate::types::MANAGED_AUDIO_REFERENCE_TYPE) => {
                    let Some(mime) = audio_mime_for_path(path) else {
                        return Err(managed_media_request_error());
                    };
                    let remaining_media_bytes = MAX_MANAGED_MEDIA_DATA_URL_BYTES - media_bytes;
                    let max_file_bytes = max_managed_data_url_file_bytes(mime, remaining_media_bytes);
                    let bytes = read_managed_media(path, max_file_bytes).await?;
                    let audio_url = format!(
                        "data:{mime};base64,{}",
                        base64::engine::general_purpose::STANDARD.encode(bytes)
                    );
                    reserve_managed_media_bytes(&mut media_bytes, audio_url.len())?;
                    *block = ContentBlock::ProviderItem {
                        provider: OPENAI_RESPONSES_ITEM_OWNER.into(),
                        item: serde_json::json!({"type":"input_audio","audio_url":audio_url}),
                    };
                    changed = true;
                }
                _ => return Err(managed_media_request_error()),
            }
        }
    }
    Ok(changed.then_some(materialized))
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
                item.get("audio_url").and_then(serde_json::Value::as_str)
            }
            _ => None,
        };
        if let Some(data_url) = data_url.filter(|value| value.starts_with("data:")) {
            reserve_managed_media_bytes(&mut total, data_url.len())?;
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
