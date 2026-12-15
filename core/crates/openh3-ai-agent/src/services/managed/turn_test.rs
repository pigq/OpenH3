use super::*;
use axum::{Json, Router, http::Uri, routing::post};

struct Catalog {
    endpoint: String,
    lifetime: watch::Sender<bool>,
    selected: watch::Sender<(OpenAiApiMode, bool)>,
}

#[async_trait::async_trait]
impl ManagedCredentialResolver for Catalog {
    async fn selection(
        &self,
        owner: &str,
        provider: &str,
        model: &str,
        _: Option<OpenAiApiMode>,
    ) -> Result<ManagedModelSelection, ProviderError> {
        assert_eq!((owner, provider, model), ("owner", "provider", "test-model"));
        let (mode, supports_tools) = *self.selected.borrow();
        Ok(ManagedModelSelection {
            mode,
            supports_tools,
            context_limit: Some(65536),
            max_output_tokens: Some(if mode == OpenAiApiMode::Responses { 1024 } else { 800 }),
        })
    }
    async fn binding(&self, owner: &str, provider: &str) -> Result<ManagedAccountBinding, ProviderError> {
        Ok(ManagedAccountBinding {
            lifetime: self.lifetime.subscribe(),
            identity: Some(ManagedAccountIdentity {
                owner: owner.into(),
                provider_id: provider.into(),
                issuer: "https://fixture.invalid".into(),
                subject: "actor".into(),
                generation: 2,
            }),
        })
    }
    async fn subscribe(&self, _: &str, _: &str) -> Result<watch::Receiver<bool>, ProviderError> {
        Ok(self.lifetime.subscribe())
    }

    async fn supports_tools(&self, _: &str, _: &str, model: &str, mode: OpenAiApiMode) -> Result<bool, ProviderError> {
        assert_eq!(model, "test-model");
        let (selected, tools) = *self.selected.borrow();
        if selected != mode {
            return Err(ProviderError::Api {
                status: 422,
                message: "Managed model protocol unsupported".into(),
            });
        }
        Ok(tools)
    }

    async fn authorize_tool(&self, _: &str, _: &str, model: &str, _: OpenAiApiMode) -> Result<bool, ProviderError> {
        assert_eq!(model, "test-model");
        Ok(self.selected.borrow().1)
    }

    async fn resolve(
        &self,
        owner: &str,
        provider: &str,
        model: &str,
        mode: OpenAiApiMode,
    ) -> Result<ManagedCredentials, ProviderError> {
        self.supports_tools(owner, provider, model, mode).await?;
        Ok(ManagedCredentials::new(self.endpoint.clone(), "synthetic".into()))
    }
}

#[tokio::test]
async fn managed_tool_revocation_during_token_refresh_blocks_before_http() {
    struct Revoking(watch::Sender<bool>);
    #[async_trait::async_trait]
    impl ManagedCredentialResolver for Revoking {
        async fn subscribe(&self, _: &str, _: &str) -> Result<watch::Receiver<bool>, ProviderError> {
            Ok(self.0.subscribe())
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
            Ok(ManagedCredentials::new("http://127.0.0.1:1".into(), "synthetic".into()).with_supports_tools(false))
        }
    }
    let provider = ManagedProvider::bind(
        Arc::new(Revoking(watch::channel(false).0)),
        "owner".into(),
        "provider".into(),
        "test-model".into(),
        OpenAiApiMode::ChatCompletions,
    )
    .await
    .unwrap();
    let request = LlmRequest {
        model: "test-model".into(),
        system: String::new(),
        messages: vec![],
        tools: vec![],
        max_tokens: None,
        thinking: None,
        reasoning_effort: None,
    };
    assert!(
        matches!(provider.stream(&request).await, Err(ProviderError::Parse(message)) if message == TOOL_CAPABILITY_ERROR)
    );
}

