//! Trusted per-request account resolution. No credential enters aion configuration.
use aion_config::compat::{OpenAiApiMode, ProviderCompat};
pub use aion_providers::ProviderError;
use aion_providers::{
    LlmProvider,
    openai::OpenAIProvider,
    provider::{TurnReport, TurnStream},
};
use aion_types::llm::{LlmEvent, LlmRequest};
use aion_types::message::{
    ContentBlock, ImageInputCapability, ImageUrl, Message, Role, StopReason, TokenUsage, extension_to_image_media_type,
};
use aion_types::tool::ToolDef;
use base64::Engine as _;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Weak};
use tokio::io::AsyncReadExt;
use tokio::sync::{mpsc, oneshot, watch};
use tokio_util::sync::CancellationToken;

pub(crate) mod diagnostic;
mod limits;
pub use limits::input_budget;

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

pub fn tool_capability_error() -> ProviderError {
    ProviderError::Parse(TOOL_CAPABILITY_ERROR.into())
}

/// Deliberately neither Debug nor Serialize; scoped to one model request.
pub struct ManagedCredentials {
    endpoint: String,
    key: String,
    supports_tools: Option<bool>,
    supports_images: bool,
}
impl ManagedCredentials {
    pub fn new(endpoint: String, key: String) -> Self {
        Self {
            endpoint,
            key,
            supports_tools: None,
            supports_images: false,
        }
    }

    /// The final local grant check takes place after any token recovery.
    pub fn with_supports_tools(mut self, allowed: bool) -> Self {
        self.supports_tools = Some(allowed);
        self
    }

    pub fn with_supports_images(mut self, allowed: bool) -> Self {
        self.supports_images = allowed;
        self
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

/// Only the verified, execution-relevant part of a catalog row. Prices and
/// display metadata do not alter the running engine.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ManagedModelSelection {
    pub mode: OpenAiApiMode,
    pub supports_tools: bool,
    pub supports_images: bool,
    pub audio_input: bool,
    pub file_input: bool,
    pub video_input: bool,
    pub supports_reasoning_effort: bool,
    pub context_limit: Option<u64>,
    pub max_output_tokens: Option<u64>,
}

/// A single local admission, consumed by the first provider call of a user
/// turn. Like credentials it deliberately has no Debug or Serialize impl.
pub struct ManagedDispatch {
    selection: ManagedModelSelection,
    credentials: ManagedCredentials,
    permit: Box<dyn Send + Sync>,
}

impl ManagedDispatch {
    pub fn new(
        selection: ManagedModelSelection,
        credentials: ManagedCredentials,
        permit: impl Send + Sync + 'static,
    ) -> Self {
        Self {
            selection,
            credentials,
            permit: Box::new(permit),
        }
    }
}

/// The prepared turn is the sole strong owner. Even if the host never runs
/// the engine (local command, setup error or cancellation), dropping the
/// turn releases the grant and credentials. The provider cannot retain them.
pub(crate) struct FirstDispatch(Mutex<Option<ManagedDispatch>>);

/// The composition root bridges this port to the account domain.
#[async_trait::async_trait]
pub trait ManagedCredentialResolver: Send + Sync {
    /// Recheck the pinned grant after backoff. Account adapters must hold
    /// local admission through retry dispatch, without refreshing credentials.
    async fn authorize_retry(
        &self,
        owner: &str,
        provider: &str,
        model: &str,
        selection: ManagedModelSelection,
    ) -> Result<Box<dyn Send + Sync>, ProviderError> {
        if self.supports_tools(owner, provider, model, selection.mode).await? != selection.supports_tools {
            return Err(tool_capability_error());
        }
        if selection.supports_images && !self.authorize_image(owner, provider, model).await? {
            return Err(image_unavailable());
        }
        Ok(Box::new(()))
    }
    /// True only for an adapter which verifies the persisted provider row
    /// and the current account grant together during catalog selection.
    fn authoritative_catalog(&self) -> bool {
        false
    }

