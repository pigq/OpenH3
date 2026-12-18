use super::*;
use axum::{Json, Router, http::Uri, routing::post};

struct Catalog {
    images: std::sync::atomic::AtomicBool,
    endpoint: String,
    lifetime: watch::Sender<bool>,
    selected: watch::Sender<(OpenAiApiMode, bool)>,
    gate: Arc<tokio::sync::Mutex<()>>,
}

#[async_trait::async_trait]
impl ManagedCredentialResolver for Catalog {
    async fn reserve_dispatch(
        &self,
        owner: &str,
        provider: &str,
        model: &str,
        previous: OpenAiApiMode,
    ) -> Result<Option<ManagedDispatch>, ProviderError> {
        let permit = self.gate.clone().lock_owned().await;
        let selection = self.selection(owner, provider, model, Some(previous)).await?;
        let credentials = self.resolve(owner, provider, model, selection.mode).await?;
        Ok(Some(ManagedDispatch::new(selection, credentials, permit)))
    }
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
            supports_images: self.images.load(Ordering::SeqCst),
            audio_input: false,
            file_input: false,
            video_input: false,
            supports_reasoning_effort: true,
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

    async fn authorize_image(&self, _: &str, _: &str, _: &str) -> Result<bool, ProviderError> {
        Ok(self.images.load(Ordering::SeqCst))
    }

    async fn resolve(
        &self,
        owner: &str,
        provider: &str,
        model: &str,
        mode: OpenAiApiMode,
    ) -> Result<ManagedCredentials, ProviderError> {
        self.supports_tools(owner, provider, model, mode).await?;
        Ok(ManagedCredentials::new(self.endpoint.clone(), "synthetic".into())
            .with_supports_images(self.images.load(Ordering::SeqCst)))
    }
}

#[tokio::test]
async fn managed_retry_checks_the_same_grant_before_any_second_post() {
    use axum::http::StatusCode;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mode = OpenAiApiMode::ChatCompletions;
    let catalog = Arc::new(Catalog {
        endpoint: format!("http://{}", listener.local_addr().unwrap()),
        selected: watch::channel((mode, true)).0,
        images: true.into(),
        lifetime: watch::channel(false).0,
        gate: Default::default(),
    });
    let calls = Arc::new(AtomicUsize::new(0));
    let app = Router::new().route(
        "/v1/chat/completions",
        post({
            let catalog = catalog.clone();
            let calls = calls.clone();
            move || {
                let first = calls.fetch_add(1, Ordering::SeqCst) == 0;
                catalog.images.store(false, Ordering::SeqCst);
                async move {
                    if first {
                        (
                            StatusCode::TOO_MANY_REQUESTS,
                            [("content-type", "application/json")],
                            "{}".into(),
                        )
                    } else {
                        (
                            StatusCode::OK,
                            [("content-type", "text/event-stream")],
                            format!("{}{}", text(mode, "unexpected"), done(mode)),
                        )
                    }
                }
            }
        }),
    );
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let provider = ManagedProvider::bind(catalog, "owner".into(), "provider".into(), "test-model".into(), mode)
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
    let result = provider.stream(&request).await;
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert!(
        matches!(result, Err(ProviderError::Api{status:422,message}) if message=="Managed image input unavailable")
    );
    server.abort();
}

#[tokio::test]
async fn managed_vision_rechecks_the_tool_and_child_grant_before_dispatch() {
    let catalog = Arc::new(Catalog {
        endpoint: "http://127.0.0.1:1".into(),
        lifetime: watch::channel(false).0,
        selected: watch::channel((OpenAiApiMode::Responses, true)).0,
        images: true.into(),
        gate: Default::default(),
    });
    let provider = ManagedProvider::bind(
        catalog.clone(),
        "owner".into(),
        "provider".into(),
        "test-model".into(),
        OpenAiApiMode::Responses,
    )
    .await
    .unwrap();
    provider.authorize_tool(true).await.unwrap();
    catalog.images.store(false, Ordering::SeqCst);
    provider.authorize_tool(false).await.unwrap();
    assert!(
        matches!(provider.authorize_tool(true).await,Err(ProviderError::Api{status:422, message}) if message=="Managed image input unavailable")
    );
    // A child retains its parent's current selection. Fresh credentials must
    // deny a stale capability even when the child requests no tools.
    let child = LlmRequest {
        model: "test-model".into(),
        system: String::new(),
        messages: vec![],
        tools: vec![],
        max_tokens: None,
        thinking: None,
        reasoning_effort: None,
    };
    assert!(
        matches!(provider.stream(&child).await,Err(ProviderError::Api{status:422, message}) if message=="Managed image input unavailable")
    );
}

