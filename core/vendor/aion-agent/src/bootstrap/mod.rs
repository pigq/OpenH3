use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, RwLock};

use aion_config::config::{Config, McpServerConfig};
use aion_config::shell::{ResolvedShell, resolve_shell_config};
use aion_mcp::manager::McpManager;
use aion_mcp::tool_proxy::register_mcp_tools;
use aion_memory::paths::{ENTRYPOINT_NAME, auto_memory_dir};
use aion_providers::{LlmProvider, create_provider};
use aion_skills::loader::load_all_skills;
use aion_skills::permissions::SkillPermissionChecker;
use aion_skills::types::SkillMetadata;
use aion_tools::edit::EditTool;
use aion_tools::exec_command::ExecCommandTool;
use aion_tools::file_cache::FileStateCache;
use aion_tools::glob::GlobTool;
use aion_tools::read::ReadTool;
use aion_tools::registry::ToolRegistry;
use aion_tools::view_image::ViewImageTool;
use aion_tools::write::WriteTool;
use anyhow::Result;
use tracing::info;

use crate::context::{SystemPromptCache, build_system_prompt_with_shell_and_tool_policy};
use crate::context_usage::PromptUsage;
use crate::engine::AgentEngine;
use crate::output::OutputSink;
use crate::plan::tools::{EnterPlanModeTool, ExitPlanModeTool};
use crate::session::Session;
use crate::skill_tool::SkillTool;
use crate::spawn_tool::SpawnTool;
use crate::spawner::AgentSpawner;
use crate::tool_policy::ToolPolicy;

pub(crate) mod discovery;
pub(crate) mod grep;
pub(crate) mod selection;
use grep::GrepTool;

/// Result of bootstrapping an agent engine with all features initialized.
pub struct BootstrapResult {
    // Fully initialized runtime.
    pub engine: AgentEngine,

    // Shared provider dependency created or reused during bootstrap.
    pub provider: Arc<dyn LlmProvider>,

    // MCP runtime state discovered during bootstrap.
    pub mcp_managers: Vec<Arc<McpManager>>,
    /// Display name to the server and original tool actually registered.
    pub mcp_tool_origins: HashMap<String, (String, String)>,
    pub has_mcp: bool,
}

/// Builder for creating a fully-initialized `AgentEngine`.
///
/// Encapsulates the complete initialization pipeline so all consumers
/// (CLI, backend, sub-agents) get consistent behavior:
///
/// - System prompt always includes model identity, working directory, date
/// - Tool usage guidance is always injected
/// - AGENTS.md is loaded from the workspace hierarchy
/// - Skills, MCP, plan mode, spawn are enabled based on `Config` fields
pub struct AgentBootstrap {
    // Bootstrap configuration.
    config: Config,
    workspace: PathBuf,
    extra_skill_dirs: Vec<PathBuf>,

    // Output integration.
    output: Arc<dyn OutputSink>,

    // Optional externally supplied runtime state.
    provider: Option<Arc<dyn LlmProvider>>,
    resume_session: Option<Session>,
    runtime_env: Vec<(String, String)>,
    tool_policy: ToolPolicy,
    structured_children: bool,
    switchable_tools: bool,
}

struct BootstrapEnvironment {
    // Workspace context.
    workspace: PathBuf,

    // Prompt context.
    resolved_shell: ResolvedShell,
    memory_dir: Option<PathBuf>,
}

#[derive(Default)]
struct McpBootstrap {
    origins: HashMap<String, (String, String)>,
    // Active manager used for MCP-backed skills.
    manager: Option<Arc<McpManager>>,

    // Managers retained by the caller for lifecycle ownership.
    managers: Vec<Arc<McpManager>>,
}

impl McpBootstrap {
    fn has_mcp(&self) -> bool {
        self.manager.is_some()
    }
}

impl AgentBootstrap {
    pub fn new(config: Config, workspace: impl Into<String>, output: Arc<dyn OutputSink>) -> Self {
        Self {
            config,
            workspace: PathBuf::from(workspace.into()),
            extra_skill_dirs: Vec::new(),
            output,
            provider: None,
            resume_session: None,
            runtime_env: Vec::new(),
            tool_policy: ToolPolicy::default(),
            structured_children: false,
            switchable_tools: false,
        }
    }

    /// Use a pre-created provider instead of creating one from config.
    pub fn provider(mut self, provider: Arc<dyn LlmProvider>) -> Self {
        self.provider = Some(provider);
        self
    }

    /// Resume from a previously saved session.
    pub fn resume(mut self, session: Session) -> Self {
        self.resume_session = Some(session);
        self
    }

    /// Inject process environment for tools/hooks/MCP subprocesses owned by this engine.
    pub fn runtime_env(mut self, runtime_env: Vec<(String, String)>) -> Self {
        self.runtime_env = runtime_env;
        self
    }

    /// Restrict which registered tools can be advertised and executed.
    pub fn tool_policy(mut self, tool_policy: ToolPolicy) -> Self {
        self.tool_policy = tool_policy;
        self
    }

    /// Keep native Spawn children scoped to the parent turn's future.
    pub fn structured_children(mut self, enabled: bool) -> Self {
        self.structured_children = enabled;
        self
    }

