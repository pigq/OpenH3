use super::*;

fn creation_request() -> serde_json::Value {
    json!({
        "kind": "video", "source": "local", "id": "h3-fp8", "name": "H3 FP8",
        "state": "verified", "profileId": "h3-profile", "family": "h3", "intent": "generate",
        "modelConstraint": {"modelSetId": "h3-models", "selectionRevision": 7,
            "workflowMode": "fixed", "fixedWorkflowId": "h3-text-video"},
        "api_key": "ROW_SECRET_MUST_NOT_LEAK", "installationInput": "OLD_INSTALLATION_TEXT"
    })
}

#[tokio::test]
async fn creation_context_reaches_agent_but_not_user_history_or_broadcast() {
    let db = init_database_memory().await.unwrap();
    seed_test_user(db.pool(), "user_1").await;
    let repo = Arc::new(openh3_db::SqliteConversationRepository::new(db.pool().clone()));
    let broadcaster = Arc::new(MockBroadcaster::new());
    let task_mgr = Arc::new(MockTaskManager::new());
    let task_mgr_dyn: Arc<dyn IWorkerTaskManager> = task_mgr.clone();
    let svc = ConversationService::new(
        std::env::temp_dir(),
        broadcaster.clone(),
        Arc::new(FixedSkillResolver { names: vec![] }),
        task_mgr_dyn.clone(),
        repo.clone(),
        Arc::new(StubAgentMetadataRepo),
        Arc::new(StubAcpSessionRepo::default()),
    );
    let mut create = make_create_req();
    create.extra["creation_request"] = creation_request();
    let conv = svc.create("user_1", create).await.unwrap();
    let agent = Arc::new(ScriptedAgent::new(&conv.id, vec![]));
    task_mgr.insert_agent(&conv.id, AgentInstance::Mock(agent.clone()));
    broadcaster.take_events();

    for input in ["A sunrise over the sea", "Make it warmer"] {
        let req = serde_json::from_value(json!({
            "content": input, "agent_context": "PRIVATE_RUNTIME_INSTRUCTION",
            "creation_settings": {"model": "CLIENT_SPOOF"}
        }))
        .unwrap();
        let sent = svc.send_message("user_1", &conv.id, req, &task_mgr_dyn).await.unwrap();
        wait_for_turn_released(&svc, &conv.id).await;
        let rows = repo
            .list_messages_page(
                "user_1",
                &conv.id,
                &MessagePageParams {
                    limit: 20,
                    direction: MessagePageDirection::InitialLatest,
                },
            )
            .await
            .unwrap()
            .items;
        let row = rows
            .iter()
            .find(|row| row.msg_id.as_deref() == Some(sent.msg_id.as_str()))
            .unwrap();
        let body: serde_json::Value = serde_json::from_str(&row.content).unwrap();
        assert_eq!(
            body,
            json!({"content": input, "creation_settings": {
                "kind": "video", "source": "local", "model": "H3 FP8"
            }})
        );
        assert!(!row.hidden);
        let events = broadcaster.take_events();
        let event = events.iter().find(|event| event.name == "message.userCreated").unwrap();
        assert_eq!(event.data["content"], input);
        assert_eq!(event.data["creation_settings"], body["creation_settings"]);
        assert!(
            !serde_json::to_string(&event.data)
                .unwrap()
                .contains("PRIVATE_RUNTIME_INSTRUCTION")
        );
    }
    let sent = agent.sent_contents();
    assert_eq!(sent.len(), 2);
    for content in sent {
        for expected in [
            "H3 FP8",
            "h3-fp8",
            "h3-profile",
            "h3-text-video",
            "PRIVATE_RUNTIME_INSTRUCTION",
        ] {
            assert!(content.contains(expected), "agent lost {expected}: {content}");
        }
        for excluded in ["ROW_SECRET_MUST_NOT_LEAK", "OLD_INSTALLATION_TEXT", "CLIENT_SPOOF"] {
            assert!(!content.contains(excluded));
        }
    }
    let search = repo
        .search_messages("user_1", "PRIVATE_RUNTIME_INSTRUCTION", 1, 20)
        .await
        .unwrap();
    assert_eq!(search.total, 0);
}