#[test]
fn managed_vision_only_explicit_media_sessions_preserve_reference_paths() {
    for name in [
        "openh3-image-generation",
        "aionui-image-generation",
        "openh3-video-media",
        "aionui-video-media",
    ] {
        for key in [
            "OPENH3_CREATION_KIND",
            "AIONUI_CREATION_KIND",
            "OPENH3_CREATION_REQUEST_ID",
            "AIONUI_CREATION_REQUEST_ID",
        ] {
            let env = std::collections::HashMap::from([(key.to_string(), "value".to_owned())]);
            assert!(media_creation(name, &env));
            assert!(!media_creation("custom", &env));
            assert!(!media_creation(
                name,
                &std::collections::HashMap::from([(key.into(), "  ".into())])
            ));
        }
        assert!(!media_creation(
            name,
            &std::collections::HashMap::from([("OPENH3_MEDIA_ACCOUNT_ONLY".into(), "1".into())])
        ));
    }
}

#[tokio::test]
async fn managed_vision_follows_grants_across_both_modes_and_blocks_revoked_history() {
    use OpenAiApiMode::{ChatCompletions, Responses};
    use base64::Engine;
    const IMAGE: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("test.png");
    std::fs::write(&path, base64::engine::general_purpose::STANDARD.decode(IMAGE).unwrap()).unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let catalog = Arc::new(Catalog {
        endpoint: format!("http://{}", listener.local_addr().unwrap()),
        lifetime: watch::channel(false).0,
        selected: watch::channel((ChatCompletions, true)).0,
        gate: Default::default(),
        images: Default::default(),
    });
    let calls = Arc::new(std::sync::Mutex::new(Vec::new()));
    let reference_call = tool_round(Responses, "ViewImage", json!({"file_path":path}));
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
                let index = {
                    let mut calls = calls.lock().unwrap();
                    calls.push(body);
                    calls.len() - 1
                };
                let response = match index {
                    3 => reference_call.clone(),
                    4 => tool_round(
                        Responses,
                        "Spawn",
                        json!({"tasks":[{"name":"inspect","prompt":"CHILD_REFERENCE"}]}),
                    ),
                    5 => reference_call.clone(),
                    _ => format!("{}{}", text(mode, "OK"), done(mode)),
                };
                async move { ([("content-type", "text/event-stream")], response) }
            }
        }),
    );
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
    let mut cfg = config(root.path(), ChatCompletions);
    cfg.compat_overrides.image_input = Some(aion_types::message::ImageInputCapability::Supported);
    let manager = AionrsAgentManager::new_with_managed_provider(
        "vision".into(),
        root.path().to_string_lossy().into(),
        cfg,
        None,
        vec![],
        Some(provider),
    )
    .await
    .unwrap();
    manager.send_message(message()).await.unwrap();
    let advertises_view_image = |body: &Value| {
        body["tools"].as_array().is_some_and(|tools| {
            tools
                .iter()
                .any(|tool| tool["function"]["name"] == "ViewImage" || tool["name"] == "ViewImage")
        })
    };
    assert!(
        !advertises_view_image(&calls.lock().unwrap()[0]),
        "stale settings cannot authorize managed tools"
    );
    catalog.images.store(true, Ordering::SeqCst);
    let mut input = message();
    input.files.push(path.to_string_lossy().into());
    manager.send_message(input).await.unwrap();
    catalog.selected.send_replace((Responses, true));
    manager.send_message(message()).await.unwrap();
    {
        let calls = calls.lock().unwrap();
        assert_eq!(calls.len(), 3);
        assert!(advertises_view_image(&calls[1]));
        let chat = calls[1]["messages"].to_string();
        assert!(chat.contains("image_url") && chat.contains(IMAGE));
        let responses = calls[2]["input"].to_string();
        assert!(responses.contains("input_image") && responses.contains(IMAGE));
    }
    catalog.images.store(false, Ordering::SeqCst);
    let err = manager.send_message(message()).await.unwrap_err();
    assert_eq!(
        err.code(),
        Some(openh3_api_types::AgentErrorCode::UserLlmProviderUnsupportedModel)
    );
    assert!(
        err.stream_error()
            .detail
            .as_deref()
            .unwrap()
            .contains("image_unavailable")
    );
    assert!(!format!("{err:?}").contains(IMAGE));
    assert_eq!(calls.lock().unwrap().len(), 3);
    let saved = aion_agent::session::SessionManager::new(root.path().join("sessions"), 100)
        .load("vision")
        .unwrap();
    assert_eq!(saved.messages.len(), 6);
    assert_eq!(
        saved
            .messages
            .iter()
            .flat_map(|m| &m.content)
            .filter(|b| matches!(b, ContentBlock::Image { .. }))
            .count(),
        1
    );
    assert!(catalog.gate.try_lock().is_ok());
    // Explicit media MCP requests keep reference paths, independent of a
    // chat model's verified image permission. Use a local unreachable MCP
    // so the fixture cannot run any media generation.
    catalog.images.store(true, Ordering::SeqCst);
    let provider = ManagedProvider::bind(
        catalog.clone(),
        "owner".into(),
        "provider".into(),
        "test-model".into(),
        Responses,
    )
    .await
    .unwrap();
    let mut cfg = config(root.path(), Responses);
    cfg.extra_mcp_servers.insert(
        "openh3-image-generation".into(),
        aion_config::config::McpServerConfig {
            transport: aion_config::config::TransportType::StreamableHttp,
            command: None,
            args: None,
            env: Some(std::collections::HashMap::from([(
                "OPENH3_CREATION_KIND".into(),
                "image".into(),
            )])),
            url: Some("http://127.0.0.1:1/mcp".into()),
            headers: None,
            deferred: None,
            startup_timeout_ms: Some(50),
        },
    );
    // A formerly ordinary conversation may already have an uploaded image.
    // The local session keeps it, while creation requests omit pixels.
    let mut history = saved;
    history.id = "references".into();
    let creator = AionrsAgentManager::new_with_managed_provider(
        "references".into(),
        root.path().to_string_lossy().into(),
        cfg,
        Some(history),
        vec![],
        Some(provider),
    )
    .await
    .unwrap();
    let mut input = message();
    input.files.push(path.to_string_lossy().into());
    creator.send_message(input).await.unwrap();
    catalog.selected.send_replace((ChatCompletions, true));
    creator.send_message(message()).await.unwrap();
    let calls = calls.lock().unwrap();
    let creation = &calls[3..];
    assert!(creation[0]["input"].to_string().contains("test.png"));
    assert!(creation[0]["input"].to_string().contains("[Image omitted:"));
    assert!(
        creation.last().unwrap()["messages"]
            .to_string()
            .contains("[Image omitted:")
    );
    assert!(
        creation.iter().all(|body| !body.to_string().contains(IMAGE)),
        "ViewImage must not attach reference pixels in a follow-up or a child"
    );
    assert!(creation.iter().all(|body| !advertises_view_image(body)));
    assert!(
        creation[1]["input"]
            .to_string()
            .contains("not available in this runtime")
    );
    assert!(creation[2]["input"].to_string().contains("CHILD_REFERENCE"));
    assert!(
        creation[3]["input"]
            .to_string()
            .contains("not available in this runtime")
    );
    let saved = aion_agent::session::SessionManager::new(root.path().join("sessions"), 100)
        .load("references")
        .unwrap();
    assert_eq!(
        saved
            .messages
            .iter()
            .flat_map(|m| &m.content)
            .filter(|b| matches!(b, ContentBlock::Image { .. }))
            .count(),
        1
    );
    server.abort();
}