#[tokio::test]
async fn managed_warm_text_history_follows_verified_selection_between_turns() {
    use OpenAiApiMode::{ChatCompletions, Responses};
    let calls = Arc::new(std::sync::Mutex::new(Vec::new()));
    let app = Router::new().route(
        "/{*path}",
        post({
            let calls = calls.clone();
            move |uri: Uri, Json(body): Json<Value>| {
                let mode = if uri.path() == "/v1/responses" {
                    Responses
                } else {
                    ChatCompletions
                };
                calls.lock().unwrap().push((uri.path().to_owned(), body));
                async move {
                    (
                        [("content-type", "text/event-stream")],
                        format!("{}{}", text(mode, "retained"), done(mode)),
                    )
                }
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let catalog = Arc::new(Catalog {
        endpoint: format!("http://{}", listener.local_addr().unwrap()),
        lifetime: watch::channel(false).0,
        selected: watch::channel((ChatCompletions, true)).0,
    });
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let provider = ManagedProvider::bind(
        catalog.clone(),
        "owner".into(),
        "provider".into(),
        "test-model".into(),
        ChatCompletions,
    )
    .await
    .unwrap();
    let dir = tempfile::tempdir().unwrap();
    let manager = AionrsAgentManager::new_with_managed_provider(
        "same".into(),
        dir.path().to_string_lossy().into(),
        config(dir.path(), ChatCompletions),
        None,
        vec![],
        Some(provider),
    )
    .await
    .unwrap();
    for (index, (mode, tools)) in [
        (ChatCompletions, true),
        (Responses, true),
        (Responses, false),
        (ChatCompletions, true),
    ]
    .into_iter()
    .enumerate()
    {
        catalog.selected.send_replace((mode, tools));
        let mut data = message();
        data.turn_id = Some(format!("turn-{index}"));
        manager.send_message(data).await.unwrap();
        let calls = calls.lock().unwrap();
        assert_eq!(calls.len(), index + 1);
        let (path, body) = &calls[index];
        assert_eq!(
            path,
            if mode == Responses {
                "/v1/responses"
            } else {
                "/v1/chat/completions"
            }
        );
        assert_eq!(body["model"], "test-model");
        assert_eq!(body.get("tools").is_some(), tools);
        if mode == Responses {
            assert_eq!(body["max_output_tokens"], 1024);
        } else {
            assert_eq!(
                body.get("max_tokens").or_else(|| body.get("max_completion_tokens")),
                Some(&json!(800))
            );
        }
        assert_eq!(body.to_string().matches("retained").count(), index);
    }
    server.abort();
}

#[tokio::test]
async fn managed_relay_reserves_the_real_binding_and_honors_cancel_before_dispatch() {
    use crate::AgentInstance;
    use OpenAiApiMode::{ChatCompletions, Responses};
    use openh3_common::HistoricalModelSource;
    let dir = tempfile::tempdir().unwrap();
    let catalog = Arc::new(Catalog {
        endpoint: "http://127.0.0.1:1".into(),
        lifetime: watch::channel(false).0,
        selected: watch::channel((Responses, true)).0,
    });
    let provider = ManagedProvider::bind(
        catalog.clone(),
        "owner".into(),
        "provider".into(),
        "test-model".into(),
        ChatCompletions,
    )
    .await
    .unwrap();
    let agent = AgentInstance::Aionrs(Arc::new(
        AionrsAgentManager::new_with_managed_provider(
            "reserved".into(),
            dir.path().to_string_lossy().into(),
            config(dir.path(), ChatCompletions),
            None,
            vec![],
            Some(provider),
        )
        .await
        .unwrap(),
    ));
    assert!(
        matches!(agent.historical_source("owner"), Some(HistoricalModelSource::CloudAccount {protocol,..}) if protocol=="responses")
    );
    assert!(matches!(
        agent.prepare_turn("other", "t").await,
        Err(crate::AgentError::BadRequest(_))
    ));
    let prepared = agent.prepare_turn("owner", "first").await.unwrap();
    catalog.selected.send_replace((ChatCompletions, true));
    assert!(
        matches!(prepared.historical_source(), Some(HistoricalModelSource::CloudAccount {protocol, ..}) if protocol=="responses")
    );
    let other = agent.prepare_turn("owner", "next");
    tokio::pin!(other);
    assert!(
        tokio::time::timeout(Duration::from_millis(30), &mut other)
            .await
            .is_err()
    );
    drop(prepared);
    let other = tokio::time::timeout(Duration::from_secs(3), other)
        .await
        .unwrap()
        .unwrap();
    assert!(
        matches!(other.historical_source(), Some(HistoricalModelSource::CloudAccount {protocol, ..}) if protocol=="chat_completions")
    );
    agent.cancel().await.unwrap();
    other.send_message(message()).await.unwrap();
    let session = aion_agent::session::SessionManager::new(dir.path().join("sessions"), 100)
        .load("reserved")
        .unwrap();
    assert!(session.messages.is_empty());
    let fresh = agent.prepare_turn("owner", "last").await.unwrap();
    let mut forged = message();
    forged.turn_id = Some("earlier".into());
    let error = fresh.send_message(forged).await.unwrap_err();
    assert!(format!("{error:?}").contains("Mismatched managed turn identity"));
    catalog.lifetime.send_replace(true);
    assert!(matches!(
        agent.prepare_turn("owner", "revoked").await,
        Err(crate::AgentError::Unauthorized(_))
    ));
    assert!(agent.historical_source("owner").is_none());
}

#[tokio::test]
async fn managed_protocol_change_during_approval_stops_at_a_durable_checkpoint() {
    use crate::protocol::events::AgentStreamEvent;
    use OpenAiApiMode::{ChatCompletions, Responses};
    use aion_agent::session::SessionManager;
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("approved.txt");
    let calls = Arc::new(std::sync::Mutex::new(Vec::new()));
    let write = tool_round(ChatCompletions, "Write", json!({"file_path":file,"content":"once"}));
    let app = Router::new().route(
        "/{*path}",
        post({
            let calls = calls.clone();
            move |uri: Uri, Json(body): Json<Value>| {
                calls.lock().unwrap().push((uri.path().to_owned(), body));
                let event = if uri.path() == "/v1/chat/completions" {
                    write.clone()
                } else {
                    format!("{}{}", text(Responses, "restored"), done(Responses))
                };
                async move { ([("content-type", "text/event-stream")], event) }
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let catalog = Arc::new(Catalog {
        endpoint: format!("http://{}", listener.local_addr().unwrap()),
        lifetime: watch::channel(false).0,
        selected: watch::channel((ChatCompletions, true)).0,
    });
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let bind = || {
        ManagedProvider::bind(
            catalog.clone(),
            "owner".into(),
            "provider".into(),
            "test-model".into(),
            ChatCompletions,
        )
    };
    let mut cfg = config(dir.path(), ChatCompletions);
    cfg.session_mode = Some("default".into());
    let sessions = SessionManager::new(cfg.session_directory.clone(), 100);
    let manager = AionrsAgentManager::new_with_managed_provider(
        "original".into(),
        dir.path().to_string_lossy().into(),
        cfg.clone(),
        None,
        vec![],
        Some(bind().await.unwrap()),
    )
    .await
    .unwrap();
    let mut events = manager.subscribe();
    let mut first = message();
    first.turn_id = Some("before".into());
    tokio::time::timeout(Duration::from_secs(10), async {
        let work = manager.send_message(first);
        tokio::pin!(work);
        loop {
            tokio::select! {
                result = &mut work => panic!("premature completion: {result:?}"),
                event = events.recv() => if let AgentStreamEvent::AcpPermission(request) = event.unwrap() {
                    let card = request.as_confirmation().unwrap();
                    catalog.selected.send_replace((Responses, true));
                    assert_eq!(manager.get_confirmations().len(), 1);
                    assert!(matches!(manager.historical_source("owner"), Some(openh3_common::HistoricalModelSource::CloudAccount { protocol, .. }) if protocol=="chat_completions"));
                    manager.confirm_and_wait("message", &card.call_id, json!({"value":"proceed_once", "confirmation_id":card.id})).await.unwrap();
                    break;
                }
            }
        }
        let error = work.await.unwrap_err();
        assert_eq!(error.code(), Some(openh3_api_types::AgentErrorCode::UserLlmProviderUnsupportedModel));
    }).await.unwrap();
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "once");
    assert_eq!(calls.lock().unwrap().len(), 1);
    drop(manager);
    let saved = sessions.load("original").unwrap();
    assert!(matches!(&saved.messages.last().unwrap().content[..], [
        ContentBlock::ToolResult { tool_use_id, is_error: false, .. }
    ] if tool_use_id=="call-1"));
    assert!(
        saved
            .messages
            .iter()
            .all(|item| item.turn_id.as_deref() == Some("before"))
    );
    std::fs::write(&file, "later change").unwrap();
    let restored = AionrsAgentManager::new_with_managed_provider(
        "original".into(),
        dir.path().to_string_lossy().into(),
        cfg,
        Some(saved),
        vec![],
        Some(bind().await.unwrap()),
    )
    .await
    .unwrap();
    let mut after = message();
    after.turn_id = Some("after".into());
    tokio::time::timeout(Duration::from_secs(10), restored.send_message(after))
        .await
        .unwrap()
        .unwrap();
    let calls = calls.lock().unwrap();
    assert_eq!(calls.len(), 2);
    assert_eq!(calls[1].0, "/v1/responses");
    let input = calls[1].1["input"].as_array().unwrap();
    assert_eq!(
        input
            .iter()
            .filter(|item| item["type"] == "function_call_output" && item["call_id"] == "call-1")
            .count(),
        1
    );
    assert_eq!(std::fs::read_to_string(file).unwrap(), "later change");
    server.abort();
}

#[tokio::test]
async fn managed_tool_permission_withdrawn_during_approval_preserves_unstarted_checkpoint() {
    use crate::protocol::events::AgentStreamEvent;
    use aion_agent::session::SessionManager;
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("denied.txt");
    let mode = OpenAiApiMode::ChatCompletions;
    let calls = Arc::new(AtomicUsize::new(0));
    let body = tool_round(mode, "Write", json!({"file_path":file,"content":"no"}));
    let app = Router::new().route(
        "/v1/chat/completions",
        post({
            let calls = calls.clone();
            move || {
                calls.fetch_add(1, Ordering::SeqCst);
                let body = body.clone();
                async move { ([("content-type", "text/event-stream")], body) }
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let catalog = Arc::new(Catalog {
        endpoint: format!("http://{}", listener.local_addr().unwrap()),
        lifetime: watch::channel(false).0,
        selected: watch::channel((mode, true)).0,
    });
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let provider = ManagedProvider::bind(
        catalog.clone(),
        "owner".into(),
        "provider".into(),
        "test-model".into(),
        mode,
    )
    .await
    .unwrap();
    let mut config = config(dir.path(), mode);
    config.session_mode = Some("default".into());
    let sessions = SessionManager::new(config.session_directory.clone(), 100);
    let manager = AionrsAgentManager::new_with_managed_provider(
        "approval".into(),
        dir.path().to_string_lossy().into(),
        config,
        None,
        vec![],
        Some(provider),
    )
    .await
    .unwrap();
    let mut events = manager.subscribe();
    let work = manager.send_message(message());
    tokio::pin!(work);
    tokio::time::timeout(Duration::from_secs(8), async {
        loop {
            tokio::select! {
                result = &mut work => panic!("approval unexpectedly completed: {result:?}"),
                event = events.recv() => if let AgentStreamEvent::AcpPermission(request) = event.unwrap() {
                    let card = request.as_confirmation().unwrap();
                    catalog.selected.send_replace((mode, false));
                    assert_eq!(manager.get_confirmations().len(), 1);
                    manager.confirm_and_wait("message", &card.call_id, json!({"value":"proceed_once", "confirmation_id":card.id})).await.unwrap();
                    break;
                }
            }
        }
        let error = work.await.unwrap_err();
        assert_eq!(error.code(), Some(openh3_api_types::AgentErrorCode::UserLlmProviderToolCapability));
    }).await.unwrap();
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert!(!file.exists());
    let session = sessions.load("approval").unwrap();
    assert!(matches!(&session.messages.last().unwrap().content[..], [
        ContentBlock::ToolResult { content, is_error: true, .. }
    ] if content.contains("not started")));
    let error = manager.send_message(message()).await.unwrap_err();
    assert_eq!(
        error.code(),
        Some(openh3_api_types::AgentErrorCode::UserLlmProviderToolCapability)
    );
    assert_eq!(
        session.messages.len(),
        sessions.load("approval").unwrap().messages.len()
    );
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    server.abort();
}
