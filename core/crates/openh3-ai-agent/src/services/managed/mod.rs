//! Trusted per-request account resolution. No credential enters aion configuration.
use aion_config::compat::{OpenAiApiMode, ProviderCompat};
pub use aion_providers::ProviderError;
use aion_providers::{LlmProvider, openai::OpenAIProvider};
use aion_types::llm::{LlmEvent, LlmRequest};
use aion_types::message::{ContentBlock, ImageInputCapability, Message, StopReason};
use std::sync::{Arc, Mutex, Weak};
use tokio::sync::{mpsc, watch};
use tokio_util::sync::CancellationToken;

pub(crate) mod diagnostic;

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
        if !self.creation_references && !next.supports_images && has_images(history) {
            return Err(reject(image_unavailable()));
        }
        if self.revoked() {
            return Err(reject(cancelled_error()));
        }
        if previous != next {
            self.engine_selection(next).apply(engine);
            self.selected.send_replace(next);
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
        if self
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
            self.context_limit.and_then(|limit| usize::try_from(limit).ok()),
            self.max_output_tokens.and_then(|limit| u32::try_from(limit).ok()),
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
        if request.model != self.model {
            return Err(ProviderError::Parse(
                "Managed model differs from verified selection".into(),
            ));
        }
        let selection = self.selected();
        let mode = selection.mode;
        let supports_tools = selection.supports_tools;
        let mut projected;
        let request = if self.creation_references && has_images(&request.messages) {
            // Match the pre-vision projection on old chat images without
            // editing the source checkpoint or touching generation MCPs.
            projected = request.clone();
            for message in &mut projected.messages {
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
            &projected
        } else {
            request
        };
        if !self.engine_selection(selection).supports_images && has_images(&request.messages) {
            return Err(image_unavailable());
        }
        if !supports_tools && (!request.tools.is_empty() || has_tool_history(&request.messages)) {
            return Err(ProviderError::Parse(TOOL_CAPABILITY_ERROR.into()));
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
            (credentials, None)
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
        compat.image_input = Some(self.engine_selection(selection).image_input());
        let resolver = self.resolver.clone();
        let owner = self.owner.clone();
        let provider_id = self.provider.clone();
        let model = self.model.clone();
        let lifetime = self.lifetime.clone();
        let retired = self.retired.clone();
        let provider = OpenAIProvider::new_managed(&credentials.key, &credentials.endpoint, mode, compat)?
            .with_managed_retry_guard(move || {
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
            });
        drop(credentials);
        // Child agents and compaction can supply their own output budgets.
        let bounded;
        let request = match selection.max_output_tokens.and_then(|limit| u32::try_from(limit).ok()) {
            Some(limit) if request.max_tokens.is_none_or(|max| max > limit) => {
                bounded = LlmRequest {
                    max_tokens: Some(limit),
                    ..request.clone()
                };
                &bounded
            }
            _ => request,
        };
        let mut upstream = tokio::select! {
            biased;
            _ = self.cancelled() => return Err(cancelled_error()),
            result = async {
                // Managed OpenAI projects synchronously and drives the initial
                // send on its first poll. Release the permit before waiting
                // for network IO, even if the first call is compaction.
                let send = provider.stream(request);
                tokio::pin!(send);
                let started = futures_util::poll!(&mut send);
                drop(permit);
                match started {
                    std::task::Poll::Ready(result) => result,
                    std::task::Poll::Pending => send.await,
                }
            } => result?,
        };
        let (tx, rx) = mpsc::channel(64);
        let lifetime = self.lifetime.clone();
        let retired = self.retired.clone();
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
                        LlmEvent::Error(message) => {
                            let message = if aion_providers::error::ManagedStreamFailure::parse(&message).is_some() {
                                message
                            } else {
                                "Managed provider stream failed".into()
                            };
                            let _ = tx.send(LlmEvent::Error(message)).await;
                            return;
                        }
                        event => {
                            match &event {
                                LlmEvent::TextDelta(delta) => text |= !delta.trim().is_empty(),
                                LlmEvent::ToolUse { id, name, input, .. } => {
                                    if !supports_tools {
                                        let _ = tx.send(LlmEvent::Error(TOOL_CAPABILITY_ERROR.into())).await;
                                        return;
                                    }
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
        Ok(rx)
    }
}

#[cfg(test)]
mod tests;
