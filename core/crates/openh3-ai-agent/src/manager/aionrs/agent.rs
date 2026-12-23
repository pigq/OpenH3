use std::collections::HashMap;
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::{Arc, RwLock};
use std::time::Duration;

use aion_agent::bootstrap::AgentBootstrap;
use aion_agent::engine::AgentEngine;
use aion_agent::output::OutputSink;
use aion_agent::session::Session;
use aion_config::compat::ProviderCompat;
use aion_config::config::{CliArgs, Config, McpServerConfig, ProviderType};
use aion_mcp::manager::McpManager;
use aion_mcp::manager::{McpConnectionState, McpServerStatus};
use aion_protocol::ToolApprovalManager;
use aion_protocol::commands::SessionMode;
use openh3_api_types::{
    AcpConfigOptionDto, AcpConfigSelectOptionDto, AgentModeResponse, ConfigOptionConfirmation,
    ConversationMcpRuntimeState, ConversationMcpRuntimeStatus, GetConfigOptionsResponse, SetConfigOptionResponse,
    SlashCommandItem,
};
use openh3_common::approval::{ApprovalCategory, ApprovalScope, command_scope};
use openh3_common::{
    AgentKillReason, AgentType, Confirmation, ConversationStatus, ErrorChain, TimestampMs, generate_short_id, now_ms,
};
use serde_json::Value;
use tokio::sync::{Mutex, Notify, OwnedMutexGuard, broadcast, futures::OwnedNotified};
use tokio::time::timeout;
use tracing::{debug, error, info, warn};

use crate::agent_runtime::AgentRuntime;
use crate::agent_task::IAgentTask;
use crate::capability::backend_output_sink::BackendOutputSink;
use crate::capability::backend_protocol_sink::BackendProtocolSink;
use crate::capability::image_input::resolve_image_input_capability;
use crate::dev_prompt_dump::{AgentFinalInputDump, dump_agent_final_input};
use crate::error::AgentError;
use crate::protocol::events::AgentStreamEvent;
use crate::protocol::send_error::AgentSendError;
use crate::services::document::ReadDocument;
use crate::services::managed::ManagedProvider;
use crate::services::provider_stream::RecoveringProvider;
use crate::types::{AionrsResolvedConfig, SendMessageData};

use super::capabilities::{CapabilityProvider, SessionCapabilities};
use super::content::build_content_blocks;
use super::error::{aionrs_engine_error_to_send_error, aionrs_runtime_error_summary, managed_send_error};
use super::questions::Questions;

fn resolve_aionui_config(cli_args: &CliArgs) -> Result<Config, AgentError> {
    let mut config =
        Config::resolve(cli_args).map_err(|e| AgentError::internal(format!("Config resolve failed: {e}")))?;

    // Mirror the effective native Read confirmation rule in this embedded
    // session only. Provider tool policy and registry collision checks still apply.
    let allowed = &mut config.tools.allow_list;
    if allowed.iter().any(|name| name == "Read") {
        // Both are native read operations. ToolSearch only selects metadata
        // from the current policy. An actual tool call has its own approval.
        for name in [ReadDocument::NAME, "ToolSearch"] {
            if !allowed.iter().any(|n| n == name) {
                allowed.push(name.to_owned());
            }
        }
    }

    // AionUi owns the embedded runtime policy. Standalone aionrs max-token
    // settings must not leak in from global or workspace config files.
    config.max_tokens = None;
    let default_transport = match config.provider {
        ProviderType::Anthropic | ProviderType::Vertex => ProviderCompat::anthropic_defaults().transport,
        ProviderType::OpenAI => ProviderCompat::openai_defaults().transport,
        ProviderType::Bedrock => ProviderCompat::bedrock_defaults().transport,
    };
    config.compat.transport.default_max_tokens = default_transport.default_max_tokens;
    config.compat.transport.model_max_tokens = default_transport.model_max_tokens;

    Ok(config)
}

#[derive(Clone, Debug)]
struct AionrsFinalInputDumpContext {
    dump_dir: PathBuf,
    provider: String,
    model: String,
    base_url: Option<String>,
    system_prompt: Option<String>,
    session_mode: Option<String>,
    skills: Vec<String>,
    mcp_servers: HashMap<String, McpServerConfig>,
    runtime_env: Vec<(String, String)>,
}

fn build_aionrs_final_input_dump_value(
    conversation_id: &str,
    workspace: &str,
    context: &AionrsFinalInputDumpContext,
    data: &SendMessageData,
) -> Value {
    serde_json::json!({
        "kind": "aionrs-final-input",
        "backend": "aionrs",
        "conversation_id": conversation_id,
        "session_id": "none",
        "msg_id": data.msg_id,
        "turn_id": data.turn_id.as_deref().unwrap_or("none"),
        "input": {
            "system_prompt": context.system_prompt.as_deref(),
            "user_content": &data.content,
        },
        "resolved_context": {
            "provider": &context.provider,
            "model": &context.model,
            "base_url": context.base_url.as_deref(),
            "workspace": {
                "path": workspace,
            },
            "session_mode": context.session_mode.as_deref(),
            "skills": &context.skills,
            "mcp_servers": serde_json::to_value(&context.mcp_servers).unwrap_or(Value::Null),
            "runtime_env": &context.runtime_env,
        },
    })
}

