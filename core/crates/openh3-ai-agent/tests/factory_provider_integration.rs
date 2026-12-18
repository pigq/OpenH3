use std::path::PathBuf;
use std::sync::Arc;

use openh3_ai_agent::AcpSessionSyncService;
use openh3_ai_agent::AcpSkillManager;
use openh3_ai_agent::factory::{AgentFactoryDeps, build_agent_factory};
use openh3_ai_agent::registry::AgentRegistry;
use openh3_ai_agent::session_context::{
    AgentSessionContext, AgentSessionKind, AionrsSessionBuildContext, ConversationContext, WorkspaceContext,
};
use openh3_ai_agent::types::BuildTaskOptions;
use openh3_api_types::AionrsBuildExtra;
use openh3_common::{AgentType, ProviderWithModel, encrypt_string};
use openh3_db::{
    CreateProviderParams, IAcpSessionRepository, IProviderRepository, SqliteAcpSessionRepository,
    SqliteAgentMetadataRepository, SqliteProviderRepository, init_database_memory,
};
use openh3_realtime::BroadcastEventBus;

const TEST_USER_ID: &str = "system_default_user";

fn test_encryption_key() -> [u8; 32] {
    [0xABu8; 32]
}

async fn setup() -> (
    Arc<dyn IProviderRepository>,
    Arc<AgentRegistry>,
    Arc<AcpSessionSyncService>,
    openh3_db::Database,
) {
    let db = init_database_memory().await.unwrap();
    let pool = db.pool().clone();
    let provider_repo: Arc<dyn IProviderRepository> = Arc::new(SqliteProviderRepository::new(pool.clone()));
    let metadata_repo = Arc::new(SqliteAgentMetadataRepository::new(pool.clone()));
    let registry = AgentRegistry::new(metadata_repo);
    registry.hydrate().await.unwrap();
    let session_repo: Arc<dyn IAcpSessionRepository> = Arc::new(SqliteAcpSessionRepository::new(pool));
    let acp_agent_service = AcpSessionSyncService::new(session_repo);
    (provider_repo, registry, acp_agent_service, db)
}

async fn insert_test_provider(repo: &dyn IProviderRepository, id: &str, platform: &str) {
    let key = test_encryption_key();
    let encrypted_api_key = encrypt_string("sk-test-key-12345", &key).unwrap();
    repo.create(CreateProviderParams {
        id: Some(id),
        user_id: TEST_USER_ID,
        platform,
        name: "Test Provider",
        base_url: "https://api.example.com/v1",
        api_key_encrypted: &encrypted_api_key,
        models: r#"["gpt-4o","gpt-5.4"]"#,
        enabled: true,
        capabilities: "[]",
        context_limit: None,
        model_protocols: None,
        model_enabled: None,
        model_health: None,
        model_settings: "{}",
        bedrock_config: None,
        is_full_url: false,
    })
    .await
    .unwrap();
}

fn make_factory(
    provider_repo: Arc<dyn IProviderRepository>,
    agent_registry: Arc<AgentRegistry>,
    acp_agent_service: Arc<AcpSessionSyncService>,
    managed_credentials: Option<Arc<dyn openh3_ai_agent::managed::ManagedCredentialResolver>>,
) -> openh3_ai_agent::task_manager::AgentFactory {
    make_factory_in_dir(
        provider_repo,
        agent_registry,
        acp_agent_service,
        managed_credentials,
        PathBuf::from("/tmp/aionrs-test"),
        None,
    )
}

fn make_factory_in_dir(
    provider_repo: Arc<dyn IProviderRepository>,
    agent_registry: Arc<AgentRegistry>,
    acp_agent_service: Arc<AcpSessionSyncService>,
    managed_credentials: Option<Arc<dyn openh3_ai_agent::managed::ManagedCredentialResolver>>,
    data_dir: PathBuf,
    paperbanana: Option<Arc<dyn openh3_ai_agent::factory::paperbanana::PaperBananaFactory>>,
) -> openh3_ai_agent::task_manager::AgentFactory {
    let tmp = tempfile::TempDir::new().unwrap();
    let skill_paths = Arc::new(openh3_extension::resolve_skill_paths(tmp.path(), tmp.path()));
    // These provider integration tests only build aionrs tasks, which never touch
    // the session spawner. It just has to be constructable (the field is no longer
    // optional now that claude/codex always use the direct-CLI session path).
    let process_registry = Arc::new(openh3_process::FileRegistryStore::new(tmp.path()));
    let session_spawner: Arc<dyn openh3_process::Spawner> = Arc::new(openh3_process::RealSpawner::new(
        process_registry,
        uuid::Uuid::now_v7(),
        openh3_process::local_machine_id(tmp.path()),
    ));
    build_agent_factory(AgentFactoryDeps {
        paperbanana,
        approvals: None,
        managed_credentials,
        skill_manager: AcpSkillManager::new(skill_paths),
        provider_repo,
        encryption_key: test_encryption_key(),
        agent_registry,
        acp_agent_service,
        data_dir,
        dump_prompts: false,
        broadcaster: Arc::new(BroadcastEventBus::new(16)),
        backend_binary_path: Arc::new(PathBuf::from("/tmp/aionrs-test/aioncore")),
        mcp_server_repo: None,
        session_spawner,
        // No hook bridge in this test: it exercises provider wiring, not the
        // Antigravity permission path.
        antigravity_hook_base_url: None,
        antigravity_hook_tokens: Arc::new(openh3_ai_agent::antigravity_hook::HookTokenRegistry::new()),
    })
}