    /// Prepare a second prompt for hosts whose model can lose or regain
    /// tool support. The normal tool policy remains the upper bound.
    pub fn switchable_tools(mut self) -> Self {
        self.switchable_tools = true;
        self
    }

    /// Add extra directories to scan for skills.
    pub fn extra_skill_dirs(mut self, dirs: Vec<PathBuf>) -> Self {
        self.extra_skill_dirs = dirs;
        self
    }

    /// Read-only access to the config (for session management before build).
    pub fn config(&self) -> &Config {
        &self.config
    }

    /// Build the fully-initialized engine.
    pub async fn build(mut self) -> Result<BootstrapResult> {
        let workspace = self.resolve_workspace_path();
        let provider = self.resolve_provider();
        let environment = self.resolve_environment(workspace)?;
        let mut registry = self.build_builtin_registry(&environment.workspace);

        // Hosts and the rest of bootstrap register these after MCP discovery.
        let mut builtin_names = registry.tool_names();
        builtin_names.extend(
            [
                "ToolSearch",
                "Skill",
                "Spawn",
                "EnterPlanMode",
                "ExitPlanMode",
                "ReadDocument",
                "openh3_session_capabilities",
            ]
            .map(str::to_owned),
        );
        if provider.is_managed() {
            builtin_names.push(crate::orchestration::READ_OUTPUT.to_owned());
            builtin_names.push("AskUser".to_owned());
        }
        let mcp = self.connect_mcp(&mut registry, &builtin_names).await;

        let skills = self.load_skills(&environment.workspace, mcp.manager.as_deref()).await;
        let mut cache = SystemPromptCache::new();
        let (prompt, prompt_usage) = self.system_prompt(&environment, &skills, &self.tool_policy, &mut cache);
        let text_only = self.switchable_tools.then(|| {
            self.system_prompt(
                &environment,
                &skills,
                &ToolPolicy::allow_only(Vec::<String>::new()),
                &mut cache,
            )
        });
        self.config.system_prompt = Some(prompt);

        self.register_agent_tools(&mut registry, &provider, &environment.workspace, skills);
        let plan_active_flag = self.register_plan_tools(&mut registry);
        let discovery = self.register_tool_search(&mut registry);
        let pinned = selection::media_pins(&self.config.mcp.servers, &mcp.origins);

        let has_mcp = mcp.has_mcp();
        let mcp_managers = mcp.managers;
        let mut engine = self.into_engine(
            provider.clone(),
            registry,
            plan_active_flag,
            environment.workspace,
            prompt_usage,
        );

        engine.set_mcp_origins(&mcp.origins);
        engine.set_discovery(discovery, pinned);
        if let Some((prompt, usage)) = text_only {
            engine.set_text_only_prompt(prompt, usage);
        }
        Ok(BootstrapResult {
            engine,
            provider,
            mcp_managers,
            mcp_tool_origins: mcp.origins,
            has_mcp,
        })
    }

    fn resolve_workspace_path(&self) -> PathBuf {
        info!(
            target: "aion_agent",
            workspace = %self.workspace.display(),
            "agent bootstrap: workspace cwd resolved",
        );

        self.workspace.clone()
    }

    fn resolve_environment(&self, workspace_path: PathBuf) -> Result<BootstrapEnvironment> {
        Ok(BootstrapEnvironment {
            resolved_shell: resolve_shell_config(&self.config.shell)?,
            memory_dir: auto_memory_dir(&workspace_path),
            workspace: workspace_path,
        })
    }

    fn resolve_provider(&mut self) -> Arc<dyn LlmProvider> {
        self.provider.take().unwrap_or_else(|| create_provider(&self.config))
    }

    fn build_builtin_registry(&self, workspace_path: &Path) -> ToolRegistry {
        let file_cache = self.build_file_cache();
        let mut registry = ToolRegistry::new();

        registry.register(Box::new(ReadTool::new(file_cache.clone())));
        registry.register(Box::new(WriteTool::new(file_cache.clone())));
        registry.register(Box::new(EditTool::new(file_cache)));
        registry.register(Box::new(ExecCommandTool::new_with_env(
            workspace_path.to_path_buf(),
            self.runtime_env.clone(),
        )));
        registry.register(Box::new(GrepTool::new(workspace_path.to_path_buf())));
        registry.register(Box::new(GlobTool::new(workspace_path.to_path_buf())));
        registry.register(Box::new(ViewImageTool::new()));

        registry
    }

    fn build_file_cache(&self) -> Option<Arc<RwLock<FileStateCache>>> {
        self.config
            .file_cache
            .enabled
            .then(|| Arc::new(RwLock::new(FileStateCache::new(&self.config.file_cache))))
    }

    async fn connect_mcp(&self, registry: &mut ToolRegistry, builtin_names: &[String]) -> McpBootstrap {
        let server_configs = self.mcp_servers_with_runtime_env();
        if server_configs.is_empty() {
            return McpBootstrap::default();
        }

        let manager = match McpManager::connect_all(&server_configs).await {
            Ok(manager) => Arc::new(manager),
            Err(err) => {
                self.output.emit_error(&format!("MCP initialization error: {err}"));
                return McpBootstrap::default();
            }
        };

        let origins = register_mcp_tools(registry, &manager, builtin_names, &server_configs);

        McpBootstrap {
            origins,
            manager: Some(Arc::clone(&manager)),
            managers: vec![manager],
        }
    }