#[tokio::test]
async fn creation_context_rejects_oversized_agent_context_before_persist_or_delivery() {
    let (svc, broadcaster, repo, task_mgr) = make_service();
    let conv = svc.create("user_1", make_create_req()).await.unwrap();
    broadcaster.take_events();
    let req = serde_json::from_value(json!({"content": "Hello", "agent_context": "x".repeat(32 * 1024 + 1)})).unwrap();
    let error = svc
        .send_message("user_1", &conv.id, req, &task_mgr)
        .await
        .expect_err("oversized context must fail");
    assert!(matches!(error, ConversationError::BadRequest { .. }));
    assert!(repo.messages.lock().unwrap().is_empty());
    assert!(!svc.runtime_state().is_claimed(&conv.id));
    assert!(
        !broadcaster
            .take_events()
            .iter()
            .any(|event| event.name == "message.userCreated")
    );
}

#[tokio::test]
async fn creation_context_midturn_persists_only_user_text_and_metadata() {
    let (svc, broadcaster, repo, _) = make_service();
    let mut create = make_create_req();
    create.extra["creation_request"] = creation_request();
    let conv = svc.create("user_1", create).await.unwrap();
    let _claim = svc.runtime_state().try_claim_turn(&conv.id, "turn_active").unwrap();
    let agent = Arc::new(MidturnMockAgent::new(&conv.id));
    let task_mgr = Arc::new(MockTaskManager::new());
    task_mgr.insert_agent(&conv.id, AgentInstance::Mock(agent.clone()));
    let task_mgr_dyn: Arc<dyn IWorkerTaskManager> = task_mgr;
    broadcaster.take_events();
    let req = serde_json::from_value(json!({"content": "Make it warmer", "agent_context": "PRIVATE_MIDTURN"})).unwrap();
    let response = svc.send_message("user_1", &conv.id, req, &task_mgr_dyn).await.unwrap();
    assert!(response.delivered_midturn);
    let delivered = agent.delivered.lock().unwrap();
    assert!(delivered[0].content.contains("PRIVATE_MIDTURN"));
    assert!(delivered[0].content.contains("h3-profile"));
    let rows = repo.messages.lock().unwrap();
    let row = rows
        .iter()
        .find(|row| row.msg_id.as_deref() == Some(response.msg_id.as_str()))
        .unwrap();
    let body: serde_json::Value = serde_json::from_str(&row.content).unwrap();
    assert_eq!(body["content"], "Make it warmer");
    assert_eq!(body["creation_settings"]["model"], "H3 FP8");
    assert!(!row.content.contains("PRIVATE_MIDTURN"));
    let events = broadcaster.take_events();
    let event = events.iter().find(|event| event.name == "message.userCreated").unwrap();
    assert_eq!(event.data["content"], "Make it warmer");
    assert_eq!(event.data["creation_settings"], body["creation_settings"]);
}