fn make_aionrs_options(
    conversation_id: &str,
    workspace: &str,
    model: ProviderWithModel,
    config: AionrsBuildExtra,
) -> BuildTaskOptions {
    BuildTaskOptions::new(AgentSessionContext {
        conversation: ConversationContext {
            conversation_id: conversation_id.to_owned(),
            user_id: "system_default_user".to_owned(),
            agent_type: AgentType::Aionrs,
            source: None,
        },
        workspace: WorkspaceContext {
            path: workspace.to_owned(),
            stored_path: workspace.to_owned(),
            is_custom: !workspace.is_empty(),
        },
        model,
        skills: vec![],
        runtime_env: vec![],
        team: None,
        kind: AgentSessionKind::Aionrs(Box::new(AionrsSessionBuildContext {
            config,
            team: None,
            belongs_to_team: false,
        })),
    })
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn aionrs_factory_returns_error_for_missing_provider() {
    let (provider_repo, agent_registry, acp_agent_service, _db) = setup().await;
    let factory = make_factory(provider_repo, agent_registry, acp_agent_service, None);

    let options = make_aionrs_options(
        "conv-test-1",
        "",
        ProviderWithModel {
            provider_id: "nonexistent-provider".into(),
            model: "gpt-4o".into(),
            use_model: None,
        },
        AionrsBuildExtra::default(),
    );

    let result = factory(options).await;
    match result {
        Ok(_) => panic!("Expected error for missing provider, got Ok"),
        Err(e) => {
            let err_msg = e.to_string();
            assert!(
                err_msg.contains("not found"),
                "Expected 'not found' error, got: {err_msg}"
            );
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn aionrs_factory_resolves_provider_from_db() {
    let (provider_repo, agent_registry, acp_agent_service, _db) = setup().await;
    insert_test_provider(&*provider_repo, "prov-001", "openai").await;
    let factory = make_factory(provider_repo, agent_registry, acp_agent_service, None);

    let options = make_aionrs_options(
        "conv-test-2",
        "/tmp/test-workspace",
        ProviderWithModel {
            provider_id: "prov-001".into(),
            model: "gpt-4o".into(),
            use_model: None,
        },
        AionrsBuildExtra::default(),
    );

    let result = factory(options).await;
    assert!(result.is_ok(), "Expected Ok, got: {:?}", result.err());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn aionrs_factory_respects_use_model_override() {
    let (provider_repo, agent_registry, acp_agent_service, _db) = setup().await;
    insert_test_provider(&*provider_repo, "prov-002", "openai").await;
    let factory = make_factory(provider_repo, agent_registry, acp_agent_service, None);

    let options = make_aionrs_options(
        "conv-test-3",
        "/tmp/test-workspace",
        ProviderWithModel {
            provider_id: "prov-002".into(),
            model: "gpt-4o".into(),
            use_model: Some("gpt-5.4".into()),
        },
        AionrsBuildExtra::default(),
    );

    let result = factory(options).await;
    let agent = result.unwrap();
    assert_eq!(
        agent.historical_source(TEST_USER_ID),
        Some(openh3_common::HistoricalModelSource::Byok {
            provider_id: "prov-002".into(),
            provider: "openai".into(),
            model: "gpt-5.4".into(),
            protocol: "chat_completions".into(),
        })
    );
    assert!(agent.historical_source("foreign").is_none());
}

#[tokio::test]
async fn aionrs_byok_source_uses_resolved_project_protocol_and_actual_model() {
    use axum::{Json, Router, routing::post};
    for explicit_mode in [None, Some("chat_completions")] {
        let responses = explicit_mode.is_none();
        let requests = Arc::new(std::sync::Mutex::new(Vec::new()));
        let app = Router::new().route(
            "/{*path}",
            post({
                let requests = requests.clone();
                move |Json(body): Json<serde_json::Value>| {
                    requests.lock().unwrap().push(body);
                    async move {
                        let stream = if responses {
                            "data: {\"type\":\"response.output_text.delta\",\"delta\":\"OK\"}\n\ndata: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\",\"output\":[],\"usage\":{\"input_tokens\":1,\"output_tokens\":1}}}\n\n"
                        } else {
                            "data: {\"choices\":[{\"delta\":{\"content\":\"OK\"},\"finish_reason\":\"stop\"}]}\n\n"
                        };
                        ([("content-type", "text/event-stream")], stream)
                    }
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}/v1", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let (repo, registry, sessions, db) = setup().await;
        insert_test_provider(&*repo, "byok-resolved", "openai").await;
        let settings = explicit_mode.map_or_else(
            || "{}".to_owned(),
            |mode| serde_json::json!({"gpt-4o":{"openai_api_mode":mode}}).to_string(),
        );
        sqlx::query("UPDATE providers SET base_url=?, model_settings=? WHERE id='byok-resolved'")
            .bind(endpoint)
            .bind(settings)
            .execute(db.pool())
            .await
            .unwrap();
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join(".aionrs.toml"),
            "[providers.openai.compat]\nopenai_api_mode = \"responses\"\n",
        )
        .unwrap();
        let factory = make_factory_in_dir(repo, registry, sessions, None, dir.path().join("data"), None);
        let agent = factory(make_aionrs_options(
            &format!("byok-resolved-{}", uuid::Uuid::now_v7()),
            dir.path().to_str().unwrap(),
            ProviderWithModel {
                provider_id: "byok-resolved".into(),
                model: "gpt-5.4".into(),
                use_model: Some("gpt-4o".into()),
            },
            Default::default(),
        ))
        .await
        .unwrap();
        let source = agent.historical_source(TEST_USER_ID).unwrap();
        assert!(agent.historical_source("foreign-owner").is_none());
        agent
            .send_message(openh3_ai_agent::types::SendMessageData {
                raw_command_input: None,
                content: "Reply OK".into(),
                msg_id: "byok-resolved-message".into(),
                turn_id: None,
                files: vec![],
                inject_skills: vec![],
            })
            .await
            .unwrap();
        {
            let calls = requests.lock().unwrap();
            assert_eq!(calls.len(), 1);
            assert_eq!(calls[0]["model"], "gpt-4o");
            assert_eq!(calls[0].get("input").is_some(), responses);
            assert_eq!(calls[0].get("messages").is_some(), !responses);
        }
        server.abort();
        let public = serde_json::to_value(source).unwrap();
        assert_eq!(
            public,
            serde_json::json!({
                "kind":"byok", "provider_id":"byok-resolved", "provider":"openai", "model":"gpt-4o",
                "protocol": if responses { "responses" } else { "chat_completions" }
            })
        );
        assert!(!public.to_string().contains("sk-test-key"));
    }
}

struct AccountResolver {
    endpoint: String,
    lifetime: tokio::sync::watch::Sender<bool>,
    mode: aion_config::compat::OpenAiApiMode,
}

struct FailingAccountResolver {
    error: std::sync::Mutex<Option<openh3_ai_agent::managed::ProviderError>>,
    fail_binding: bool,
    lifetime: tokio::sync::watch::Sender<bool>,
}

#[async_trait::async_trait]
impl openh3_ai_agent::managed::ManagedCredentialResolver for FailingAccountResolver {
    async fn supports_tools(
        &self,
        _: &str,
        _: &str,
        _: &str,
        _: aion_config::compat::OpenAiApiMode,
    ) -> Result<bool, openh3_ai_agent::managed::ProviderError> {
        Err(self.error.lock().unwrap().take().unwrap())
    }

    async fn subscribe(
        &self,
        _: &str,
        _: &str,
    ) -> Result<tokio::sync::watch::Receiver<bool>, openh3_ai_agent::managed::ProviderError> {
        if self.fail_binding {
            Err(self.error.lock().unwrap().take().unwrap())
        } else {
            Ok(self.lifetime.subscribe())
        }
    }

    async fn resolve(
        &self,
        _: &str,
        _: &str,
        _: &str,
        _: aion_config::compat::OpenAiApiMode,
    ) -> Result<openh3_ai_agent::managed::ManagedCredentials, openh3_ai_agent::managed::ProviderError> {
        panic!("failed binding must not resolve inference credentials")
    }
}

#[tokio::test]
async fn managed_factory_preserves_binding_failure_classification_without_resolver_payloads() {
    use openh3_ai_agent::{error::AgentError, managed::ProviderError};

    let (repo, registry, sessions, db) = setup().await;
    insert_test_provider(&*repo, "managed-factory", "new-api").await;
    sqlx::query("UPDATE providers SET managed_by='cloud_account', model_settings='{\"gpt-5.4\":{\"openai_api_mode\":\"chat_completions\"}}' WHERE id='managed-factory'")
        .execute(db.pool())
        .await
        .unwrap();
    let dir = tempfile::tempdir().unwrap();
    let payload = "synthetic-secret-token https://private.invalid/account";
    for fail_binding in [true, false] {
        use openh3_api_types::AgentErrorCode::*;
        let mut cases = vec![
            (
                ProviderError::Connection(payload.into()),
                UserLlmProviderNetworkError,
                "network",
            ),
            (
                ProviderError::Parse(payload.into()),
                UserLlmProviderConfigError,
                "invalid",
            ),
            (
                ProviderError::Connection("Managed account invocation cancelled".into()),
                UserLlmProviderAuthFailed,
                "cancelled",
            ),
            (
                ProviderError::PromptTooLong(payload.into()),
                UserLlmProviderContextTooLarge,
                "context_limit",
            ),
            (
                ProviderError::RateLimited {
                    retry_after_ms: 7001,
                    body: Some(payload.into()),
                },
                UserLlmProviderRateLimited,
                "rate_limited",
            ),
            (
                ProviderError::ManagedInsufficientBalance,
                CloudAccountInsufficientBalance,
                "balance",
            ),
            (
                ProviderError::ManagedHistoryIncompatible,
                UserLlmProviderInvalidRequest,
                "history_incompatible",
            ),
        ];
        for (status, message, code, reason) in [
            (
                401,
                "Managed account authentication required",
                UserLlmProviderAuthFailed,
                "login_required",
            ),
            (
                403,
                "Managed model selection unavailable",
                UserLlmProviderModelNotFound,
                "model_unavailable",
            ),
            (
                409,
                "Managed account binding changed",
                UserLlmProviderAuthFailed,
                "login_required",
            ),
            (
                500,
                "Managed account storage unavailable",
                AionuiInternalError,
                "storage",
            ),
            (
                503,
                "Managed account gateway temporarily unavailable",
                UserLlmProviderGatewayError,
                "gateway",
            ),
            (
                400,
                "Managed account request invalid",
                UserLlmProviderInvalidRequest,
                "invalid",
            ),
        ] {
            cases.push((
                ProviderError::Api {
                    status,
                    message: message.into(),
                },
                code,
                reason,
            ));
        }
        for status in [400, 401, 403, 409, 500, 502, 503] {
            let (code, reason) = match status {
                401 | 403 => (UserLlmProviderPermissionDenied, "permission_denied"),
                500.. => (UserLlmProviderGatewayError, "gateway"),
                _ => (UserLlmProviderInvalidRequest, "invalid"),
            };
            cases.push((
                ProviderError::Api {
                    status,
                    message: payload.into(),
                },
                code,
                reason,
            ));
        }
        for (source, expected, reason) in cases {
            let resolver = Arc::new(FailingAccountResolver {
                error: std::sync::Mutex::new(Some(source)),
                fail_binding,
                lifetime: tokio::sync::watch::channel(false).0,
            });
            let factory = make_factory(repo.clone(), registry.clone(), sessions.clone(), Some(resolver));
            let error = factory(make_aionrs_options(
                &format!("failed-managed-{}", uuid::Uuid::now_v7()),
                dir.path().to_str().unwrap(),
                ProviderWithModel {
                    provider_id: "managed-factory".into(),
                    model: "gpt-5.4".into(),
                    use_model: None,
                },
                Default::default(),
            ))
            .await
            .err()
            .expect("a failed binding must fail factory creation");
            let AgentError::Managed(send_error) = &error else {
                panic!("{error:?}")
            };
            assert_eq!(send_error.code(), Some(expected));
            let diagnostic: serde_json::Value =
                serde_json::from_str(send_error.stream_error().detail.as_deref().unwrap()).unwrap();
            assert_eq!(diagnostic["reason"], reason);
            assert_eq!(diagnostic["model"], "gpt-5.4");
            assert_eq!(diagnostic["protocol"], "chat_completions");
            for forbidden in ["synthetic-secret-token", "private.invalid", "Bearer"] {
                assert!(!format!("{error:?}").contains(forbidden));
            }
        }
    }
}
#[async_trait::async_trait]
impl openh3_ai_agent::managed::ManagedCredentialResolver for AccountResolver {
    async fn supports_tools(
        &self,
        owner: &str,
        provider: &str,
        model: &str,
        mode: aion_config::compat::OpenAiApiMode,
    ) -> Result<bool, openh3_ai_agent::managed::ProviderError> {
        assert_eq!(owner, TEST_USER_ID);
        assert_eq!(provider, "managed-factory");
        assert_eq!(model, "gpt-5.4");
        assert_eq!(mode, self.mode);
        Ok(true)
    }
    async fn subscribe(
        &self,
        owner: &str,
        provider: &str,
    ) -> Result<tokio::sync::watch::Receiver<bool>, openh3_ai_agent::managed::ProviderError> {
        assert_eq!(owner, TEST_USER_ID);
        assert_eq!(provider, "managed-factory");
        Ok(self.lifetime.subscribe())
    }
    async fn binding(
        &self,
        owner: &str,
        provider: &str,
    ) -> Result<openh3_ai_agent::managed::ManagedAccountBinding, openh3_ai_agent::managed::ProviderError> {
        Ok(openh3_ai_agent::managed::ManagedAccountBinding {
            lifetime: self.subscribe(owner, provider).await?,
            identity: Some(openh3_ai_agent::managed::ManagedAccountIdentity {
                owner: owner.into(),
                issuer: "https://fixture.invalid".into(),
                subject: "actor-a".into(),
                provider_id: provider.into(),
                generation: 1,
            }),
        })
    }
    async fn resolve(
        &self,
        owner: &str,
        provider: &str,
        model: &str,
        mode: aion_config::compat::OpenAiApiMode,
    ) -> Result<openh3_ai_agent::managed::ManagedCredentials, openh3_ai_agent::managed::ProviderError> {
        assert_eq!(owner, TEST_USER_ID);
        assert_eq!(provider, "managed-factory");
        assert_eq!(model, "gpt-5.4");
        assert_eq!(mode, self.mode);
        Ok(openh3_ai_agent::managed::ManagedCredentials::new(
            self.endpoint.clone(),
            "synthetic-managed-factory".into(),
        ))
    }
}

struct PaperFixture;

#[async_trait::async_trait]
impl openh3_ai_agent::factory::paperbanana::PaperBananaFactory for PaperFixture {
    async fn bind(
        &self,
        owner: &str,
        id: &str,
        _: &std::path::Path,
    ) -> Option<Box<dyn openh3_ai_agent::factory::paperbanana::PaperBananaSession>> {
        assert_eq!(owner, TEST_USER_ID);
        assert_eq!(id, "with-paper");
        Some(Box::new(Self))
    }
}
#[async_trait::async_trait]
impl openh3_ai_agent::factory::paperbanana::PaperBananaSession for PaperFixture {
    async fn invoke(&self, input: serde_json::Value) -> Result<serde_json::Value, &'static str> {
        assert_eq!(input, serde_json::json!({"action":"quote"}));
        Ok(serde_json::json!({"fixture":"paper-quote-result"}))
    }
}

#[tokio::test]
async fn paperbanana_tool_reaches_managed_model_and_returns_quote_only_in_bound_session() {
    use axum::{Json, Router, routing::post};
    use serde_json::{Value, json};
    let requests = Arc::new(std::sync::Mutex::new(Vec::new()));
    let app = Router::new().route("/v1/chat/completions", post({
        let requests = requests.clone();
        move |Json(body): Json<Value>| {
            let mut seen = requests.lock().unwrap();
            seen.push(body);
            let first = seen.len() == 1;
            async move {
                let reply = if first {
                    format!("data: {}\n\ndata: {}\n\n",
                        json!({"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call1","type":"function","function":{"name":"openh3_paperbanana","arguments":"{\"action\":\"quote\"}"}}]},"finish_reason":null}]}),
                        json!({"choices":[{"delta":{},"finish_reason":"tool_calls"}]}))
                } else {
                    "data: {\"choices\":[{\"delta\":{\"content\":\"OK\"},\"finish_reason\":\"stop\"}]}\n\n".to_string()
                };
                ([("content-type","text/event-stream")],reply)
            }
        }
    }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let (repo, registry, sessions, db) = setup().await;
    insert_test_provider(&*repo, "managed-factory", "new-api").await;
    sqlx::query("UPDATE providers SET managed_by='cloud_account', model_settings='{\"gpt-5.4\":{\"openai_api_mode\":\"chat_completions\"}}' WHERE id='managed-factory'").execute(db.pool()).await.unwrap();
    let resolver = Arc::new(AccountResolver {
        endpoint,
        lifetime: tokio::sync::watch::channel(false).0,
        mode: aion_config::compat::OpenAiApiMode::ChatCompletions,
    });
    let dir = tempfile::tempdir().unwrap();
    let factory = make_factory_in_dir(
        repo,
        registry,
        sessions,
        Some(resolver),
        dir.path().join("data"),
        Some(Arc::new(PaperFixture)),
    );
    for (id, skills) in [
        ("with-paper", vec!["paperbanana".to_owned()]),
        ("without-paper", vec![]),
    ] {
        let options = make_aionrs_options(
            id,
            dir.path().to_str().unwrap(),
            ProviderWithModel {
                provider_id: "managed-factory".into(),
                model: "gpt-5.4".into(),
                use_model: None,
            },
            AionrsBuildExtra {
                skills,
                session_mode: Some("yolo".into()),
                ..Default::default()
            },
        );
        let agent = factory(options).await.unwrap();
        tokio::time::timeout(
            std::time::Duration::from_secs(15),
            agent.send_message(openh3_ai_agent::types::SendMessageData {
                raw_command_input: None,
                content: "Get a quote".into(),
                msg_id: id.into(),
                turn_id: None,
                files: vec![],
                inject_skills: vec![],
            }),
        )
        .await
        .unwrap()
        .unwrap();
    }
    let calls = requests.lock().unwrap();
    assert_eq!(calls.len(), 3);
    assert!(calls[0]["tools"].to_string().contains("openh3_paperbanana"));
    assert!(calls[1]["messages"].to_string().contains("paper-quote-result"));
    assert!(!calls[2]["tools"].to_string().contains("openh3_paperbanana"));
    server.abort();
}

#[tokio::test]
async fn managed_dispatch_cold_factory_crosses_a_concurrent_catalog_change() {
    use aion_config::compat::OpenAiApiMode;
    use openh3_ai_agent::managed::{
        ManagedCredentialResolver, ManagedCredentials, ManagedModelSelection, ProviderError,
    };
    struct RefreshAfterSelection {
        pool: sqlx::SqlitePool,
        lifetime: tokio::sync::watch::Sender<bool>,
    }
    #[async_trait::async_trait]
    impl ManagedCredentialResolver for RefreshAfterSelection {
        fn authoritative_catalog(&self) -> bool {
            true
        }
        async fn subscribe(&self, _: &str, _: &str) -> Result<tokio::sync::watch::Receiver<bool>, ProviderError> {
            Ok(self.lifetime.subscribe())
        }
        async fn selection(
            &self,
            _: &str,
            _: &str,
            _: &str,
            _: Option<OpenAiApiMode>,
        ) -> Result<ManagedModelSelection, ProviderError> {
            let stored: String = sqlx::query_scalar("SELECT model_settings FROM providers WHERE id='managed-factory'")
                .fetch_one(&self.pool)
                .await
                .unwrap();
            // The first verified observation is Chat. A different window has
            // just committed Responses by the time the factory resumes.
            sqlx::query("UPDATE providers SET model_settings='{\"gpt-5.4\":{\"openai_api_mode\":\"responses\"}}' WHERE id='managed-factory'")
                .execute(&self.pool).await.unwrap();
            let mode = if stored.contains("responses") {
                OpenAiApiMode::Responses
            } else {
                OpenAiApiMode::ChatCompletions
            };
            Ok(ManagedModelSelection {
                mode,
                supports_tools: true,
                supports_images: false,
                audio_input: false,
                file_input: false,
                video_input: false,
                supports_reasoning_effort: true,
                context_limit: None,
                max_output_tokens: None,
            })
        }
        async fn supports_tools(&self, _: &str, _: &str, _: &str, _: OpenAiApiMode) -> Result<bool, ProviderError> {
            Ok(true)
        }
        async fn resolve(
            &self,
            _: &str,
            _: &str,
            _: &str,
            _: OpenAiApiMode,
        ) -> Result<ManagedCredentials, ProviderError> {
            panic!("creating a native worker must not dispatch inference")
        }
    }
    let (repo, registry, sessions, db) = setup().await;
    insert_test_provider(&*repo, "managed-factory", "new-api").await;
    sqlx::query("UPDATE providers SET managed_by='cloud_account',model_settings='{\"gpt-5.4\":{\"openai_api_mode\":\"chat_completions\"}}' WHERE id='managed-factory'")
        .execute(db.pool()).await.unwrap();
    let dir = tempfile::tempdir().unwrap();
    let resolver = Arc::new(RefreshAfterSelection {
        pool: db.pool().clone(),
        lifetime: tokio::sync::watch::channel(false).0,
    });
    let factory = make_factory_in_dir(repo, registry, sessions, Some(resolver), dir.path().into(), None);
    let agent = factory(make_aionrs_options(
        "factory-race",
        dir.path().to_str().unwrap(),
        ProviderWithModel {
            provider_id: "managed-factory".into(),
            model: "gpt-5.4".into(),
            use_model: None,
        },
        Default::default(),
    ))
    .await
    .unwrap();
    let prepared = agent.prepare_turn(TEST_USER_ID, "first").await.unwrap();
    assert_eq!(agent.conversation_id(), "factory-race");
    drop(prepared);
}

#[tokio::test]
async fn managed_warm_worker_rejects_a_stale_model_selection_and_preserves_unsafe_legacy_history() {
    use aion_agent::session::SessionManager;
    use aion_config::compat::OpenAiApiMode;
    use aion_types::message::{ContentBlock, Message, Role};
    use openh3_ai_agent::{AgentError, IWorkerTaskManager, WorkerTaskManagerImpl};
    let (repo, registry, sessions, db) = setup().await;
    insert_test_provider(&*repo, "managed-factory", "new-api").await;
    sqlx::query("UPDATE providers SET managed_by='cloud_account',model_settings='{\"gpt-5.4\":{\"openai_api_mode\":\"responses\"}}' WHERE id='managed-factory'")
        .execute(db.pool()).await.unwrap();
    let dir = tempfile::tempdir().unwrap();
    let native = SessionManager::new(dir.path().join("aionrs-sessions"), 100);
    let mut session = native
        .create("openai", "gpt-5.4", dir.path().to_str().unwrap(), Some("old"))
        .unwrap();
    session.messages.push(Message::new(
        Role::Assistant,
        vec![ContentBlock::ToolUse {
            id: "legacy-id".into(),
            name: "Write".into(),
            input: serde_json::json!({}),
            extra: None,
        }],
    ));
    native.save(&session).unwrap();
    let factory = make_factory_in_dir(
        repo,
        registry,
        sessions,
        Some(Arc::new(AccountResolver {
            mode: OpenAiApiMode::Responses,
            lifetime: tokio::sync::watch::channel(false).0,
            endpoint: "http://127.0.0.1:1".into(),
        })),
        dir.path().to_path_buf(),
        None,
    );
    let worker = WorkerTaskManagerImpl::new(factory);
    let mut options = make_aionrs_options(
        "old",
        dir.path().to_str().unwrap(),
        ProviderWithModel {
            provider_id: "managed-factory".into(),
            model: "gpt-5.4".into(),
            use_model: None,
        },
        Default::default(),
    );
    let agent = worker.get_or_build_task("old", options.clone()).await.unwrap();
    let rejection = agent.prepare_turn(TEST_USER_ID, "next").await.err().unwrap();
    let AgentError::Managed(rejection) = rejection else {
        panic!("incorrect rejection: {rejection:?}")
    };
    assert_eq!(
        rejection.code(),
        Some(openh3_api_types::AgentErrorCode::UserLlmProviderInvalidRequest)
    );
    assert!(
        rejection
            .stream_error()
            .detail
            .as_deref()
            .unwrap()
            .contains("history_incompatible")
    );
    let preserved = native.load("old").unwrap();
    assert_eq!(preserved.messages.len(), 1);
    assert!(matches!(&preserved.messages[0].content[0], ContentBlock::ToolUse {id, ..} if id=="legacy-id"));

    // Neither a forged model redirect nor a missing replacement provider may
    // silently dispatch with the previously cached engine.
    options.context.model.use_model = Some("gpt-5.4".into());
    let error = worker.get_or_build_task("old", options.clone()).await.err().unwrap();
    assert!(error.to_string().contains("selection is unavailable"));
    assert!(
        agent.historical_source(TEST_USER_ID).is_none(),
        "a retired task must not bind a late send"
    );
    assert!(matches!(
        agent.prepare_turn(TEST_USER_ID, "late").await,
        Err(AgentError::Unauthorized(_))
    ));
    options.context.model.use_model = None;
    let _ = worker.get_or_build_task("old", options.clone()).await.unwrap();
    options.context.model.provider_id = "missing-provider".into();
    let error = worker.get_or_build_task("old", options).await.err().unwrap();
    assert!(error.to_string().contains("not found"));
}

#[tokio::test]
async fn managed_factory_requires_verified_row_and_preserves_actual_selected_model() {
    use aion_config::compat::OpenAiApiMode;
    use axum::{Json, Router, http::HeaderMap, routing::post};
    for (mode, stored_mode, path, stream) in [
        (
            OpenAiApiMode::ChatCompletions,
            "chat_completions",
            "/v1/chat/completions",
            "data: {\"choices\":[{\"delta\":{\"content\":\"OK\"},\"finish_reason\":\"stop\"}]}\n\n",
        ),
        (
            OpenAiApiMode::Responses,
            "responses",
            "/v1/responses",
            "data: {\"type\":\"response.output_text.delta\",\"delta\":\"OK\"}\n\ndata: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\",\"output\":[],\"usage\":{\"input_tokens\":1,\"output_tokens\":1}}}\n\n",
        ),
    ] {
        let requests = Arc::new(std::sync::Mutex::new(Vec::new()));
        let app = Router::new().route(
            path,
            post({
                let requests = requests.clone();
                move |headers: HeaderMap, Json(body): Json<serde_json::Value>| {
                    requests.lock().unwrap().push((headers, body));
                    async move { ([("content-type", "text/event-stream")], stream) }
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let (repo, registry, sessions, db) = setup().await;
        insert_test_provider(&*repo, "managed-factory", "new-api").await;
        sqlx::query("UPDATE providers SET managed_by='cloud_account', api_key_encrypted='must not decrypt', base_url='http://127.0.0.1:1' WHERE id='managed-factory'").execute(db.pool()).await.unwrap();
        let resolver = Arc::new(AccountResolver {
            endpoint,
            lifetime: tokio::sync::watch::channel(false).0,
            mode,
        });
        let factory = make_factory(repo.clone(), registry.clone(), sessions.clone(), Some(resolver));
        let dir = tempfile::tempdir().unwrap();
        let options = |use_model| {
            make_aionrs_options(
                &format!("managed-{}", uuid::Uuid::now_v7()),
                dir.path().to_str().unwrap(),
                ProviderWithModel {
                    provider_id: "managed-factory".into(),
                    model: "gpt-5.4".into(),
                    use_model,
                },
                Default::default(),
            )
        };
        // Even redirecting to the same admitted ID is forbidden for managed rows.
        assert!(
            factory(options(Some("gpt-5.4".into())))
                .await
                .err()
                .unwrap()
                .to_string()
                .contains("selection is unavailable")
        );
        assert!(
            factory(options(None))
                .await
                .err()
                .unwrap()
                .to_string()
                .contains("protocol is unverified")
        );
        sqlx::query("UPDATE providers SET model_settings=? WHERE id='managed-factory'")
            .bind(r#"{"gpt-5.4":{"openaiApiMode":"chat_completions"}}"#)
            .execute(db.pool())
            .await
            .unwrap();
        // Persisted API types use snake_case; a misspelled catalog field must fail closed.
        assert!(factory(options(None)).await.is_err());
        sqlx::query("UPDATE providers SET model_settings=? WHERE id='managed-factory'")
            .bind(serde_json::json!({"gpt-5.4":{"openai_api_mode":stored_mode}}).to_string())
            .execute(db.pool())
            .await
            .unwrap();
        let missing = make_factory(repo, registry, sessions, None);
        assert!(
            missing(options(None))
                .await
                .err()
                .unwrap()
                .to_string()
                .contains("resolver unavailable")
        );
        sqlx::query("UPDATE providers SET models='[]' WHERE id='managed-factory'")
            .execute(db.pool())
            .await
            .unwrap();
        assert!(
            factory(options(None))
                .await
                .err()
                .unwrap()
                .to_string()
                .contains("selection is unavailable")
        );
        assert!(requests.lock().unwrap().is_empty());
        sqlx::query("UPDATE providers SET models='[\"gpt-5.4\"]' WHERE id='managed-factory'")
            .execute(db.pool())
            .await
            .unwrap();
        let agent = factory(options(None)).await.unwrap();
        assert_eq!(
            agent.historical_source(TEST_USER_ID),
            Some(openh3_common::HistoricalModelSource::CloudAccount {
                issuer: "https://fixture.invalid".into(),
                subject: "actor-a".into(),
                provider_id: "managed-factory".into(),
                model: "gpt-5.4".into(),
                protocol: stored_mode.into(),
            })
        );
        assert!(agent.historical_source("foreign-owner").is_none());
        agent
            .send_message(openh3_ai_agent::types::SendMessageData {
                raw_command_input: None,
                content: "Reply OK".into(),
                msg_id: "factory-message".into(),
                turn_id: None,
                files: vec![],
                inject_skills: vec![],
            })
            .await
            .unwrap();
        let calls = requests.lock().unwrap();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].0["authorization"], "Bearer synthetic-managed-factory");
        assert_eq!(calls[0].1["model"], "gpt-5.4");
        assert_eq!(calls[0].1.get("input").is_some(), mode == OpenAiApiMode::Responses);
        assert_eq!(
            calls[0].1.get("messages").is_some(),
            mode == OpenAiApiMode::ChatCompletions
        );
        server.abort();
    }
}