    fn mcp_servers_with_runtime_env(&self) -> HashMap<String, McpServerConfig> {
        let mut servers = self.config.mcp.servers.clone();
        if self.runtime_env.is_empty() {
            return servers;
        }

        for server in servers.values_mut() {
            let mut env: HashMap<String, String> = self.runtime_env.clone().into_iter().collect();
            if let Some(server_env) = server.env.take() {
                env.extend(server_env);
            }
            server.env = Some(env);
        }

        servers
    }

    async fn load_skills(&self, workspace: &Path, mcp_manager: Option<&McpManager>) -> Vec<SkillMetadata> {
        load_all_skills(workspace, &self.extra_skill_dirs, false, mcp_manager).await
    }

    fn system_prompt(
        &self,
        environment: &BootstrapEnvironment,
        skills: &[SkillMetadata],
        policy: &ToolPolicy,
        prompt_cache: &mut SystemPromptCache,
    ) -> (String, PromptUsage) {
        let workspace = self.workspace.to_string_lossy();
        let system_prompt = build_system_prompt_with_shell_and_tool_policy(
            prompt_cache,
            self.config.system_prompt.as_deref(),
            &workspace,
            &self.config.model,
            &environment.resolved_shell,
            skills,
            None,
            environment.memory_dir.as_deref(),
            false,
            self.config.compact.toon,
            policy,
        );
        let memory_prompt = prompt_cache.sections.get("memory").map(String::as_str);
        let skills_prompt = prompt_cache.sections.get("skills").map(String::as_str);
        let memory_files = if memory_prompt.is_some() {
            environment
                .memory_dir
                .as_ref()
                .map(|directory| directory.join(ENTRYPOINT_NAME))
                .filter(|path| path.is_file())
                .map(|path| path.display().to_string())
                .into_iter()
                .collect()
        } else {
            Vec::new()
        };
        let visible_skills = skills
            .iter()
            .filter(|skill| policy.allows("Skill") && !skill.disable_model_invocation)
            .map(|skill| skill.name.clone())
            .collect();
        let prompt_usage = PromptUsage::from_sections(
            &system_prompt,
            memory_prompt,
            skills_prompt,
            memory_files,
            visible_skills,
        );
        (system_prompt, prompt_usage)
    }

    fn register_agent_tools(
        &self,
        registry: &mut ToolRegistry,
        provider: &Arc<dyn LlmProvider>,
        workspace: &Path,
        skills: Vec<SkillMetadata>,
    ) {
        let skill_checker = SkillPermissionChecker::new(
            self.config.tools.skills.deny.clone(),
            self.config.tools.skills.allow.clone(),
            self.config.tools.auto_approve,
        );
        registry.register(Box::new(SkillTool::new(
            Arc::new(skills),
            self.workspace.to_path_buf(),
            skill_checker,
        )));

        let spawner = AgentSpawner::new_with_env(
            Arc::clone(provider),
            self.config.clone(),
            workspace.to_path_buf(),
            self.runtime_env.clone(),
            self.tool_policy.clone(),
        )
        .structured_children(self.structured_children);
        registry.register(Box::new(SpawnTool::new(Arc::new(spawner))));
    }

    fn register_plan_tools(&self, registry: &mut ToolRegistry) -> Arc<AtomicBool> {
        let plan_active_flag = Arc::new(AtomicBool::new(false));

        if self.config.plan.enabled {
            registry.register(Box::new(EnterPlanModeTool::new(Arc::clone(&plan_active_flag))));
            registry.register(Box::new(ExitPlanModeTool::new(Arc::clone(&plan_active_flag))));
        }

        plan_active_flag
    }

    fn register_tool_search(&self, registry: &mut ToolRegistry) -> discovery::Discovery {
        let discovery = discovery::Discovery::default();
        registry.register(Box::new(discovery.clone()));
        discovery
    }

    fn into_engine(
        self,
        provider: Arc<dyn LlmProvider>,
        registry: ToolRegistry,
        plan_active_flag: Arc<AtomicBool>,
        workspace: PathBuf,
        prompt_usage: PromptUsage,
    ) -> AgentEngine {
        let runtime_env = self.runtime_env.clone();
        let mut engine = if let Some(session) = self.resume_session {
            AgentEngine::resume_with_provider_and_env(
                provider,
                self.config,
                registry,
                self.output,
                session,
                workspace,
                runtime_env,
            )
        } else {
            AgentEngine::new_with_provider_and_env(provider, self.config, registry, self.output, workspace, runtime_env)
        };
        engine.set_plan_active_flag(plan_active_flag);
        engine.set_tool_policy(self.tool_policy);
        engine.set_prompt_usage(prompt_usage);
        engine
    }
}

#[cfg(test)]
#[path = "bootstrap_test.rs"]
mod bootstrap_test;