/// The relay stamps provenance and starts the send in separate async steps.
/// Hold the same lock and cancellation registration across that gap.
pub(crate) struct ManagedTurn {
    pub(crate) turn_id: String,
    pub(crate) interactive: bool,
    dispatch: Option<Arc<crate::managed::FirstDispatch>>,
    engine: Option<OwnedMutexGuard<AgentEngine>>,
    cancel: Pin<Box<OwnedNotified>>,
}

impl ManagedTurn {
    pub(crate) fn cancelled(&self) -> bool {
        self.engine.is_none()
    }
}

pub struct AionrsAgentManager {
    managed_provider: Option<Arc<ManagedProvider>>,
    byok_source: Option<(String, openh3_common::HistoricalModelSource)>,
    resolved_model: String,
    resolved_protocol: String,
    runtime: AgentRuntime,
    engine: Arc<Mutex<AgentEngine>>,
    attachment_refs: Arc<RwLock<Vec<PathBuf>>>,
    /// Static slash command metadata captured at bootstrap so UI lookups do
    /// not wait behind an active `engine.run()` turn.
    slash_commands: Vec<SlashCommandItem>,
    /// Holds `Arc<McpManager>` instances alive for the duration of this agent's
    /// lifetime. The managers are not accessed after construction — they exist
    /// solely so their underlying MCP connections outlive the engine's event
    /// loop. Rust drops them here, in field-declaration order, after `engine`
    /// and `runtime` are dropped. See the explicit `Drop` impl below.
    #[allow(dead_code)] // intentional: lifetime-extension only; see Drop impl
    mcp_managers: Vec<Arc<McpManager>>,
    /// Safe runtime connection diagnostics for the MCP servers used by this
    /// agent. This is a bootstrap snapshot; querying it never reconnects or
    /// creates a task.
    mcp_statuses: Vec<ConversationMcpRuntimeStatus>,
    approval_manager: Arc<ToolApprovalManager>,
    permission_sink: Arc<BackendProtocolSink>,
    questions: Option<Arc<Questions>>,
    final_input_dump: Option<AionrsFinalInputDumpContext>,
    /// Signalled by `cancel()` to abort an in-flight `engine.run()` via
    /// `tokio::select!` in `send_message()`.
    cancel_notify: Arc<Notify>,
    /// Signalled after an in-flight turn emits its terminal event.
    turn_finished_notify: Arc<Notify>,
}

impl Drop for AionrsAgentManager {
    fn drop(&mut self) {
        // McpManagers are held alive by the `mcp_managers` field specifically
        // so they outlive the agent's event loop. No explicit cleanup is needed
        // here — the Arc drop path releases each McpManager's underlying MCP
        // connection. This impl exists to document the intentional Drop-order
        // semantics rather than as a lint escape hatch.
    }
}

impl AionrsAgentManager {
    pub(crate) fn with_paperbanana(mut self, tool: Box<dyn aion_tools::Tool>) -> Result<Self, AgentError> {
        let registry = Arc::get_mut(&mut self.engine)
            .ok_or_else(|| AgentError::internal("Aionrs engine in use during bootstrap"))?
            .get_mut()
            .registry_mut();
        if registry.get(tool.name()).is_some() {
            return Err(AgentError::internal("PaperBanana tool name conflict"));
        }
        registry.register(tool);
        Ok(self)
    }

    pub(crate) fn with_byok_source(mut self, owner: String, provider_id: String, provider: String) -> Self {
        self.byok_source = Some((
            owner,
            openh3_common::HistoricalModelSource::Byok {
                provider_id,
                provider,
                model: self.resolved_model.clone(),
                protocol: self.resolved_protocol.clone(),
            },
        ));
        self
    }
    pub fn historical_source(&self, owner: &str) -> Option<openh3_common::HistoricalModelSource> {
        if let Some(provider) = &self.managed_provider {
            return provider.historical_source(owner);
        }
        self.byok_source
            .as_ref()
            .filter(|(bound_owner, _)| bound_owner == owner)
            .map(|(_, source)| source.clone())
    }

    pub(crate) fn accepts_selection(&self, context: &crate::session_context::AgentSessionContext) -> bool {
        self.managed_provider.as_ref().is_none_or(|provider| {
            provider.matches(&context.model) && !provider.revoked()
                && matches!(&context.kind, crate::session_context::AgentSessionKind::Aionrs(native)
                    if provider.creation_references == crate::managed::creation_snapshot(&native.config.session_mcp_servers))
        })
    }