#[tokio::test]
async fn creation_context_turn_ended_fallback_carries_context_without_duplicate_user_row() {
    let (svc, broadcaster, repo, _) = make_service();
    let mut create = make_create_req();
    create.extra["creation_request"] = creation_request();
    let conv = svc.create("user_1", create).await.unwrap();
    let claim = svc.runtime_state().try_claim_turn(&conv.id, "turn_active").unwrap();
    let agent = Arc::new(MidturnMockAgent::new(&conv.id));
    *agent.scripted_error.lock().unwrap() = Some(AgentSendError::from_agent_error(AgentError::bad_gateway(
        "backend transport error: no active turn to steer",
    )));
    *agent.held_claim.lock().unwrap() = Some(claim);
    let task_mgr = Arc::new(MockTaskManager::new());
    task_mgr.insert_agent(&conv.id, AgentInstance::Mock(agent.clone()));
    let task_mgr_dyn: Arc<dyn IWorkerTaskManager> = task_mgr;
    broadcaster.take_events();
    let req =
        serde_json::from_value(json!({"content": "Keep the same model", "agent_context": "PRIVATE_FALLBACK"})).unwrap();
    let response = svc.send_message("user_1", &conv.id, req, &task_mgr_dyn).await.unwrap();
    wait_for_turn_released(&svc, &conv.id).await;
    assert!(!response.delivered_midturn);
    let sent = agent.sent.lock().unwrap();
    assert_eq!(sent.len(), 1);
    assert!(sent[0].content.contains("PRIVATE_FALLBACK"));
    assert!(sent[0].content.contains("h3-profile"));
    let rows = repo.messages.lock().unwrap();
    let users: Vec<_> = rows
        .iter()
        .filter(|row| row.position.as_deref() == Some("right"))
        .collect();
    assert_eq!(users.len(), 1);
    assert!(!users[0].content.contains("PRIVATE_FALLBACK"));
    assert_eq!(users[0].status.as_deref(), Some("finish"));
    let events = broadcaster.take_events();
    assert_eq!(
        events
            .iter()
            .filter(|event| event.name == "message.userCreated")
            .count(),
        1
    );
}

#[tokio::test]
async fn creation_context_survives_clean_retry_without_persisting_instruction() {
    let (svc, _, repo, _) = make_service();
    let mut create = make_create_req();
    create.extra["creation_request"] = creation_request();
    let conv = svc.create("user_1", create).await.unwrap();
    let first = Arc::new(ScriptedAgent::new(
        &conv.id,
        vec![vec![AgentStreamEvent::Error(ErrorEventData {
            message: "temporary provider failure".into(),
            code: Some(AgentErrorCode::UnknownUpstreamError),
            ownership: None,
            detail: None,
            workspace_path: None,
            retryable: Some(true),
            feedback_recommended: None,
            resolution: None,
        })]],
    ));
    let second = Arc::new(ScriptedAgent::new(&conv.id, vec![]));
    let task_mgr = Arc::new(RebuildingScriptedTaskManager::new(vec![
        AgentInstance::Mock(first.clone()),
        AgentInstance::Mock(second.clone()),
    ]));
    let task_mgr_dyn: Arc<dyn IWorkerTaskManager> = task_mgr.clone();
    let req = serde_json::from_value(json!({"content": "A sunrise", "agent_context": "PRIVATE_RETRY"})).unwrap();
    svc.send_message("user_1", &conv.id, req, &task_mgr_dyn).await.unwrap();
    wait_for_turn_released(&svc, &conv.id).await;
    assert_eq!(task_mgr.build_count(), 2);
    assert_eq!(first.sent_contents(), second.sent_contents());
    assert!(second.sent_contents()[0].contains("PRIVATE_RETRY"));
    assert!(second.sent_contents()[0].contains("h3-profile"));
    let rows = repo.messages.lock().unwrap();
    let users: Vec<_> = rows
        .iter()
        .filter(|row| row.position.as_deref() == Some("right"))
        .collect();
    assert_eq!(users.len(), 1);
    assert!(!users[0].content.contains("PRIVATE_RETRY"));
}