    /// Perform credential recovery before acquiring the local catalog permit.
    /// Resolvers without concurrent catalog publication use the pinned path.
    async fn reserve_dispatch(
        &self,
        _owner: &str,
        _provider: &str,
        _model: &str,
        _previous: OpenAiApiMode,
    ) -> Result<Option<ManagedDispatch>, ProviderError> {
        Ok(None)
    }

    /// Called at build and at a new user turn, never by tool continuations.
    /// Only the account adapter may refresh the catalog or change protocol.
    async fn selection(
        &self,
        owner: &str,
        provider: &str,
        model: &str,
        previous: Option<OpenAiApiMode>,
    ) -> Result<ManagedModelSelection, ProviderError> {
        let mode = previous.ok_or_else(|| ProviderError::Parse("Managed model protocol is unverified".into()))?;
        Ok(ManagedModelSelection {
            mode,
            supports_tools: self.supports_tools(owner, provider, model, mode).await?,
            supports_images: false,
            audio_input: false,
            file_input: false,
            video_input: false,
            supports_reasoning_effort: mode != OpenAiApiMode::ChatCompletions,
            context_limit: None,
            max_output_tokens: None,
        })
    }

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
    /// Local gate for a tool dispatch, including after an approval wait.
    async fn authorize_tool(
        &self,
        owner: &str,
        provider: &str,
        model: &str,
        mode: OpenAiApiMode,
    ) -> Result<bool, ProviderError> {
        self.supports_tools(owner, provider, model, mode).await
    }
    /// Recheck local image permission before an image-reading tool runs.
    async fn authorize_image(&self, _owner: &str, _provider: &str, _model: &str) -> Result<bool, ProviderError> {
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
    selected: watch::Sender<ManagedModelSelection>,
    dispatch: Mutex<Weak<FirstDispatch>>,
    lifetime: watch::Receiver<bool>,
    retired: CancellationToken,
    source: Option<openh3_common::HistoricalModelSource>,
    pub(crate) creation_references: bool,
}
impl ManagedProvider {
    pub async fn bind(
        resolver: Arc<dyn ManagedCredentialResolver>,
        owner: String,
        provider: String,
        model: String,
        mode: OpenAiApiMode,
    ) -> Result<Arc<Self>, ProviderError> {
        Self::bind_selected(resolver, owner, provider, model, Some(mode), false).await
    }

    pub(crate) async fn bind_selected(
        resolver: Arc<dyn ManagedCredentialResolver>,
        owner: String,
        provider: String,
        model: String,
        previous: Option<OpenAiApiMode>,
        creation_references: bool,
    ) -> Result<Arc<Self>, ProviderError> {
        let binding = resolver.binding(&owner, &provider).await?;
        let lifetime = binding.lifetime;
        let identity = match binding.identity {
            Some(identity) => {
                if identity.owner != owner
                    || identity.provider_id != provider
                    || identity.subject.is_empty()
                    || identity.issuer.is_empty()
                    || identity.generation < 0
                {
                    return Err(cancelled_error());
                }
                Some(identity)
            }
            None => None,
        };
        let selected = tokio::select! {
            biased;
            _ = cancelled(lifetime.clone()) => return Err(cancelled_error()),
            result = resolver.selection(&owner, &provider, &model, previous) => result?.checked()?,
        };
        if *lifetime.borrow() || lifetime.has_changed().is_err() {
            return Err(cancelled_error());
        }
        let source = identity.map(|identity| openh3_common::HistoricalModelSource::CloudAccount {
            issuer: identity.issuer,
            subject: identity.subject,
            provider_id: provider.clone(),
            model: model.clone(),
            protocol: protocol_name(selected.mode).into(),
        });
        Ok(Arc::new(Self {
            resolver,
            owner,
            provider,
            model,
            selected: watch::channel(selected).0,
            dispatch: Mutex::default(),
            lifetime,
            retired: CancellationToken::new(),
            source,
            creation_references,
        }))
    }