#[tokio::test]
async fn managed_dispatch_keeps_provenance_atomic_through_first_post_only() {
    use crate::AgentInstance;
    use OpenAiApiMode::{ChatCompletions, Responses};
    use openh3_common::HistoricalModelSource;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let catalog = Arc::new(Catalog {
        endpoint: format!("http://{}", listener.local_addr().unwrap()),
        lifetime: watch::channel(false).0,
        selected: watch::channel((ChatCompletions, true)).0,
        gate: Default::default(),
        images: Default::default(),
    });
    let calls = Arc::new(std::sync::Mutex::new(Vec::new()));
    let app = Router::new().route(
        "/{*path}",
        post({
            let calls = calls.clone();
            let catalog = catalog.clone();
            move |uri: Uri, Json(body): Json<Value>| {
                calls.lock().unwrap().push((uri.path().to_owned(), body));
                let catalog = catalog.clone();
                async move {
                    let _guard = catalog.gate.lock().await;
                    let mode = if uri.path() == "/v1/responses" {
                        Responses
                    } else {
                        ChatCompletions
                    };
                    (
                        [("content-type", "text/event-stream")],
                        format!("{}{}", text(mode, "retained"), done(mode)),
                    )
                }
            }
        }),
    );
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
    let agent = AgentInstance::Aionrs(Arc::new(
        AionrsAgentManager::new_with_managed_provider(
            "atomic".into(),
            dir.path().to_string_lossy().into(),
            config(dir.path(), ChatCompletions),
            None,
            vec![],
            Some(provider),
        )
        .await
        .unwrap(),
    ));
    let prepared = agent.prepare_turn("owner", "first").await.unwrap();
    assert!(catalog.gate.try_lock().is_err());
    assert!(
        matches!(prepared.historical_source(), Some(HistoricalModelSource::CloudAccount {protocol, ..}) if protocol=="chat_completions")
    );
    // A second window publishes a protocol change between the DB source
    // stamp and the relay's dispatch. This is a local race, before any POST.
    let refresh = async {
        let _guard = catalog.gate.lock().await;
        catalog.selected.send_replace((Responses, true));
    };
    let (_, sent) = tokio::time::timeout(Duration::from_secs(5), async {
        tokio::join!(biased; refresh, prepared.send_message(message()))
    })
    .await
    .expect("the dispatch gate must not span HTTP");
    assert!(
        sent.is_ok(),
        "initial dispatch rejected after provenance was stamped: {sent:?}"
    );
    let next = agent.prepare_turn("owner", "second").await.unwrap();
    assert!(
        matches!(next.historical_source(), Some(HistoricalModelSource::CloudAccount {protocol, ..}) if protocol=="responses")
    );
    next.send_message(message()).await.unwrap();
    let calls = calls.lock().unwrap();
    assert_eq!(calls.len(), 2);
    assert_eq!(calls[0].0, "/v1/chat/completions");
    assert_eq!(calls[1].0, "/v1/responses");
    assert_eq!(calls[1].1["input"].to_string().matches("retained").count(), 1);
    let saved = aion_agent::session::SessionManager::new(dir.path().join("sessions"), 100)
        .load("atomic")
        .unwrap();
    assert_eq!(saved.messages.len(), 4);
    server.abort();
}