#[tokio::test]
async fn creation_context_keeps_attachment_marker_last_in_agent_and_user_content() {
    let work_root = tempfile::tempdir().unwrap();
    let (svc, broadcaster, repo, _) = make_service_with_workspace_root(work_root.path().to_path_buf());
    svc.with_project_service(make_injected_project_service(work_root.path()).await);
    let mut create = make_create_req();
    create.extra["creation_request"] = creation_request();
    let conv = svc.create("user_1", create).await.unwrap();
    let agent = Arc::new(ScriptedAgent::new(&conv.id, vec![]));
    let task_mgr = Arc::new(MockTaskManager::new());
    task_mgr.insert_agent(&conv.id, AgentInstance::Mock(agent.clone()));
    let task_mgr_dyn: Arc<dyn IWorkerTaskManager> = task_mgr;
    let attachment = work_root.path().join("source.txt");
    std::fs::write(&attachment, "reference").unwrap();
    broadcaster.take_events();
    let req = serde_json::from_value(json!({
        "content": "Use this reference", "agent_context": "PRIVATE_ATTACHMENT_CONTEXT",
        "files": [{"kind": "local", "path": attachment.to_string_lossy()}],
    }))
    .unwrap();
    let response = svc.send_message("user_1", &conv.id, req, &task_mgr_dyn).await.unwrap();
    wait_for_turn_released(&svc, &conv.id).await;
    let rows = repo.messages.lock().unwrap();
    let row = rows
        .iter()
        .find(|row| row.msg_id.as_deref() == Some(response.msg_id.as_str()))
        .unwrap();
    let body: serde_json::Value = serde_json::from_str(&row.content).unwrap();
    let visible = body["content"].as_str().unwrap();
    assert!(visible.starts_with("Use this reference\n\n[[AION_FILES]]\n"));
    assert!(!visible.contains("PRIVATE_ATTACHMENT_CONTEXT"));
    let sent = agent.sent_contents();
    assert!(sent[0].contains("PRIVATE_ATTACHMENT_CONTEXT"));
    assert!(sent[0].ends_with(visible));
    assert_eq!(sent[0].split("[[AION_FILES]]").count(), 2);
}

#[tokio::test]
async fn creation_context_accepts_max_bytes_and_keeps_ordinary_chat_clean() {
    let (svc, broadcaster, repo, _) = make_service();
    let conv = svc.create("user_1", make_create_req()).await.unwrap();
    let agent = Arc::new(ScriptedAgent::new(&conv.id, vec![]));
    let task_mgr = Arc::new(MockTaskManager::new());
    task_mgr.insert_agent(&conv.id, AgentInstance::Mock(agent.clone()));
    let task_mgr_dyn: Arc<dyn IWorkerTaskManager> = task_mgr;
    broadcaster.take_events();
    let context = "é".repeat(16 * 1024);
    let req = serde_json::from_value(json!({"content": "Hello", "agent_context": context})).unwrap();
    svc.send_message("user_1", &conv.id, req, &task_mgr_dyn).await.unwrap();
    wait_for_turn_released(&svc, &conv.id).await;
    assert!(agent.sent_contents()[0].contains(&context));
    let rows = repo.messages.lock().unwrap();
    let user = rows
        .iter()
        .find(|row| row.position.as_deref() == Some("right"))
        .unwrap();
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&user.content).unwrap(),
        json!({"content": "Hello"})
    );
    let events = broadcaster.take_events();
    let event = events.iter().find(|event| event.name == "message.userCreated").unwrap();
    assert!(event.data.get("creation_settings").is_none());
}

#[tokio::test]
async fn creation_context_rejects_multibyte_bytes_over_limit() {
    let (svc, _, repo, task_mgr) = make_service();
    let conv = svc.create("user_1", make_create_req()).await.unwrap();
    let req = serde_json::from_value(json!({"content": "Hello", "agent_context": "é".repeat(16 * 1024 + 1)})).unwrap();
    let error = svc
        .send_message("user_1", &conv.id, req, &task_mgr)
        .await
        .expect_err("byte limit applies to UTF-8");
    assert!(matches!(error, ConversationError::BadRequest { .. }));
    assert!(repo.messages.lock().unwrap().is_empty());
}