    pub(crate) fn owner(&self) -> &str {
        &self.owner
    }
    pub(crate) fn matches(&self, model: &openh3_common::ProviderWithModel) -> bool {
        self.provider == model.provider_id && self.model == model.model && model.use_model.is_none()
    }
    pub(crate) fn revoked(&self) -> bool {
        self.retired.is_cancelled() || *self.lifetime.borrow() || self.lifetime.has_changed().is_err()
    }
    /// A removed worker may still be referenced by a delayed orchestrator.
    /// Retire this engine without affecting sibling sessions on the same grant.
    pub(crate) fn retire(&self) {
        self.retired.cancel();
        self.take_dispatch();
    }
    pub(crate) fn take_dispatch(&self) -> Option<ManagedDispatch> {
        let slot = self.dispatch.lock().unwrap_or_else(|e| e.into_inner()).upgrade()?;
        slot.0.lock().unwrap_or_else(|e| e.into_inner()).take()
    }
    pub(crate) fn selected(&self) -> ManagedModelSelection {
        *self.selected.borrow()
    }
    /// Engine sessions have independent turn locks, even if a caller supplies
    /// the same initial binding for a fork. Children share the parent's copy.
    pub(crate) fn for_engine(&self, creation_references: bool) -> Arc<Self> {
        Arc::new(Self {
            resolver: self.resolver.clone(),
            owner: self.owner.clone(),
            provider: self.provider.clone(),
            model: self.model.clone(),
            selected: watch::channel(self.selected()).0,
            dispatch: Mutex::default(),
            lifetime: self.lifetime.clone(),
            retired: self.retired.child_token(),
            source: self.source.clone(),
            creation_references: self.creation_references || creation_references,
        })
    }