    pub(crate) async fn reserve_turn(&self, owner: &str, turn_id: &str) -> Result<Option<ManagedTurn>, AgentError> {
        let Some(provider) = &self.managed_provider else {
            return Ok(None);
        };
        if owner != provider.owner() || turn_id.trim().is_empty() {
            return Err(AgentError::bad_request("Mismatched managed turn identity"));
        }
        let mut cancel = Box::pin(self.cancel_notify.clone().notified_owned());
        let (engine, dispatch) = tokio::select! {
            biased;
            _ = &mut cancel => (None, None),
            _ = provider.cancelled() => return Err(AgentError::unauthorized("Managed account authentication required")),
            result = async {
                let mut engine = self.engine.clone().lock_owned().await;
                let dispatch = provider.prepare(&mut engine, turn_id).await?;
                Ok::<_, AgentError>((Some(engine), dispatch))
            } => result?,
        };
        Ok(Some(ManagedTurn {
            turn_id: turn_id.into(),
            interactive: false,
            dispatch,
            engine,
            cancel,
        }))
    }

    pub async fn new(
        conversation_id: String,
        workspace: String,
        config_extra: AionrsResolvedConfig,
        resume_session: Option<Session>,
    ) -> Result<Self, AgentError> {
        Self::new_with_skill_dirs(conversation_id, workspace, config_extra, resume_session, Vec::new()).await
    }

    pub(crate) async fn new_with_skill_dirs(
        conversation_id: String,
        workspace: String,
        config_extra: AionrsResolvedConfig,
        resume_session: Option<Session>,
        _skill_dirs: Vec<PathBuf>,
    ) -> Result<Self, AgentError> {
        Self::new_with_managed_provider(
            conversation_id,
            workspace,
            config_extra,
            resume_session,
            _skill_dirs,
            None,
        )
        .await
    }