#[tokio::test]
async fn creation_context_omits_invalid_display_fields_but_retains_execution_selection() {
    for invalid in [
        serde_json::Value::Null,
        json!("MODEL\nUNTRUSTED_INSTRUCTION"),
        json!("x".repeat(257)),
    ] {
        let (svc, broadcaster, repo, _) = make_service();
        let mut create = make_create_req();
        let mut selection = creation_request();
        selection["name"] = invalid;
        create.extra["creation_request"] = selection;
        let conv = svc.create("user_1", create).await.unwrap();
        let agent = Arc::new(ScriptedAgent::new(&conv.id, vec![]));
        let task_mgr = Arc::new(MockTaskManager::new());
        task_mgr.insert_agent(&conv.id, AgentInstance::Mock(agent.clone()));
        let task_mgr_dyn: Arc<dyn IWorkerTaskManager> = task_mgr;
        broadcaster.take_events();
        svc.send_message("user_1", &conv.id, make_send_req(), &task_mgr_dyn)
            .await
            .unwrap();
        wait_for_turn_released(&svc, &conv.id).await;
        assert!(agent.sent_contents()[0].contains("h3-fp8"));
        assert!(agent.sent_contents()[0].contains("h3-profile"));
        assert!(!agent.sent_contents()[0].contains("UNTRUSTED_INSTRUCTION"));
        let rows = repo.messages.lock().unwrap();
        let user = rows
            .iter()
            .find(|row| row.position.as_deref() == Some("right"))
            .unwrap();
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&user.content).unwrap(),
            json!({"content": "Hello"})
        );
        let events = broadcaster.take_events();
        let event = events.iter().find(|event| event.name == "message.userCreated").unwrap();
        assert!(event.data.get("creation_settings").is_none());
    }
}

#[tokio::test]
async fn creation_context_preserves_real_component_model_identity_and_workflow_constraints() {
    // Mirrors getComfyModelSetId: family/kind/quantization plus canonical component JSON strings.
    let components: Vec<String> = ["diffusion", "text-encoder", "vae"]
        .into_iter()
        .map(|role| json!([role, "fp8", 4_000_000_000_u64, format!("sha256:{}", "a".repeat(64))]).to_string())
        .collect();
    let model_set = format!(
        "model:{}",
        json!(["h3", "video", "fp8", components[0], components[1], components[2]])
    );
    assert!(model_set.len() > 256);
    let (svc, _, repo, _) = make_service();
    let mut create = make_create_req();
    let mut selection = creation_request();
    selection["modelConstraint"]["modelSetId"] = json!(model_set);
    create.extra["creation_request"] = selection;
    let conv = svc.create("user_1", create).await.unwrap();
    let agent = Arc::new(ScriptedAgent::new(&conv.id, vec![]));
    let task_mgr = Arc::new(MockTaskManager::new());
    task_mgr.insert_agent(&conv.id, AgentInstance::Mock(agent.clone()));
    let task_mgr_dyn: Arc<dyn IWorkerTaskManager> = task_mgr;
    svc.send_message("user_1", &conv.id, make_send_req(), &task_mgr_dyn)
        .await
        .unwrap();
    wait_for_turn_released(&svc, &conv.id).await;
    let contents = agent.sent_contents();
    let selection_text = contents[0].split_once('\n').unwrap().1.splitn(2, '\n').nth(1).unwrap();
    let selection_json = selection_text.split_once("\n</openh3_creation_context>").unwrap().0;
    let sent: serde_json::Value = serde_json::from_str(selection_json).unwrap();
    assert_eq!(sent["modelConstraint"]["modelSetId"], model_set);
    assert_eq!(sent["modelConstraint"]["workflowMode"], "fixed");
    assert_eq!(sent["modelConstraint"]["fixedWorkflowId"], "h3-text-video");
    assert_eq!(sent["modelConstraint"]["selectionRevision"], 7);
    let rows = repo.messages.lock().unwrap();
    let user = rows
        .iter()
        .find(|row| row.position.as_deref() == Some("right"))
        .unwrap();
    assert!(!user.content.contains("sha256"));
}