    /// Keep the original catalog grant for retry checks, but disallow new
    /// image input throughout an explicit creator session and its children.
    pub(crate) fn engine_selection(&self, mut selection: ManagedModelSelection) -> ManagedModelSelection {
        selection.supports_images &= !self.creation_references;
        selection
    }
    pub(crate) async fn prepare(
        &self,
        engine: &mut aion_agent::engine::AgentEngine,
        turn_id: &str,
    ) -> Result<Option<Arc<FirstDispatch>>, crate::AgentError> {
        let previous = self.selected();
        // A host continuation is still part of the same user turn. Only a
        // new turn can obtain a new selection or reserve the initial call.
        let continuation = engine.current_turn_id() == Some(turn_id);
        let admission = if continuation {
            None
        } else {
            self.resolver
                .reserve_dispatch(&self.owner, &self.provider, &self.model, previous.mode)
                .await
                .map_err(|error| diagnostic::binding_error(error, &self.model, Some(previous.mode)))?
        };
        let selected = match &admission {
            Some(dispatch) => Ok(dispatch.selection),
            None if continuation => Ok(previous),
            None => {
                self.resolver
                    .selection(&self.owner, &self.provider, &self.model, Some(previous.mode))
                    .await
            }
        };
        let next = selected
            .and_then(ManagedModelSelection::checked)
            .map_err(|error| diagnostic::binding_error(error, &self.model, Some(previous.mode)))?;
        let reject = |error| diagnostic::binding_error(error, &self.model, Some(next.mode));
        let history = engine
            .turn_history()
            .ok_or_else(|| reject(ProviderError::ManagedHistoryIncompatible))?;
        aion_providers::validate_managed_history(history, next.mode).map_err(reject)?;
        if !next.supports_tools && has_tool_history(history) {
            return Err(reject(ProviderError::Parse(TOOL_CAPABILITY_ERROR.into())));
        }
        let (images, audio, file, video) = request_input_capabilities(history);
        if (audio && !next.audio_input) || (file && !next.file_input) || (video && !next.media_caps().video) {
            return Err(reject(ProviderError::ManagedHistoryIncompatible));
        }
        if !self.creation_references && !next.supports_images && images {
            return Err(reject(image_unavailable()));
        }
        if self.revoked() {
            return Err(reject(cancelled_error()));
        }
        if previous != next {
            self.selected.send_replace(next);
            self.engine_selection(next).apply(engine);
            tracing::info!(
                protocol = protocol_name(next.mode),
                supports_tools = next.supports_tools,
                "Updated managed model binding before user turn"
            );
        }
        Ok(admission.map(|dispatch| {
            let slot = Arc::new(FirstDispatch(Mutex::new(Some(dispatch))));
            *self.dispatch.lock().unwrap_or_else(|e| e.into_inner()) = Arc::downgrade(&slot);
            slot
        }))
    }
    /// No account reads: only facts captured with this binding's lifetime.
    pub fn historical_source(&self, owner: &str) -> Option<openh3_common::HistoricalModelSource> {
        if owner != self.owner || self.revoked() {
            return None;
        }
        let mut source = self.source.clone()?;
        if let openh3_common::HistoricalModelSource::CloudAccount { protocol, .. } = &mut source {
            *protocol = protocol_name(self.selected().mode).into();
        }
        Some(source)
    }
    pub async fn cancelled(&self) {
        tokio::select! {
            _ = self.retired.cancelled() => {}
            _ = cancelled(self.lifetime.clone()) => {}
        }
    }
}

impl ManagedModelSelection {
    pub(crate) fn media_caps(self) -> crate::types::PromptMediaCaps {
        let chat = self.mode == OpenAiApiMode::ChatCompletions;
        crate::types::PromptMediaCaps {
            image: self.supports_images,
            audio: self.audio_input,
            file: self.file_input,
            video: !chat && self.supports_tools && self.video_input,
            audio_wav_mp3_only: chat,
            file_pdf_only: chat,
        }
    }
    pub(crate) fn image_input(self) -> ImageInputCapability {
        if self.supports_images {
            ImageInputCapability::Supported
        } else {
            ImageInputCapability::Unsupported
        }
    }

    fn checked(self) -> Result<Self, ProviderError> {
        // Token arithmetic in the embedded engine uses usize percentages,
        // while the outbound protocol accepts a u32 budget.
        if self.context_limit.is_some() != self.max_output_tokens.is_some()
            || self
                .context_limit
                .is_some_and(|n| n == 0 || n > (usize::MAX / 255) as u64)
            || self.max_output_tokens.is_some_and(|n| {
                n == 0 || n > u64::from(u32::MAX) || self.context_limit.is_some_and(|context| n > context)
            })
        {
            return Err(ProviderError::Api {
                status: 400,
                message: "Managed model capabilities unsupported".into(),
            });
        }
        Ok(self)
    }