    /// Inject an account-bound provider without storing its credentials in configuration.
    pub async fn new_with_managed_provider(
        conversation_id: String,
        workspace: String,
        config_extra: AionrsResolvedConfig,
        resume_session: Option<Session>,
        _skill_dirs: Vec<PathBuf>,
        managed_provider: Option<Arc<ManagedProvider>>,
    ) -> Result<Self, AgentError> {
        Self::new_with_approvals(
            conversation_id,
            workspace,
            config_extra,
            resume_session,
            _skill_dirs,
            managed_provider,
            None,
            HashMap::new(),
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn new_with_approvals(
        conversation_id: String,
        workspace: String,
        config_extra: AionrsResolvedConfig,
        resume_session: Option<Session>,
        _skill_dirs: Vec<PathBuf>,
        managed_provider: Option<Arc<ManagedProvider>>,
        approval_context: Option<crate::approval::ApprovalContext>,
        server_ids: HashMap<String, String>,
    ) -> Result<Self, AgentError> {
        let creation_references = managed_provider.is_some()
            && config_extra.extra_mcp_servers.iter().any(|(name, server)| {
                server
                    .env
                    .as_ref()
                    .is_some_and(|env| crate::managed::media_creation(name, env))
            });
        let managed_provider = managed_provider.map(|provider| provider.for_engine(creation_references));
        let runtime = AgentRuntime::new(conversation_id.clone(), workspace.clone(), 128);
        let sink: Arc<dyn OutputSink> = Arc::new(BackendOutputSink::new(runtime.event_sender()));
        let runtime_env = config_extra.runtime_env.clone();
        let image_input_override = managed_provider
            .as_ref()
            .map(|provider| provider.engine_selection(provider.selected()).image_input())
            .or(config_extra.compat_overrides.image_input);
        let image_input_capability = image_input_override.unwrap_or_else(|| {
            resolve_image_input_capability(
                &config_extra.provider,
                config_extra.base_url.as_deref(),
                &config_extra.model,
            )
        });
        info!(
            conversation_id = %conversation_id,
            provider = %config_extra.provider,
            model = %config_extra.model,
            image_input_capability = ?image_input_capability,
            image_input_source = if managed_provider.is_some() { "managed_catalog" } else if image_input_override.is_some() { "provider_settings" } else { "catalog" },
            "Resolved image input capability for Aionrs model"
        );
        let final_input_dump = config_extra
            .prompt_dump_dir
            .clone()
            .map(|dump_dir| AionrsFinalInputDumpContext {
                dump_dir,
                provider: config_extra.provider.clone(),
                model: config_extra.model.clone(),
                base_url: config_extra.base_url.clone(),
                system_prompt: config_extra.system_prompt.clone(),
                session_mode: config_extra.session_mode.clone(),
                skills: config_extra.skills.clone(),
                mcp_servers: config_extra.extra_mcp_servers.clone(),
                runtime_env: config_extra.runtime_env.clone(),
            });

        let cli_args = CliArgs {
            provider: Some(config_extra.provider.clone()),
            api_key: Some(config_extra.api_key.clone()),
            base_url: config_extra.base_url.clone(),
            model: Some(config_extra.model.clone()),
            max_tokens: None,
            max_turns: config_extra.max_turns,
            max_tool_call_malformed_turns: config_extra.max_tool_call_malformed_turns,
            max_tool_call_failure_turns: config_extra.max_tool_call_failure_turns,
            system_prompt: config_extra.system_prompt.clone(),
            profile: None,
            auto_approve: config_extra.session_mode.as_deref() == Some("yolo"),
            thinking: None,
            thinking_budget: None,
            project_dir: Some(PathBuf::from(&workspace)),
        };

        let mut config = resolve_aionui_config(&cli_args)?;
        if managed_provider.is_some() {
            // Asking cannot approve another tool. Never require an additional
            // permission card merely to show a question.
            config.tools.allow_list.push(Questions::NAME.to_owned());
        }

        // Backend-specific overrides
        config.bedrock = config_extra.bedrock_config;
        config.session.enabled = true;
        config.session.directory = config_extra.session_directory.to_string_lossy().into_owned();
        config.compat.image_input = Some(image_input_capability);

        if let Some(mode) = config_extra.compat_overrides.openai_api_mode {
            config.compat.transport.openai_api_mode = Some(mode);
        }
        if let Some(field) = config_extra.compat_overrides.max_tokens_field {
            config.compat.transport.max_tokens_field = Some(field);
        }
        if let Some(path) = config_extra.compat_overrides.api_path {
            config.compat.transport.api_path = Some(path);
        }

        if !config_extra.extra_mcp_servers.is_empty() {
            config.mcp.servers.extend(config_extra.extra_mcp_servers.clone());
        }

        let is_resume = resume_session.is_some();
        let provider_label = config.provider_label.clone();

        // Capture the same final config passed to the native provider, including
        // project/global compatibility and explicit factory overrides.
        let resolved_model = config.model.clone();
        let resolved_protocol = match config.provider {
            ProviderType::OpenAI => crate::services::managed::protocol_name(config.compat.openai_api_mode()),
            ProviderType::Anthropic => "anthropic",
            ProviderType::Bedrock => "bedrock",
            ProviderType::Vertex => "vertex",
        }
        .to_owned();
        let provider: Arc<dyn aion_providers::LlmProvider> = match &managed_provider {
            Some(provider) => provider.clone(),
            None => Arc::new(RecoveringProvider::from_config(&config)),
        };
        let capability_snapshot = Arc::new(RwLock::new(Vec::new()));
        let provider = Arc::new(CapabilityProvider {
            inner: provider,
            snapshot: capability_snapshot.clone(),
        });
        let mut bootstrap = AgentBootstrap::new(config, &workspace, sink)
            .provider(provider)
            .structured_children(managed_provider.is_some())
            .runtime_env(runtime_env)
            .extra_skill_dirs(_skill_dirs);
        if managed_provider.is_some() {
            bootstrap = bootstrap.switchable_tools();
        }
        if let Some(session) = resume_session {
            info!(
                conversation_id = %conversation_id,
                session_id = %session.id,
                message_count = session.messages.len(),
                "Resuming aionrs session"
            );
            bootstrap = bootstrap.resume(session);
        }

        let result = bootstrap
            .build()
            .await
            .map_err(|e| AgentError::internal(format!("Agent bootstrap failed: {e}")))?;

        let mcp_statuses = result
            .mcp_managers
            .iter()
            .flat_map(|manager| manager.server_statuses())
            .map(map_mcp_status)
            .collect();

        let mut engine = result.engine;
        let questions = if let Some(provider) = &managed_provider {
            if engine.registry_mut().get(Questions::NAME).is_some() {
                return Err(AgentError::internal("AskUser tool name conflict"));
            }
            let questions = Questions::new(conversation_id.clone(), runtime.event_sender());
            engine.registry_mut().register(questions.tool());
            provider.engine_selection(provider.selected()).apply(&mut engine);
            Some(questions)
        } else {
            None
        };
        if engine.registry_mut().get(ReadDocument::NAME).is_some() {
            return Err(AgentError::internal("ReadDocument tool name conflict"));
        }
        let attachment_refs = Arc::new(RwLock::new(Vec::new()));
        engine.registry_mut().register(Box::new(ReadDocument::new(
            PathBuf::from(&workspace),
            attachment_refs.clone(),
        )));
        engine
            .registry_mut()
            .register(Box::new(SessionCapabilities(capability_snapshot.clone())));
        engine.set_initial_reasoning_effort(config_extra.thought_level);
        if !is_resume && let Err(e) = engine.init_session(&provider_label, &workspace, Some(&conversation_id)) {
            // A concurrent/repeated builder may have initialized this
            // conversation between load and init. Reusing that persisted
            // session is safe; genuine storage failures still reject the
            // agent so we never run while claiming persistence exists.
            if e.to_string().contains("already exists") {
                // The engine has no current_session after init_session
                // fails. Continuing here would make the first turn appear
                // healthy while every later save silently has nothing to
                // persist. Let the factory reload the session and build a
                // resumed engine instead.
                warn!(
                    conversation_id = %conversation_id,
                    error = %ErrorChain(&*e),
                    "Aionrs session initialization raced with another builder"
                );
                return Err(AgentError::internal(format!(
                    "Aionrs session initialization raced: session already exists: {e}"
                )));
            } else {
                error!(
                    conversation_id = %conversation_id,
                    error = %ErrorChain(&*e),
                    "Failed to initialize Aionrs session"
                );
                return Err(AgentError::internal(format!(
                    "Aionrs session initialization failed: {e}"
                )));
            }
        }

        let approval_manager = Arc::new(ToolApprovalManager::new());

        if let Some(mode_str) = &config_extra.session_mode {
            let mode = parse_session_mode(mode_str);
            approval_manager.set_mode(mode);
            info!(
                conversation_id = %conversation_id,
                session_mode = mode_str,
                "Aionrs initial session mode applied"
            );
        }

        let origins = result
            .mcp_tool_origins
            .into_iter()
            .filter_map(|(display, (server_name, tool_name))| {
                let server_id = server_ids.get(&server_name)?.clone();
                Some((
                    display,
                    ApprovalScope::McpTool {
                        server_id,
                        server_name,
                        tool_name,
                    },
                ))
            })
            .collect();
        let permission_sink = Arc::new(BackendProtocolSink::new(
            runtime.event_sender(),
            approval_manager.clone(),
            approval_context,
            origins,
        ));
        engine.set_approval_manager(approval_manager.clone());
        engine.set_approval_lookup(permission_sink.clone());
        engine.set_protocol_writer(permission_sink.clone());
        let slash_commands = engine
            .slash_command_list()
            .into_iter()
            .map(|(command, description)| SlashCommandItem {
                command,
                description,
                completion_behavior: None,
                empty_turn_tip_code: None,
                empty_turn_tip_params: None,
            })
            .collect();

        runtime.transition_to(ConversationStatus::Pending);

        Ok(Self {
            managed_provider,
            byok_source: None,
            resolved_model,
            resolved_protocol,
            runtime,
            engine: Arc::new(Mutex::new(engine)),
            attachment_refs,
            slash_commands,
            mcp_managers: result.mcp_managers,
            mcp_statuses,
            approval_manager,
            permission_sink,
            questions,
            final_input_dump,
            cancel_notify: Arc::new(Notify::new()),
            turn_finished_notify: Arc::new(Notify::new()),
        })
    }

    fn request_stop(&self, reason: Option<AgentKillReason>, operation: &'static str) -> bool {
        let was_running = self.runtime.status() == Some(ConversationStatus::Running);
        if let Some(questions) = &self.questions {
            questions.cancel_pending();
        }
        if let Some(provider) = &self.managed_provider {
            provider.take_dispatch();
        }

        if was_running {
            // Reject late clicks before returning. The turn closes the
            // approval channel after dropping its receiver so Stop wins.
            self.permission_sink.cancel_pending();
            self.cancel_notify.notify_waiters();
        } else {
            self.permission_sink.clear();
            if self.managed_provider.is_some() {
                // The relay can still be preparing the turn without a Running event.
                self.cancel_notify.notify_waiters();
            }
        }

        info!(
            conversation_id = %self.runtime.conversation_id(),
            ?reason,
            was_running,
            operation,
            "Aionrs stop signal requested"
        );

        was_running
    }

    fn dump_aionrs_final_input(&self, data: &SendMessageData) {
        let Some(context) = self.final_input_dump.as_ref() else {
            return;
        };

        let value = build_aionrs_final_input_dump_value(
            self.runtime.conversation_id(),
            self.runtime.workspace(),
            context,
            data,
        );
        let input = value.get("input").cloned().unwrap_or(Value::Null);
        let resolved_context = value.get("resolved_context").cloned().unwrap_or(Value::Null);

        match dump_agent_final_input(
            &context.dump_dir,
            AgentFinalInputDump {
                kind: "aionrs-final-input",
                backend: "aionrs",
                conversation_id: self.runtime.conversation_id(),
                session_id: None,
                msg_id: Some(data.msg_id.as_str()),
                turn_id: data.turn_id.as_deref(),
                input,
                resolved_context,
            },
        ) {
            Ok(path) => {
                debug!(
                    conversation_id = %self.runtime.conversation_id(),
                    msg_id = %data.msg_id,
                    path = %path.display(),
                    "DEV agent final input dump written"
                );
            }
            Err(error) => {
                warn!(
                    conversation_id = %self.runtime.conversation_id(),
                    msg_id = %data.msg_id,
                    error = %error,
                    "DEV agent final input dump failed"
                );
            }
        }
    }
}

#[async_trait::async_trait]
impl IAgentTask for AionrsAgentManager {
    fn agent_type(&self) -> AgentType {
        AgentType::Aionrs
    }

    fn conversation_id(&self) -> &str {
        self.runtime.conversation_id()
    }

    fn workspace(&self) -> &str {
        self.runtime.workspace()
    }

    fn status(&self) -> Option<ConversationStatus> {
        self.runtime.status()
    }

    fn update_idle(&self) -> bool {
        self.runtime.update_idle(true) && self.live_background_tasks() == 0
    }

    fn last_activity_at(&self) -> TimestampMs {
        self.runtime.last_activity_at()
    }

    fn subscribe(&self) -> broadcast::Receiver<AgentStreamEvent> {
        self.runtime.subscribe()
    }

    async fn send_message(&self, mut data: SendMessageData) -> Result<(), AgentSendError> {
        // Direct native callers bypass the conversation relay but still need
        // the same preflight, including when they do not mint a turn id.
        let prepared = if let Some(provider) = &self.managed_provider {
            let turn = data
                .turn_id
                .get_or_insert_with(|| format!("turn_{}", generate_short_id()));
            match self.reserve_turn(provider.owner(), turn).await {
                Ok(prepared) => prepared,
                Err(_) if provider.revoked() => {
                    self.runtime.reset_for_new_turn(ConversationStatus::Running);
                    self.runtime.emit_finish(None);
                    return Ok(());
                }
                Err(error) => {
                    let error = AgentSendError::from_agent_error(error);
                    self.runtime.reset_for_new_turn(ConversationStatus::Running);
                    self.runtime.emit_error_data(error.stream_error().clone());
                    return Err(error);
                }
            }
        } else {
            None
        };
        self.send_prepared(data, prepared).await
    }

    async fn cancel(&self) -> Result<(), AgentError> {
        self.request_stop(None, "cancel");
        Ok(())
    }

    fn kill(&self, reason: Option<AgentKillReason>) -> Result<(), AgentError> {
        if let Some(provider) = &self.managed_provider {
            provider.retire();
        }
        self.request_stop(reason, "kill");
        Ok(())
    }
}

impl AionrsAgentManager {
    pub(crate) async fn send_prepared(
        &self,
        data: SendMessageData,
        prepared: Option<ManagedTurn>,
    ) -> Result<(), AgentSendError> {
        let started_at = now_ms();
        info!(
            conversation_id = %self.runtime.conversation_id(),
            msg_id = %data.msg_id,
            turn_id = data.turn_id.as_deref().unwrap_or("none"),
            "Aionrs send_message started"
        );
        self.runtime.bump_activity();
        // Register before publishing Running. notify_waiters wakes this turn
        // even while it is queued on the engine, without a permit for the next.
        let questions = self
            .questions
            .as_ref()
            .filter(|_| prepared.as_ref().is_some_and(|turn| turn.interactive));
        let (mut engine, cancelled, dispatch) = match prepared {
            Some(turn) if turn.cancelled() => {
                self.runtime.reset_for_new_turn(ConversationStatus::Running);
                self.runtime.emit_finish(None);
                return Ok(());
            }
            Some(turn) => (turn.engine, turn.cancel, turn.dispatch),
            None => (None, Box::pin(self.cancel_notify.clone().notified_owned()), None),
        };
        self.runtime.reset_for_new_turn(ConversationStatus::Running);
        self.dump_aionrs_final_input(&data);

        // One anchor for both history stores: the conversation-layer turn id
        // is stamped onto this turn's DB message rows (BackendTurnBound →
        // stream persistence, mirroring the codex reader) AND onto the
        // engine's session messages, so an at-turn fork can cut both at the
        // same point.
        let turn_anchor = data
            .turn_id
            .clone()
            .unwrap_or_else(|| format!("turn_{}", generate_short_id()));
        let _ = self
            .runtime
            .event_sender()
            .send(AgentStreamEvent::BackendTurnBound(turn_anchor.clone()));

        let result = tokio::select! {
            biased;
            _ = cancelled => Err("Tool execution canceled by user"),
            _ = async {
                match &self.managed_provider {
                    Some(provider) => provider.cancelled().await,
                    None => std::future::pending::<()>().await,
                }
            } => Err("Managed account invocation cancelled"),
            res = async {
                let content_blocks = match &self.managed_provider {
                    Some(provider) if !provider.creation_references && !data.files.is_empty() => super::content::build_managed_content_blocks(
                        &data.content, &data.files, self.runtime.workspace(), provider.selected().media_caps(),
                        provider.selected().context_limit,
                    ).await?,
                    _ => build_content_blocks(&data.content, &data.files),
                };
                debug!(attachment_count = data.files.len(), block_count = content_blocks.len(), "Built structured Aionrs content blocks");
                let engine = match &mut engine {
                    Some(guard) => guard,
                    None => engine.insert(self.engine.clone().lock_owned().await),
                };
                let attachments = if self
                    .managed_provider
                    .as_ref()
                    .is_some_and(|provider| !provider.creation_references)
                {
                    data.files.iter().map(PathBuf::from).collect()
                } else {
                    Vec::new()
                };
                *self
                    .attachment_refs
                    .write()
                    .unwrap_or_else(std::sync::PoisonError::into_inner) = attachments;
                engine.set_next_turn_id(Some(turn_anchor));
                let _question_turn = questions.map(|q| q.start_turn());
                engine.set_user_input(questions.map(|q| q.clone() as Arc<dyn aion_agent::engine::UserInput>));
                engine.run_with_blocks_and_command_input(
                    content_blocks,
                    &data.msg_id,
                    data.raw_command_input.as_deref().filter(|_| data.files.is_empty()),
                ).await
            } => Ok(res),
        };

        drop(dispatch);
        let elapsed_ms = now_ms() - started_at;
        self.runtime.bump_activity();

        if let Some(engine) = &mut engine
            && self.managed_provider.is_some()
        {
            engine.set_user_input(None);
            // Report occupancy even when the last response was cut short.
            // Cumulative provider usage is accounted for separately.
            if result.is_ok() {
                let status = engine.context_status();
                self.runtime.emit(AgentStreamEvent::AcpContextUsage(serde_json::json!({
                    "used": status.context_usage,
                    "size": status.context_window,
                    "model_id": status.model,
                })));
            }
        }
        let send_result = match result {
            Ok(Ok(result)) => {
                let local_completion = result.turns == 0;
                info!(
                    conversation_id = %self.runtime.conversation_id(),
                    elapsed_ms,
                    local_completion,
                    "Aionrs engine.run() completed, emitting Finish"
                );
                self.runtime.emit_finish_with_provenance(None, local_completion);
                Ok(())
            }
            Ok(Err(e)) => {
                let summary = aionrs_runtime_error_summary(&e);
                error!(
                    conversation_id = %self.runtime.conversation_id(),
                    elapsed_ms,
                    error_kind = summary.kind,
                    provider_error_class = summary.provider_error_class,
                    http_status = summary.http_status,
                    "Aionrs engine.run() failed, emitting Error"
                );
                error!(
                    target: "aionui_feedback_diagnostics",
                    diagnostic_event = "feedback.runtime.aionrs_error",
                    conversation_id = %self.runtime.conversation_id(),
                    msg_id = %data.msg_id,
                    turn_id = data.turn_id.as_deref().unwrap_or("none"),
                    elapsed_ms,
                    error_kind = summary.kind,
                    provider_error_class = summary.provider_error_class,
                    http_status = summary.http_status,
                    failure_count = summary.failure_count,
                    failure_limit = summary.failure_limit,
                    "feedback.runtime.aionrs_error"
                );
                let send_error = self
                    .managed_provider
                    .as_ref()
                    .and_then(|provider| managed_send_error(&e, &self.resolved_model, provider.selected().mode))
                    .unwrap_or_else(|| aionrs_engine_error_to_send_error(&e));
                self.runtime.emit_error_data(send_error.stream_error().clone());
                Err(send_error)
            }
            Err(reason) => {
                self.permission_sink.clear();
                info!(conversation_id = %self.runtime.conversation_id(), reason, "Aionrs turn cancelled");
                if let Some(mut engine) = engine {
                    engine.abort_current_turn(reason);
                }
                self.runtime.emit_finish(None);
                Ok(())
            }
        };
        self.turn_finished_notify.notify_waiters();
        send_result
    }

    /// Return the safe MCP bootstrap snapshot. The method is intentionally
    /// read-only: it never reconnects a server or starts a conversation task.
    pub fn mcp_statuses(&self) -> Vec<ConversationMcpRuntimeStatus> {
        self.mcp_statuses.clone()
    }

    pub fn kill_and_wait(&self, reason: Option<AgentKillReason>) -> Pin<Box<dyn Future<Output = ()> + Send>> {
        if let Some(provider) = &self.managed_provider {
            provider.retire();
        }
        let was_running = self.request_stop(reason, "kill");
        let turn_finished_notify = Arc::clone(&self.turn_finished_notify);
        let runtime = self.runtime.clone();
        let conversation_id = self.runtime.conversation_id().to_owned();

        Box::pin(async move {
            if was_running
                && timeout(Duration::from_secs(5), async {
                    while runtime.status() == Some(ConversationStatus::Running) {
                        turn_finished_notify.notified().await;
                    }
                })
                .await
                .is_err()
            {
                warn!(
                    conversation_id,
                    "Timed out waiting for aionrs turn to finish after kill"
                );
            }
        })
    }
}

fn map_mcp_status(status: McpServerStatus) -> ConversationMcpRuntimeStatus {
    let state = match status.state {
        McpConnectionState::Connected => ConversationMcpRuntimeState::Connected,
        McpConnectionState::Failed => ConversationMcpRuntimeState::Failed,
        McpConnectionState::TimedOut => ConversationMcpRuntimeState::TimedOut,
    };
    ConversationMcpRuntimeStatus {
        name: status.name,
        state,
        tool_count: status.tool_count,
        reason: status.reason,
    }
}

/// Aionrs-specific operations reached through `AgentInstance::Aionrs(..)`
/// matches in the routes + services.
impl AionrsAgentManager {
    pub async fn confirm_and_wait(&self, msg_id: &str, call_id: &str, data: Value) -> Result<(), AgentError> {
        if self.questions.as_ref().is_some_and(|q| q.is_pending(call_id)) {
            return Err(AgentError::bad_request("Answer questions through the question channel"));
        }
        self.permission_sink.confirm(msg_id, call_id, &data).await
    }

    pub(crate) fn answer_ask(
        &self,
        request_id: &str,
        answers: Option<Vec<openh3_api_types::AskQuestionAnswer>>,
    ) -> Result<(), AgentError> {
        self.questions
            .as_ref()
            .ok_or_else(|| AgentError::bad_request("answer_ask is not supported by this agent"))?
            .answer_ask(request_id, answers)
    }

    pub fn get_confirmations(&self) -> Vec<Confirmation> {
        let mut cards = self.permission_sink.confirmations();
        if let Some(questions) = &self.questions {
            cards.extend(questions.confirmations());
        }
        cards
    }

    pub fn check_approval(&self, action: &str, command_type: Option<&str>) -> bool {
        let scope = match (action, command_type) {
            ("read" | "Read" | ReadDocument::NAME | "Glob" | "Grep" | "ViewImage", _) => {
                Some(ApprovalScope::Category {
                    category: ApprovalCategory::Read,
                })
            }
            ("edit" | "Write" | "Edit", _) => Some(ApprovalScope::Category {
                category: ApprovalCategory::Edit,
            }),
            ("exec" | "ExecCommand", Some(cmd)) => command_scope(cmd, None),
            _ => None,
        };
        self.approval_manager.is_auto_approved(action)
            || scope.as_ref().is_some_and(|s| self.permission_sink.approved(s))
    }

    pub async fn mode(&self) -> Result<AgentModeResponse, AgentError> {
        Ok(AgentModeResponse {
            mode: self.approval_manager.current_mode(),
            initialized: true,
        })
    }

    pub async fn set_mode(&self, mode: &str) -> Result<(), AgentError> {
        let prev = self.approval_manager.current_mode();
        self.approval_manager.set_mode(parse_session_mode(mode));
        info!(
            conversation_id = %self.runtime.conversation_id(),
            from = prev,
            to = mode,
            "Aionrs session mode switched"
        );
        Ok(())
    }

    pub async fn config_options(&self) -> Result<GetConfigOptionsResponse, AgentError> {
        Ok(GetConfigOptionsResponse {
            config_options: vec![aionrs_mode_config_option(self.approval_manager.current_mode())],
        })
    }

    pub async fn set_config_option(&self, option_id: &str, value: &str) -> Result<SetConfigOptionResponse, AgentError> {
        let option_id = option_id.trim();
        let value = value.trim();

        if option_id != AIONRS_MODE_OPTION_ID {
            return Err(AgentError::bad_request(format!(
                "Config option '{option_id}' is not available"
            )));
        }
        if !is_aionrs_session_mode(value) {
            return Err(AgentError::bad_request(format!(
                "Value '{value}' is not selectable for config option '{option_id}'"
            )));
        }

        self.set_mode(value).await?;
        Ok(SetConfigOptionResponse {
            confirmation: ConfigOptionConfirmation::Observed,
            config_options: Some(self.config_options().await?.config_options),
        })
    }

    pub async fn get_slash_commands(&self) -> Result<Vec<SlashCommandItem>, AgentError> {
        Ok(self.slash_commands.clone())
    }
}

const AIONRS_MODE_OPTION_ID: &str = "mode";

fn is_aionrs_session_mode(s: &str) -> bool {
    matches!(s, "default" | "auto_edit" | "yolo")
}

fn aionrs_mode_config_option(current_value: String) -> AcpConfigOptionDto {
    AcpConfigOptionDto {
        id: AIONRS_MODE_OPTION_ID.to_owned(),
        name: Some("Mode".to_owned()),
        label: None,
        description: None,
        category: Some("mode".to_owned()),
        option_type: "select".to_owned(),
        current_value: Some(current_value),
        options: vec![
            aionrs_mode_select_option("default", "Default"),
            aionrs_mode_select_option("auto_edit", "Auto Edit"),
            aionrs_mode_select_option("yolo", "YOLO"),
        ],
    }
}

fn aionrs_mode_select_option(value: &str, name: &str) -> AcpConfigSelectOptionDto {
    AcpConfigSelectOptionDto {
        value: value.to_owned(),
        name: Some(name.to_owned()),
        label: None,
        description: None,
    }
}

fn parse_session_mode(s: &str) -> SessionMode {
    match s {
        "auto_edit" => SessionMode::AutoEdit,
        "yolo" => SessionMode::Yolo,
        _ => SessionMode::Default,
    }
}

#[cfg(test)]
#[path = "agent_test.rs"]
mod agent_test;