#[tokio::test]
async fn creation_context_rejects_saved_fixed_workflow_that_cannot_fit_context_budget() {
    let (svc, broadcaster, repo, task_mgr) = make_service();
    let mut create = make_create_req();
    let mut selection = creation_request();
    selection["modelConstraint"]["fixedWorkflowId"] = json!("w".repeat(32 * 1024));
    create.extra["creation_request"] = selection;
    let conv = svc.create("user_1", create).await.unwrap();
    broadcaster.take_events();
    let error = svc
        .send_message("user_1", &conv.id, make_send_req(), &task_mgr)
        .await
        .expect_err("a fixed workflow must never be silently dropped to fit the budget");
    assert!(matches!(error, ConversationError::BadRequest { .. }));
    assert!(repo.messages.lock().unwrap().is_empty());
    assert!(!svc.runtime_state().is_claimed(&conv.id));
    assert!(
        !broadcaster
            .take_events()
            .iter()
            .any(|event| event.name == "message.userCreated")
    );
}

#[tokio::test]
async fn creation_context_uses_latest_saved_selection_on_followup() {
    let (svc, _, repo, _) = make_service();
    let mut create = make_create_req();
    create.extra["creation_request"] = creation_request();
    let conv = svc.create("user_1", create).await.unwrap();
    let agent = Arc::new(ScriptedAgent::new(&conv.id, vec![]));
    let task_mgr = Arc::new(MockTaskManager::new());
    task_mgr.insert_agent(&conv.id, AgentInstance::Mock(agent.clone()));
    let task_mgr_dyn: Arc<dyn IWorkerTaskManager> = task_mgr;
    svc.send_message("user_1", &conv.id, make_send_req(), &task_mgr_dyn)
        .await
        .unwrap();
    wait_for_turn_released(&svc, &conv.id).await;
    {
        let mut rows = repo.rows.lock().unwrap();
        let row = rows.iter_mut().find(|row| row.id == conv.id).unwrap();
        let mut extra: serde_json::Value = serde_json::from_str(&row.extra).unwrap();
        extra["creation_request"]["id"] = json!("h3-bf16");
        extra["creation_request"]["name"] = json!("H3 BF16");
        row.extra = extra.to_string();
    }
    let req = serde_json::from_value(json!({"content": "Use the current selection"})).unwrap();
    let sent = svc.send_message("user_1", &conv.id, req, &task_mgr_dyn).await.unwrap();
    wait_for_turn_released(&svc, &conv.id).await;
    let contents = agent.sent_contents();
    assert!(contents[0].contains("h3-fp8"));
    assert!(contents[1].contains("h3-bf16"));
    assert!(!contents[1].contains("h3-fp8"));
    let rows = repo.messages.lock().unwrap();
    let user = rows
        .iter()
        .find(|row| row.msg_id.as_deref() == Some(sent.msg_id.as_str()))
        .unwrap();
    let body: serde_json::Value = serde_json::from_str(&user.content).unwrap();
    assert_eq!(body["creation_settings"]["model"], "H3 BF16");
}