    pub(crate) fn apply(self, engine: &mut aion_agent::engine::AgentEngine) {
        engine.bind_openai_turn(
            self.mode,
            self.supports_tools,
            self.image_input(),
            self.max_output_tokens.map(|limit| limit as u32),
        );
    }
}

fn has_tool_history(messages: &[Message]) -> bool {
    messages
        .iter()
        .flat_map(|message| &message.content)
        .any(|block| matches!(block, ContentBlock::ToolUse { .. } | ContentBlock::ToolResult { .. }))
}

fn has_images(messages: &[Message]) -> bool {
    messages
        .iter()
        .flat_map(|message| &message.content)
        .any(|block| matches!(block, ContentBlock::Image { .. }))
}

fn image_unavailable() -> ProviderError {
    ProviderError::Api {
        status: 422,
        message: "Managed image input unavailable".into(),
    }
}

/// The explicit media request owns reference uploads. Automatic account
/// tools in a normal chat have no creation marker.
pub(crate) fn media_creation(name: &str, env: &std::collections::HashMap<String, String>) -> bool {
    matches!(
        name,
        "openh3-image-generation" | "aionui-image-generation" | "openh3-video-media" | "aionui-video-media"
    ) && [
        "OPENH3_CREATION_KIND",
        "AIONUI_CREATION_KIND",
        "OPENH3_CREATION_REQUEST_ID",
        "AIONUI_CREATION_REQUEST_ID",
    ]
    .iter()
    .any(|key| env.get(*key).is_some_and(|value| !value.trim().is_empty()))
}

pub(crate) fn creation_snapshot(servers: &[openh3_api_types::SessionMcpServer]) -> bool {
    servers.iter().any(|server| {
        matches!(&server.transport, openh3_api_types::SessionMcpTransport::Stdio { env, .. }
            if media_creation(&server.name, env))
    })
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
    fn is_managed(&self) -> bool {
        true
    }

    fn configure_compaction(&self, config: &mut aion_config::compact::CompactConfig) {
        self.selected().configure_compaction(&self.model, config);
    }

    async fn authorize_tool(&self, requires_images: bool) -> Result<(), ProviderError> {
        let selected = self.selected();
        if self.revoked() {
            return Err(cancelled_error());
        }
        if !selected.supports_tools
            || !self
                .resolver
                .authorize_tool(&self.owner, &self.provider, &self.model, selected.mode)
                .await?
        {
            return Err(ProviderError::Parse(TOOL_CAPABILITY_ERROR.into()));
        }
        if requires_images
            && (!self.engine_selection(selected).supports_images
                || !self
                    .resolver
                    .authorize_image(&self.owner, &self.provider, &self.model)
                    .await?)
        {
            return Err(image_unavailable());
        }
        if self.revoked() {
            return Err(cancelled_error());
        }
        Ok(())
    }

    async fn stream(&self, request: &LlmRequest) -> Result<mpsc::Receiver<LlmEvent>, ProviderError> {
        Ok(self.stream_turn(request).await?.events)
    }

    async fn stream_turn(&self, request: &LlmRequest) -> Result<TurnStream, ProviderError> {
        if request.model != self.model {
            return Err(ProviderError::Parse(
                "Managed model differs from verified selection".into(),
            ));
        }
        let selection = self.selected();
        let mode = selection.mode;
        let supports_tools = selection.supports_tools;
        let mut request = std::borrow::Cow::Borrowed(request);
        let (images, audio, file, video) = request_input_capabilities(&request.messages);
        if self.creation_references && images {
            for message in &mut request.to_mut().messages {
                let count = message.content.len();
                message
                    .content
                    .retain(|block| !matches!(block, ContentBlock::Image { .. }));
                if message.content.len() < count {
                    message.content.push(ContentBlock::Text {
                        text: "[Image omitted: the selected model does not support vision.]".into(),
                    });
                }
            }
        }
        if !supports_tools && (!request.tools.is_empty() || has_tool_history(&request.messages)) {
            return Err(tool_capability_error());
        }
        let mut video_sources = HashMap::new();
        let mut initial_media_bytes = 0;
        if images || audio || file || video {
            if mode == OpenAiApiMode::Responses && (audio || video) {
                classify_webm(request.to_mut()).await?;
            }
            let (image, audio, file, video) = request_input_capabilities(&request.messages);
            if (video && mode != OpenAiApiMode::Responses)
                || (file && mode == OpenAiApiMode::ChatCompletions && request_has_non_pdf_file(&request))
            {
                return Err(managed_media_request_error());
            }
            let caps = self.engine_selection(selection).media_caps();
            for (needed, granted, capability) in [
                (image, caps.image, ManagedInputCapability::Image),
                (audio, caps.audio, ManagedInputCapability::Audio),
                (file, caps.file, ManagedInputCapability::File),
                (video, caps.video, ManagedInputCapability::Video),
            ] {
                if !needed {
                    continue;
                }
                let allowed = if self.resolver.authoritative_catalog() {
                    granted
                } else {
                    granted
                        || self
                            .resolver
                            .supports_input(&self.owner, &self.provider, &self.model, mode, capability)
                            .await?
                };
                if !allowed {
                    if capability == ManagedInputCapability::Image && has_images(&request.messages) {
                        return Err(image_unavailable());
                    }
                    return Err(ProviderError::Api {
                        status: 403,
                        message: "Managed provider request failed".into(),
                    });
                }
            }
            (video_sources, initial_media_bytes) = materialize_managed_media(request.to_mut(), mode).await?;
            if !video_sources.is_empty() {
                if !supports_tools {
                    return Err(tool_capability_error());
                }
                request.to_mut().tools.push(ToolDef {
                    name: "video_read".into(),
                    description:
                        "Read the requested time range of an attached video, including selected frames and audio."
                            .into(),
                    input_schema: serde_json::json!({"type":"object"}),
                    deferred: false,
                });
            }
        }
        let (credentials, permit) = if let Some(dispatch) = self.take_dispatch() {
            if self.revoked() || dispatch.selection != selection {
                return Err(cancelled_error());
            }
            (dispatch.credentials, Some(dispatch.permit))
        } else {
            let permitted = tokio::select! {
                biased;
                _ = self.cancelled() => return Err(cancelled_error()),
                result = self.resolver.supports_tools(&self.owner, &self.provider, &self.model, mode) => result?,
            };
            if permitted != supports_tools {
                return Err(ProviderError::Parse(TOOL_CAPABILITY_ERROR.into()));
            }
            let credentials = tokio::select! {
                biased;
                _ = self.cancelled() => return Err(cancelled_error()),
                result = self.resolver.resolve(&self.owner, &self.provider, &self.model, mode) => result?,
            };
            let permit = if self.resolver.authoritative_catalog() {
                Some(
                    self.resolver
                        .authorize_retry(&self.owner, &self.provider, &self.model, selection)
                        .await?,
                )
            } else {
                None
            };
            (credentials, permit)
        };
        if credentials
            .supports_tools
            .is_some_and(|granted| granted != selection.supports_tools)
        {
            return Err(ProviderError::Parse(TOOL_CAPABILITY_ERROR.into()));
        }
        if credentials.supports_images != selection.supports_images {
            return Err(image_unavailable());
        }
        let mut compat = ProviderCompat::openai_defaults();
        compat.reasoning.supports_effort = Some(selection.supports_reasoning_effort);
        compat.image_input = Some(self.engine_selection(selection).image_input());
        let resolver = self.resolver.clone();
        let owner = self.owner.clone();
        let provider_id = self.provider.clone();
        let model = self.model.clone();
        let lifetime = self.lifetime.clone();
        let retired = self.retired.clone();
        let renew = move || {
            let resolver = resolver.clone();
            let owner = owner.clone();
            let provider_id = provider_id.clone();
            let model = model.clone();
            let lifetime = lifetime.clone();
            let retired = retired.clone();
            async move {
                if retired.is_cancelled() || *lifetime.borrow() || lifetime.has_changed().is_err() {
                    return Err(cancelled_error());
                }
                let permit = resolver
                    .authorize_retry(&owner, &provider_id, &model, selection)
                    .await?;
                if retired.is_cancelled() || *lifetime.borrow() || lifetime.has_changed().is_err() {
                    return Err(cancelled_error());
                }
                Ok(permit)
            }
        };
        let provider = OpenAIProvider::new_managed(&credentials.key, &credentials.endpoint, mode, compat)?
            .with_managed_retry_guard(renew.clone());
        drop(credentials);
        // Child agents and compaction can supply their own output budgets.
        let output = selection.output_budget(&self.model, request.max_tokens);
        if output != request.max_tokens {
            request.to_mut().max_tokens = output;
        }
        let upstream = tokio::select! {
            biased;
            _ = self.cancelled() => return Err(cancelled_error()),
            result = start_admitted(&provider, &request, permit) => result?,
        };
        let (tx, rx) = mpsc::channel(64);
        let lifetime = self.lifetime.clone();
        let retired = self.retired.clone();
        let mut report = None;
        let replay = (!video_sources.is_empty()).then(|| {
            let (report_tx, report_rx) = oneshot::channel();
            report = Some(report_rx);
            VideoReplay {
                request: request.into_owned(),
                sources: video_sources,
                media_bytes: initial_media_bytes,
                report_tx,
            }
        });
        tokio::spawn(async move {
            let forwarding = forward_managed_stream(provider, upstream, replay, supports_tools, tx.clone(), renew);
            tokio::select! {
                biased;
                _ = async { tokio::select! {
                    _ = cancelled(lifetime) => {}
                    _ = retired.cancelled() => {}
                }} => {
                    // The forwarding future (and upstream receiver) is already
                    // dropped. Deliver an error even if buffered text filled the channel.
                    let _ = tx.send(LlmEvent::Error("Managed account invocation cancelled".into())).await;
                }
                _ = tx.closed() => {}
                _ = forwarding => {}
            }
        });
        Ok(TurnStream { events: rx, report })
    }
}

// Keep the local grant through the first poll, never through a network wait.
async fn start_admitted(
    provider: &OpenAIProvider,
    request: &LlmRequest,
    permit: Option<Box<dyn Send + Sync>>,
) -> Result<mpsc::Receiver<LlmEvent>, ProviderError> {
    let send = provider.stream(request);
    tokio::pin!(send);
    let started = futures_util::poll!(&mut send);
    drop(permit);
    match started {
        std::task::Poll::Ready(result) => result,
        std::task::Poll::Pending => send.await,
    }
}

struct VideoReplay {
    request: LlmRequest,
    sources: HashMap<String, String>,
    media_bytes: usize,
    report_tx: oneshot::Sender<TurnReport>,
}

async fn forward_managed_stream<F>(
    upstream_provider: OpenAIProvider,
    initial_upstream: mpsc::Receiver<LlmEvent>,
    mut replay: Option<VideoReplay>,
    supports_tools: bool,
    tx: mpsc::Sender<LlmEvent>,
    renew: impl Fn() -> F,
) where
    F: std::future::Future<Output = Result<Box<dyn Send + Sync>, ProviderError>>,
{
    let mut video_rounds = 0;
    let mut total_usage = TokenUsage::default();
    let mut next_upstream = Some(initial_upstream);
    let (message, error) = 'turn: loop {
        let mut upstream = match next_upstream.take() {
            Some(upstream) => upstream,
            None => match async {
                let permit = renew().await?;
                start_admitted(
                    &upstream_provider,
                    &replay.as_ref().expect("video continuation").request,
                    Some(permit),
                )
                .await
            }
            .await
            {
                Ok(upstream) => upstream,
                Err(error) => break ("Managed provider stream failed".into(), Some(error)),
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
                LlmEvent::Error(message) => {
                    let message = if aion_providers::error::ManagedStreamFailure::parse(&message).is_some() {
                        message
                    } else {
                        "Managed provider stream failed".into()
                    };
                    break 'turn (message, None);
                }
                LlmEvent::TextDelta(delta) => {
                    saw_text |= !delta.trim().is_empty();
                    if replay.is_some() {
                        assistant_content.push(ContentBlock::Text { text: delta.clone() });
                    }
                    if tx.send(LlmEvent::TextDelta(delta)).await.is_err() {
                        return;
                    }
                }
                LlmEvent::ToolUse { id, name, input, extra } => {
                    if !supports_tools {
                        break 'turn (TOOL_CAPABILITY_ERROR.into(), None);
                    }
                    if id.trim().is_empty() || name.trim().is_empty() || !input.is_object() {
                        break 'turn ("Managed provider returned an invalid tool call".into(), None);
                    }
                    saw_function = true;
                    if replay.is_some() {
                        assistant_content.push(ContentBlock::ToolUse {
                            id: id.clone(),
                            name: name.clone(),
                            input: input.clone(),
                            extra: extra.clone(),
                        });
                    }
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
                    if replay.is_some() {
                        assistant_content.push(ContentBlock::ProviderItem {
                            provider: item_provider.clone(),
                            item: item.clone(),
                        });
                    }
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
            break ("Managed provider response incomplete or empty".into(), None);
        };
        total_usage = add_usage(total_usage, &usage);
        // A length terminal may contain only a cut call. Forward usage even
        // then, without starting video reads or another generation.
        if stop_reason == StopReason::MaxTokens || video_calls.is_empty() {
            if stop_reason == StopReason::ToolUse && !saw_function {
                break ("Managed provider tool response is empty".into(), None);
            }
            if stop_reason != StopReason::MaxTokens && !saw_text && !saw_function {
                break ("Managed provider response incomplete or empty".into(), None);
            }
            if let Some(video) = replay {
                // This one-shot belongs to this stream, never to a shared provider.
                let _ = video.report_tx.send(TurnReport::LastRequest(usage));
            }
            let _ = tx
                .send(LlmEvent::Done {
                    stop_reason,
                    usage: total_usage,
                })
                .await;
            return;
        }
        let Some(video) = replay.as_mut().filter(|_| video_rounds < MAX_MANAGED_VIDEO_READ_ROUNDS) else {
            break ("Managed video reading exceeded its processing limit".into(), None);
        };
        // A revocation while the model was replying must also stop local reads.
        if renew().await.is_err() {
            break ("Managed account invocation cancelled".into(), None);
        }
        let request = &mut video.request;
        for call in video_calls {
            let output = match call.get("type").and_then(Value::as_str) {
                Some("video_metadata_call") => {
                    let video_id = call.get("video_id").and_then(Value::as_str).unwrap_or_default();
                    match video.sources.get(video_id) {
                        Some(path) => match video_read::probe(path).await {
                            Ok(metadata) => video_read::metadata_output(&call, &metadata),
                            Err(message) => video_diagnostic_output(&call, message),
                        },
                        None => video_diagnostic_output(&call, "The attached video is unavailable."),
                    }
                }
                Some("video_read_call") => {
                    let video_id = call.get("video_id").and_then(Value::as_str).unwrap_or_default();
                    match video.sources.get(video_id) {
                        Some(path) => match video_read::read(path, &call).await {
                            Ok(output) => {
                                if let Ok(bytes) = managed_media_json_bytes(&output)
                                    && bytes <= MAX_MANAGED_MEDIA_DATA_URL_BYTES - video.media_bytes
                                {
                                    video.media_bytes += bytes;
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
                _ => break 'turn ("Managed provider returned an invalid video read call".into(), None),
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
    };
    // Preserve completed requests even if the next response is interrupted.
    // Send the report first so the consumer never needs to wait for it.
    if let Some(video) = replay {
        let _ = video.report_tx.send(TurnReport::Interrupted {
            completed: total_usage,
            error,
        });
    }
    let _ = tx.send(LlmEvent::Error(message)).await;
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

fn add_usage(mut left: TokenUsage, right: &TokenUsage) -> TokenUsage {
    left.input_tokens = left.input_tokens.saturating_add(right.input_tokens);
    left.output_tokens = left.output_tokens.saturating_add(right.output_tokens);
    left.cache_creation_tokens = left.cache_creation_tokens.saturating_add(right.cache_creation_tokens);
    left.cache_read_tokens = left.cache_read_tokens.saturating_add(right.cache_read_tokens);
    left
}

fn request_input_capabilities(messages: &[Message]) -> (bool, bool, bool, bool) {
    messages.iter().flat_map(|message| &message.content).fold(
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