#[tokio::test]
async fn managed_dispatch_stops_after_a_compaction_failure() {
    use crate::protocol::events::AgentStreamEvent;
    use aion_agent::session::SessionManager;
    use aion_types::message::Role;
    use axum::http::StatusCode;
    for failure in ["denied", "interrupted"] {
        let dir = tempfile::tempdir().unwrap();
        let mode = OpenAiApiMode::ChatCompletions;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let catalog = Arc::new(Catalog {
            endpoint: format!("http://{}", listener.local_addr().unwrap()),
            lifetime: watch::channel(false).0,
            selected: watch::channel((mode, true)).0,
            gate: Default::default(),
            images: Default::default(),
        });
        let calls = Arc::new(std::sync::Mutex::new(Vec::new()));
        let app = Router::new().route(
            "/v1/chat/completions",
            post({
                let calls = calls.clone();
                let catalog = catalog.clone();
                move |Json(body): Json<Value>| {
                    let catalog = catalog.clone();
                    let first = {
                        let mut calls = calls.lock().unwrap();
                        calls.push(body);
                        calls.len() == 1
                    };
                    async move {
                        let _gate = catalog.gate.lock().await;
                        let (status, event) = if !first {
                            (StatusCode::OK, format!("{}{}", text(mode, "unexpected"), done(mode)))
                        } else if failure == "denied" {
                            (StatusCode::FORBIDDEN, "FORBIDDEN_PRIVATE".to_string())
                        } else {
                            (
                                StatusCode::OK,
                                format!("{}data: broken-json\n\n", text(mode, "PRIVATE_SUMMARY")),
                            )
                        };
                        (status, [("content-type", "text/event-stream")], event)
                    }
                }
            }),
        );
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
        let config = config(dir.path(), mode);
        let sessions = SessionManager::new(config.session_directory.clone(), 100);
        let mut saved = sessions
            .create("openai", "test-model", dir.path().to_str().unwrap(), Some("compact"))
            .unwrap();
        saved.messages.push(Message::new(
            Role::User,
            vec![ContentBlock::Text {
                text: "old message".into(),
            }],
        ));
        saved.messages.push(Message::new(
            Role::Assistant,
            vec![ContentBlock::Text {
                text: "old answer".into(),
            }],
        ));
        // Force autocompaction without also triggering the emergency stop.
        saved.context_state.context_usage = 62_000;
        sessions.save(&saved).unwrap();
        let manager = AionrsAgentManager::new_with_managed_provider(
            "compact".into(),
            dir.path().to_string_lossy().into(),
            config,
            Some(saved),
            vec![],
            Some(provider),
        )
        .await
        .unwrap();
        let mut events = manager.subscribe();
        let result = tokio::time::timeout(Duration::from_secs(10), manager.send_message(message()))
            .await
            .unwrap();
        let calls = calls.lock().unwrap();
        assert_eq!(
            calls.len(),
            1,
            "failed compaction must not fall through to inference: {failure}"
        );
        assert!(
            calls[0]["messages"]
                .to_string()
                .contains("tasked with summarizing conversations")
        );
        assert!(calls[0].get("tools").is_none());
        assert!(calls[0].get("thinking").is_none());
        assert_eq!(calls[0]["max_tokens"], 800);
        let error = result.unwrap_err();
        assert_eq!(
            error.code(),
            Some(if failure == "denied" {
                openh3_api_types::AgentErrorCode::UserLlmProviderPermissionDenied
            } else {
                openh3_api_types::AgentErrorCode::UserAgentProtocolParseError
            })
        );
        assert!(!format!("{error:?}").contains("PRIVATE"));
        let mut errors = 0;
        while let Ok(event) = events.try_recv() {
            match event {
                AgentStreamEvent::Error(_) => errors += 1,
                AgentStreamEvent::Finish(_) | AgentStreamEvent::AcpPermission(_) => {
                    panic!("unexpected event after compact failure")
                }
                _ => {}
            }
        }
        assert_eq!(errors, 1);
        let persisted = sessions.load("compact").unwrap();
        assert_eq!(persisted.context_state.compact_count, 0);
        assert_eq!(persisted.messages.len(), 3);
        assert!(matches!(&persisted.messages[1].content[0],ContentBlock::Text {text} if text=="old answer"));
        assert!(catalog.gate.try_lock().is_ok());
        server.abort();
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
        gate: Default::default(),
        images: Default::default(),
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
        gate: Default::default(),
        images: Default::default(),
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
    assert!(catalog.gate.try_lock().is_ok());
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
        gate: Default::default(),
        images: Default::default(),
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
        gate: Default::default(),
        images: Default::default(),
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