#[tokio::test]
async fn creation_context_second_turn_local_commands_do_not_call_provider() {
    use axum::{Json, Router, routing::post};
    use openh3_ai_agent::manager::aionrs::AionrsAgentManager;
    use openh3_ai_agent::types::AionrsResolvedConfig;
    for command in [" /context all ", "/clear"] {
        let requests = Arc::new(Mutex::new(Vec::<serde_json::Value>::new()));
        let app = Router::new().route("/v1/{*endpoint}", post({
            let requests = requests.clone();
            move |Json(body): Json<serde_json::Value>| {
                let responses = body.get("input").is_some();
                requests.lock().unwrap().push(body);
                async move {
                    let body = if responses {
                        "data: {\"type\":\"response.output_text.delta\",\"delta\":\"OK\"}\n\ndata: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\",\"output\":[],\"usage\":{\"input_tokens\":10,\"output_tokens\":1}}}\n\n"
                    } else {
                        "data: {\"choices\":[{\"delta\":{\"content\":\"OK\"},\"finish_reason\":null}]}\n\ndata: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n"
                    };
                    ([("content-type", "text/event-stream")], body)
                }
            }
        }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let root = tempfile::tempdir().unwrap();
        let db = init_database_memory().await.unwrap();
        seed_test_user(db.pool(), "user_1").await;
        let repo = Arc::new(openh3_db::SqliteConversationRepository::new(db.pool().clone()));
        let broadcaster = Arc::new(MockBroadcaster::new());
        let task_mgr = Arc::new(MockTaskManager::new());
        let task_mgr_dyn: Arc<dyn IWorkerTaskManager> = task_mgr.clone();
        let svc = ConversationService::new(
            root.path().to_path_buf(),
            broadcaster.clone(),
            Arc::new(FixedSkillResolver { names: vec![] }),
            task_mgr_dyn.clone(),
            repo.clone(),
            Arc::new(StubAgentMetadataRepo),
            Arc::new(StubAcpSessionRepo::default()),
        );
        let mut create = make_create_req();
        create.extra["creation_request"] = creation_request();
        create.extra["workspace"] = json!(root.path().to_string_lossy());
        let conv = svc.create("user_1", create).await.unwrap();
        let config = AionrsResolvedConfig {
            thought_level: None,
            provider: "openai".into(),
            api_key: "test-only".into(),
            model: "test-model".into(),
            base_url: Some(format!("http://{address}/v1")),
            system_prompt: None,
            max_tokens: None,
            max_turns: Some(1),
            max_tool_call_malformed_turns: None,
            max_tool_call_failure_turns: None,
            compat_overrides: Default::default(),
            session_directory: root.path().join("sessions"),
            session_mode: None,
            skills: vec![],
            extra_mcp_servers: Default::default(),
            bedrock_config: None,
            runtime_env: vec![],
            prompt_dump_dir: None,
        };
        let manager = Arc::new(
            AionrsAgentManager::new(
                conv.id.clone(),
                root.path().to_string_lossy().into_owned(),
                config,
                None,
            )
            .await
            .unwrap(),
        );
        task_mgr.insert_agent(&conv.id, AgentInstance::Aionrs(manager));
        for input in [
            "FIRST_TURN_SENTINEL",
            command,
            "FOLLOWUP_SENTINEL",
            "/contextual",
            "/nonexistent",
        ] {
            let before = requests.lock().unwrap().len();
            let req =
                serde_json::from_value(json!({"content": input, "agent_context": "PRIVATE_COMMAND_CONTEXT"})).unwrap();
            let sent = svc.send_message("user_1", &conv.id, req, &task_mgr_dyn).await.unwrap();
            wait_for_turn_released(&svc, &conv.id).await;
            let events = broadcaster.take_events();
            if input == command {
                assert_eq!(
                    requests.lock().unwrap().len(),
                    before,
                    "local command reached provider: {command}"
                );
                let expected = if command.contains("context") {
                    "Context Usage"
                } else {
                    "Conversation cleared"
                };
                assert!(
                    events.iter().any(|event| event.data.to_string().contains(expected)),
                    "missing local result {expected}"
                );
            } else {
                assert_eq!(
                    requests.lock().unwrap().len(),
                    before + 1,
                    "ordinary input must reach provider"
                );
            }
            let rows = repo
                .list_messages_page(
                    "user_1",
                    &conv.id,
                    &MessagePageParams {
                        limit: 100,
                        direction: MessagePageDirection::InitialLatest,
                    },
                )
                .await
                .unwrap()
                .items;
            let user = rows
                .iter()
                .find(|row| row.msg_id.as_deref() == Some(sent.msg_id.as_str()))
                .unwrap();
            assert_eq!(
                serde_json::from_str::<serde_json::Value>(&user.content).unwrap()["content"],
                input
            );
            assert!(!user.content.contains("PRIVATE_COMMAND_CONTEXT"));
        }
        let requests = requests.lock().unwrap();
        assert_eq!(requests.len(), 4);
        assert!(requests[1].to_string().contains("h3-profile"));
        assert_eq!(
            requests[1].to_string().contains("FIRST_TURN_SENTINEL"),
            command.contains("context")
        );
        assert!(requests[2].to_string().contains("openh3_creation_context"));
        assert!(requests[3].to_string().contains("PRIVATE_COMMAND_CONTEXT"));
        drop(requests);
        server.abort();
    }
}
