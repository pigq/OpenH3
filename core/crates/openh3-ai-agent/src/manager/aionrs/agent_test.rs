use std::collections::HashMap;
use std::env;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use aion_config::config::{McpServerConfig, TransportType};
use tokio::sync::broadcast::error::TryRecvError;
use tokio::time::timeout;

use super::*;
use crate::agent_task::IAgentTask;
use crate::protocol::events::FinishEventData;

/// Opt-in desktop smoke test. A local provider drives the real MCP process
/// and checks the next request, without sending any prompt to a model service.
#[tokio::test]
#[ignore = "requires the bundled desktop video MCP and public internet"]
async fn desktop_research_round_trip() {
    use axum::{Json, Router, routing::post};
    use serde_json::json;
    let recorded = Arc::new(std::sync::Mutex::new(Vec::<Value>::new()));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let app = Router::new().route("/v1/chat/completions", post({
        let recorded = recorded.clone();
        move |Json(body): Json<Value>| {
            let mut calls = recorded.lock().unwrap();
            let next = match calls.len() {
                0 => Some(("openh3_web_search", json!({"query":"\"班度科技\" 公司 官网 主营业务","limit":5}))),
                1 => {
                    let text = body["messages"].as_array().unwrap().last().unwrap()["content"].as_str().unwrap();
                    let hits: Value = serde_json::from_str(text).unwrap_or_default();
                    if hits.get("results").is_none() {
                        eprintln!("Public search fixture returned non-results: {}", text.chars().take(145).collect::<String>());
                    }
                    hits["results"].as_array().and_then(|items| items.iter().find(|item|
                        item["url"].as_str().is_some_and(|url| url.starts_with("https://www.pendu3d.com/"))
                    )).map(|item| ("openh3_web_fetch", json!({"url":item["url"],"maxChars":3000})))
                }
                3 => Some(("ToolSearch",json!({"query":"openh3_comfy_profiles"}))),
                _ => None
            };
            calls.push(body);
            let id = calls.len();
            let (delta, finish) = match next {
                Some((name,args)) => (json!({"tool_calls":[{"index":0,"id":format!("tool-{id}"),"type":"function","function":{"name":name,"arguments":args.to_string()}}]}),"tool_calls"),
                None => (json!({"content":"done"}),"stop")
            };
            async move {
                ([("content-type","text/event-stream")], format!("data: {}\n\ndata: {}\n\ndata: [DONE]\n\n",
                    json!({"choices":[{"delta":delta,"finish_reason":null}]}),
                    json!({"choices":[{"delta":{},"finish_reason":finish}]})))
            }
        }
    }));
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let temp = tempfile::tempdir().unwrap();
    let mut config = make_test_config();
    config.provider = "openai".into();
    config.model = "fixture".into();
    config.base_url = Some(format!("http://{addr}/v1"));
    config.session_mode = Some("yolo".into());
    config.compat_overrides.openai_api_mode = Some(aion_config::compat::OpenAiApiMode::ChatCompletions);
    config.session_directory = temp.path().join("sessions");
    config.extra_mcp_servers.insert(
        "openh3-video-media".into(),
        McpServerConfig {
            transport: TransportType::Stdio,
            command: Some(env::var("OPENH3_TEST_NODE").unwrap()),
            args: Some(vec![env::var("OPENH3_TEST_MCP").unwrap()]),
            env: Some(HashMap::from([("ELECTRON_RUN_AS_NODE".into(), "1".into())])),
            url: None,
            headers: None,
            deferred: Some(false),
            startup_timeout_ms: Some(15000),
        },
    );
    let manager = AionrsAgentManager::new(
        "web-smoke".into(),
        temp.path().to_string_lossy().into_owned(),
        config,
        None,
    )
    .await
    .unwrap();
    println!("MCP startup: {:?}", manager.mcp_statuses());
    timeout(
        Duration::from_secs(50),
        manager.engine.lock().await.run("介绍一下班度科技这个企业", "research"),
    )
    .await
    .unwrap()
    .unwrap();
    let mut engine = manager.engine.lock().await;
    engine.run("请检查可用的本地环境", "discover").await.unwrap();
    engine.run("帮我生成一段视频", "media").await.unwrap();
    server.abort();
    let calls = recorded.lock().unwrap();
    let tools = calls[0]["tools"].as_array().unwrap();
    let names = tools
        .iter()
        .map(|t| t["function"]["name"].as_str().unwrap())
        .collect::<Vec<_>>();
    println!(
        "model calls={} advertised={} canonical={} legacy={}",
        calls.len(),
        names.len(),
        names.iter().filter(|n| n.starts_with("openh3_")).count(),
        names.iter().filter(|n| n.starts_with("aionui_")).count()
    );
    assert!(names.contains(&"openh3_web_search") && names.contains(&"openh3_web_fetch"));
    assert!(!names.contains(&"aionui_web_search") && !names.contains(&"aionui_web_fetch"));
    assert!(names.contains(&"ReadDocument") && names.contains(&"ToolSearch"));
    assert!(!names.iter().any(|n| n.contains("comfy_") || n.contains("h3_install")));
    assert_eq!(calls.len(), 6);
    let discovery = calls[4]["tools"].as_array().unwrap();
    assert!(
        discovery
            .iter()
            .any(|t| t["function"]["name"] == "openh3_comfy_profiles")
    );
    let media = calls[5]["tools"].as_array().unwrap();
    assert!(media.iter().any(|t| t["function"]["name"] == "openh3_comfy_generate"));
    let bytes = serde_json::to_vec(tools).unwrap().len();
    let all_bytes = serde_json::to_vec(media).unwrap().len();
    println!(
        "Same registry: full tools={} bytes={all_bytes}, research tools={} bytes={bytes}, discovered tools={}",
        media.len(),
        tools.len(),
        discovery.len()
    );
    assert!(bytes < all_bytes);
    let fetched = calls[2]["messages"].as_array().unwrap().last().unwrap()["content"]
        .as_str()
        .unwrap();
    assert!(fetched.contains("班度科技") && fetched.contains("裸眼3D"));
}

#[tokio::test]
async fn capability_query_matches_tools_available_to_current_model() {
    use aion_types::message::ImageInputCapability;
    use axum::{Json, Router, routing::post};
    use base64::Engine;
    use serde_json::json;
    for capability in [ImageInputCapability::Supported, ImageInputCapability::Unknown] {
        let image_dir = tempfile::tempdir().unwrap();
        let image_path = image_dir.path().join("probe.png");
        let encoded = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aD1kAAAAASUVORK5CYII=";
        fs::write(
            &image_path,
            base64::engine::general_purpose::STANDARD.decode(encoded).unwrap(),
        )
        .unwrap();
        let image_args = json!({"file_path": image_path.to_string_lossy()}).to_string();
        let requests = Arc::new(std::sync::Mutex::new(Vec::<Value>::new()));
        let app = Router::new().route("/v1/chat/completions", post({
            let requests = requests.clone();
            move |Json(body): Json<Value>| {
                let mut requests = requests.lock().unwrap();
                requests.push(body);
                let step = requests.len();
                let image_args = image_args.clone();
                async move {
                    let first = step == 1;
                    let load_image = step == 2 && capability == ImageInputCapability::Supported;
                    let delta = if first {
                        json!({"tool_calls":[{"index":0,"id":"capability-check","type":"function","function":{"name":"openh3_session_capabilities","arguments":"{\"query\":\"ViewImage\"}"}}]})
                    } else if load_image {
                        json!({"tool_calls":[{"index":0,"id":"view-image","type":"function","function":{"name":"ViewImage","arguments":image_args}}]})
                    } else { json!({"content":"OK"}) };
                    let finish = if first || load_image { "tool_calls" } else { "stop" };
                    ([("content-type", "text/event-stream")], format!("data: {}\n\ndata: {}\n\ndata: [DONE]\n\n",
                        json!({"choices":[{"delta":delta,"finish_reason":null}]}),
                        json!({"choices":[{"delta":{},"finish_reason":finish}]})))
                }
            }
        }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let mut config = make_test_config();
        config.provider = "openai".into();
        config.model = "custom-model".into();
        config.base_url = Some(format!("http://{address}/v1"));
        config.compat_overrides.openai_api_mode = Some(aion_config::compat::OpenAiApiMode::ChatCompletions);
        config.compat_overrides.image_input = Some(capability);
        config.session_mode = Some("yolo".into());
        let manager = AionrsAgentManager::new(
            format!("capabilities-{}", generate_short_id()),
            "/project".into(),
            config,
            None,
        )
        .await
        .unwrap();
        timeout(
            Duration::from_secs(15),
            manager
                .engine
                .lock()
                .await
                .run("Check available image tools", "capabilities-test"),
        )
        .await
        .unwrap()
        .unwrap();
        server.abort();
        let requests = requests.lock().unwrap();
        assert_eq!(
            requests.len(),
            if capability == ImageInputCapability::Supported {
                3
            } else {
                2
            }
        );
        let exposed = requests[0]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .any(|tool| tool["function"]["name"] == "ViewImage");
        assert_eq!(exposed, capability == ImageInputCapability::Supported);
        let result = requests[1]["messages"]
            .as_array()
            .unwrap()
            .iter()
            .find(|message| message["role"] == "tool")
            .unwrap();
        let result: Value = serde_json::from_str(result["content"].as_str().unwrap()).unwrap();
        assert_eq!(
            result["tools"]
                .as_array()
                .unwrap()
                .iter()
                .any(|tool| tool["name"] == "ViewImage"),
            exposed,
            "capability discovery must describe the actual request, not the unfiltered registry"
        );
        if exposed {
            let messages = requests[2]["messages"].as_array().unwrap();
            assert!(
                messages
                    .iter()
                    .filter_map(|message| message["content"].as_array())
                    .flatten()
                    .any(|block| block["type"] == "image_url"
                        && block["image_url"]["url"] == format!("data:image/png;base64,{encoded}")),
                "ViewImage must deliver the actual image bytes to the provider, beyond listing the tool"
            );
        }
    }
}

// Exercise the real provider parser and engine across two user messages.
#[tokio::test]
async fn continuation_recovers_empty_gateway_stream_without_replaying_history() {
    assert_continuation_stream_recovery(false, false, "upstream stream failed after response started", 3).await;
    assert_continuation_stream_recovery(true, false, "upstream stream failed after response started", 3).await;
}

#[tokio::test]
async fn continuation_does_not_retry_partial_output_or_auth_errors() {
    for responses in [false, true] {
        assert_continuation_stream_recovery(responses, true, "upstream stream failed after response started", 2).await;
        assert_continuation_stream_recovery(responses, false, "invalid_api_key", 2).await;
    }
}

async fn assert_continuation_stream_recovery(
    responses: bool,
    partial: bool,
    failure: &'static str,
    expected_calls: usize,
) {
    use axum::{Json, Router, routing::post};
    use std::sync::atomic::AtomicUsize;
    let requests = Arc::new(std::sync::Mutex::new(Vec::<Value>::new()));
    let calls = Arc::new(AtomicUsize::new(0));
    let route = if responses {
        "/v1/responses"
    } else {
        "/v1/chat/completions"
    };
    let app = Router::new().route(route, post({
        let requests = requests.clone();
        let calls = calls.clone();
        move |Json(body): Json<Value>| {
            requests.lock().unwrap().push(body);
            let call = calls.fetch_add(1, Ordering::SeqCst);
            async move {
                let text = if responses {
                    "data: {\"type\":\"response.output_text.delta\",\"delta\":\"OK\"}\n\n"
                } else {
                    "data: {\"choices\":[{\"delta\":{\"content\":\"OK\"},\"finish_reason\":null}]}\n\n"
                };
                let body = if call == 1 {
                    let mut error = serde_json::json!({"error":{"message":failure}});
                    if responses { error["type"] = "error".into(); }
                    format!("{}data: {}\n\n", if partial { text } else { "" }, error)
                } else if responses {
                    format!("{text}data: {{\"type\":\"response.completed\",\"response\":{{\"status\":\"completed\",\"output\":[],\"usage\":{{\"input_tokens\":10,\"output_tokens\":1}}}}}}\n\n")
                } else {
                    format!("{text}data: {{\"choices\":[{{\"delta\":{{}},\"finish_reason\":\"stop\"}}]}}\n\ndata: [DONE]\n\n")
                };
                ([("content-type", "text/event-stream")], body)
            }
        }
    }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let mut config = make_test_config();
    config.provider = "openai".into();
    config.model = "test-model".into();
    config.base_url = Some(format!("http://{address}/v1"));
    config.compat_overrides.openai_api_mode = Some(if responses {
        aion_config::compat::OpenAiApiMode::Responses
    } else {
        aion_config::compat::OpenAiApiMode::ChatCompletions
    });
    let manager = AionrsAgentManager::new(
        format!("stream-{}", generate_short_id()),
        "/project".into(),
        config,
        None,
    )
    .await
    .unwrap();
    for (index, content) in ["First message", "Continue this conversation"].into_iter().enumerate() {
        let result = timeout(
            Duration::from_secs(15),
            manager.send_message(SendMessageData {
                raw_command_input: None,
                content: content.into(),
                msg_id: format!("message-{index}"),
                turn_id: None,
                files: vec![],
                inject_skills: vec![],
            }),
        )
        .await
        .unwrap();
        if index == 0 || expected_calls == 3 {
            result.unwrap();
        } else {
            let error = result.unwrap_err();
            assert_eq!(
                error.ownership(),
                Some(openh3_api_types::AgentErrorOwnership::UserLlmProvider)
            );
        }
    }
    server.abort();
    assert_eq!(calls.load(Ordering::SeqCst), expected_calls);
    let requests = requests.lock().unwrap();
    if expected_calls == 3 {
        assert_eq!(requests[1], requests[2], "retry only the failed provider request");
    }
    let history = &requests[1][if responses { "input" } else { "messages" }];
    assert!(history.to_string().contains("First message"));
    assert_eq!(history.to_string().matches("Continue this conversation").count(), 1);
}

#[tokio::test]
async fn native_reasoning_effort_reaches_responses_request() {
    use axum::{Json, Router, http::StatusCode, routing::post};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let (sender, mut receiver) = tokio::sync::mpsc::channel(1);
    let app = Router::new().route(
        "/v1/responses",
        post(move |Json(body): Json<Value>| {
            let sender = sender.clone();
            async move {
                let _ = sender.try_send(body);
                StatusCode::BAD_REQUEST
            }
        }),
    );
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let mut config = make_test_config();
    config.provider = "openai".into();
    config.model = "gpt-6.1-sol".into();
    config.base_url = Some(format!("http://{address}/v1"));
    config.thought_level = Some("xhigh".into());
    config.compat_overrides.openai_api_mode = Some(aion_config::compat::OpenAiApiMode::Responses);
    let manager = AionrsAgentManager::new("reasoning-seed".into(), "/project".into(), config, None)
        .await
        .unwrap();
    let turn = tokio::spawn(async move {
        manager
            .engine
            .lock()
            .await
            .run("Reply OK without tools", "reasoning-test")
            .await
    });
    let body = timeout(Duration::from_secs(10), receiver.recv())
        .await
        .unwrap()
        .unwrap();
    turn.abort();
    server.abort();
    assert_eq!(body["model"], "gpt-6.1-sol");
    assert_eq!(body["reasoning"]["effort"], "xhigh");
    assert_eq!(body["stream"], true);
    assert!(!body["tools"].as_array().unwrap().is_empty());
}

async fn assert_no_stop_signal(agent: &AionrsAgentManager) {
    let notified = agent.cancel_notify.notified();
    tokio::pin!(notified);

    assert!(
        timeout(Duration::from_millis(20), &mut notified).await.is_err(),
        "idle stop must not leave a stale cancellation signal for the next turn"
    );
}

fn make_test_config() -> AionrsResolvedConfig {
    // Session files outlive the test process. Recycled Windows PIDs must
    // not make a new test load a previous run's conversation.
    let test_session_id = uuid::Uuid::now_v7();
    AionrsResolvedConfig {
        thought_level: None,
        provider: "anthropic".into(),
        api_key: "sk-test-key".into(),
        model: "claude-sonnet-4-20250514".into(),
        base_url: None,
        system_prompt: None,
        max_tokens: None,
        max_turns: None,
        max_tool_call_malformed_turns: None,
        max_tool_call_failure_turns: None,
        compat_overrides: Default::default(),
        session_directory: env::temp_dir().join(format!("aionrs-test-sessions-{test_session_id}")),
        session_mode: None,
        skills: Vec::new(),
        extra_mcp_servers: HashMap::new(),
        bedrock_config: None,
        runtime_env: Vec::new(),
        prompt_dump_dir: None,
    }
}

#[tokio::test]
async fn native_document_reader_is_registered_for_text_only_models() {
    let work = tempfile::tempdir().unwrap();
    let mut config = make_test_config();
    config.session_directory = work.path().join("sessions");
    config.compat_overrides.image_input = Some(aion_types::message::ImageInputCapability::Unsupported);
    let manager = AionrsAgentManager::new(
        "documents".into(),
        work.path().to_string_lossy().into_owned(),
        config,
        None,
    )
    .await
    .unwrap();
    let mut engine = manager.engine.lock().await;
    let tool = engine
        .registry_mut()
        .get("ReadDocument")
        .expect("registered document tool");
    assert!(!tool.requires_image_input());
    assert_eq!(tool.category(), aion_protocol::events::ToolCategory::Info);
    assert_eq!(tool.input_schema()["required"], serde_json::json!(["file_path"]));
    let result = tool.execute(serde_json::json!({"file_path":"missing.docx"})).await;
    assert!(
        result.is_error && result.content.contains("DOCUMENT_NOT_FOUND"),
        "{}",
        result.content
    );
}

#[tokio::test]
async fn native_skill_tool_loads_materialized_session_skills_and_preserves_resume() {
    use aion_agent::session::SessionManager;
    use aion_types::message::{ContentBlock, Message, Role};
    let root = tempfile::tempdir().unwrap();
    let workspace = root.path().join("workspace");
    fs::create_dir_all(&workspace).unwrap();
    let skill_dir = root.path().join("imported/apiyi-image-generation");
    fs::create_dir_all(&skill_dir).unwrap();
    fs::write(
        skill_dir.join("SKILL.md"),
        "---\nname: apiyi-image-generation\ndescription: Generate a test image\n---\nNATIVE_SKILL_CONTENT\n",
    )
    .unwrap();
    openh3_extension::skill_view::rebuild_view(
        root.path(),
        "user",
        "old-conversation",
        &[openh3_extension::skill_service::ResolvedAgentSkill {
            name: "apiyi-image-generation".into(),
            source_path: skill_dir,
        }],
    )
    .await
    .unwrap();
    let view = openh3_extension::skill_view::view_dir(root.path(), "user", "old-conversation").unwrap();
    let mut config = make_test_config();
    config.session_directory = root.path().join("sessions");
    let sessions = SessionManager::new(config.session_directory.clone(), 100);
    let mut session = sessions
        .create(
            "anthropic",
            "test-model",
            workspace.to_str().unwrap(),
            Some("old-conversation"),
        )
        .unwrap();
    session.messages.push(Message::new(
        Role::User,
        vec![ContentBlock::Text {
            text: "Earlier user message".into(),
        }],
    ));
    sessions.save(&session).unwrap();
    let manager = AionrsAgentManager::new_with_skill_dirs(
        "old-conversation".into(),
        workspace.to_string_lossy().into_owned(),
        config,
        Some(session),
        vec![view],
    )
    .await
    .unwrap();
    let mut engine = manager.engine.lock().await;
    assert_eq!(engine.current_session_id().as_deref(), Some("old-conversation"));
    let result = engine
        .registry_mut()
        .get("Skill")
        .expect("native Skill tool registered")
        .execute(serde_json::json!({"skill": "apiyi-image-generation"}))
        .await;
    assert!(!result.is_error, "{}", result.content);
    assert!(result.content.contains("NATIVE_SKILL_CONTENT"));
    assert_eq!(sessions.load("old-conversation").unwrap().messages.len(), 1);
}

fn make_cli_args(project_dir: PathBuf, provider: &str, model: &str) -> CliArgs {
    CliArgs {
        provider: Some(provider.to_owned()),
        api_key: Some("sk-test-key".to_owned()),
        base_url: None,
        model: Some(model.to_owned()),
        max_tokens: None,
        thinking: None,
        thinking_budget: None,
        max_turns: None,
        max_tool_call_malformed_turns: None,
        max_tool_call_failure_turns: None,
        system_prompt: None,
        profile: None,
        auto_approve: false,
        project_dir: Some(project_dir),
    }
}

#[test]
fn native_metadata_and_document_reads_track_effective_read_allow_list_without_other_grants() {
    let project = tempfile::tempdir().unwrap();
    let cli_args = make_cli_args(project.path().to_owned(), "openai", "fixture");
    for allowed in [
        None,
        Some("[]"),
        Some(r#"["Glob"]"#),
        Some(r#"["Read"]"#),
        Some(r#"["Read","ReadDocument"]"#),
        Some(r#"["Read","ToolSearch"]"#),
        Some(r#"["ToolSearch"]"#),
    ] {
        if let Some(list) = allowed {
            fs::write(
                project.path().join(".aionrs.toml"),
                format!("[tools]\nallow_list = {list}\n"),
            )
            .unwrap();
        }
        let raw = Config::resolve(&cli_args).unwrap();
        let host = resolve_aionui_config(&cli_args).unwrap();
        let read = raw.tools.allow_list.iter().any(|name| name == "Read");
        for name in ["ReadDocument", "ToolSearch"] {
            let actual = host.tools.allow_list.iter().filter(|n| n.as_str() == name).count();
            let explicit = raw.tools.allow_list.iter().any(|n| n == name);
            assert_eq!(actual, usize::from(read || explicit), "{allowed:?} {name}");
        }
        let others = |names: Vec<String>| {
            names
                .into_iter()
                .filter(|name| !matches!(name.as_str(), "ReadDocument" | "ToolSearch"))
                .collect::<Vec<_>>()
        };
        assert_eq!(
            others(host.tools.allow_list),
            others(raw.tools.allow_list),
            "{allowed:?}"
        );
        assert_eq!(host.tools.auto_approve, raw.tools.auto_approve);
    }
}

#[test]
fn resolve_aionui_config_discards_standalone_max_token_settings() {
    let project = tempfile::tempdir().unwrap();
    fs::write(
        project.path().join(".aionrs.toml"),
        r#"
[default]
max_tokens = 1234

[providers.openai.compat]
default_max_tokens = 2345

[[providers.openai.compat.model_max_tokens]]
pattern = "gpt-test"
max_tokens = 3456
"#,
    )
    .unwrap();
    let cli_args = make_cli_args(project.path().to_path_buf(), "openai", "gpt-test");

    let standalone = Config::resolve(&cli_args).unwrap();
    assert_eq!(standalone.max_tokens, Some(1234));
    assert_eq!(standalone.compat.default_max_tokens_for_model("gpt-test"), Some(3456));

    let embedded = resolve_aionui_config(&cli_args).unwrap();
    assert_eq!(embedded.max_tokens, None);
    assert_eq!(embedded.compat.default_max_tokens_for_model("gpt-test"), None);
}

#[test]
fn resolve_aionui_config_keeps_builtin_provider_max_token_policy() {
    let project = tempfile::tempdir().unwrap();
    fs::write(
        project.path().join(".aionrs.toml"),
        r#"
[providers.anthropic.compat]
default_max_tokens = 42

[[providers.anthropic.compat.model_max_tokens]]
pattern = "claude-sonnet-4-6"
max_tokens = 42
"#,
    )
    .unwrap();
    let cli_args = make_cli_args(project.path().to_path_buf(), "anthropic", "claude-sonnet-4-6");

    let embedded = resolve_aionui_config(&cli_args).unwrap();
    assert_eq!(embedded.max_tokens, None);
    assert_eq!(
        embedded.compat.default_max_tokens_for_model("claude-sonnet-4-6"),
        Some(128_000)
    );
}

#[test]
fn aionrs_final_input_dump_value_contains_raw_split_input_and_context() {
    let mut mcp_env = HashMap::new();
    mcp_env.insert("TOKEN".to_owned(), "raw-token-value".to_owned());

    let mut mcp_servers = HashMap::new();
    mcp_servers.insert(
        "raw-mcp".to_owned(),
        McpServerConfig {
            transport: TransportType::Stdio,
            command: Some("/bin/raw-mcp".to_owned()),
            args: Some(vec!["--serve".to_owned()]),
            env: Some(mcp_env),
            url: None,
            headers: None,
            deferred: Some(false),
            startup_timeout_ms: None,
        },
    );

    let context = AionrsFinalInputDumpContext {
        dump_dir: PathBuf::from("/tmp/prompt-dumps"),
        provider: "openai".to_owned(),
        model: "gpt-test".to_owned(),
        base_url: Some("https://example.test/v1".to_owned()),
        system_prompt: Some("assistant rule raw".to_owned()),
        session_mode: Some("yolo".to_owned()),
        skills: vec!["aionui-config".to_owned()],
        mcp_servers,
        runtime_env: vec![("AIONUI_RAW".to_owned(), "raw-env-value".to_owned())],
    };
    let data = SendMessageData {
        raw_command_input: None,
        content: "team wake raw content".to_owned(),
        msg_id: "msg-aionrs-final".to_owned(),
        turn_id: Some("turn-aionrs-final".to_owned()),
        files: Vec::new(),
        inject_skills: Vec::new(),
    };

    let value = build_aionrs_final_input_dump_value("conv-aionrs", "/workspace", &context, &data);

    assert_eq!(value["kind"], "aionrs-final-input");
    assert_eq!(value["backend"], "aionrs");
    assert_eq!(value["conversation_id"], "conv-aionrs");
    assert_eq!(value["msg_id"], "msg-aionrs-final");
    assert_eq!(value["turn_id"], "turn-aionrs-final");
    assert_eq!(value["input"]["system_prompt"], "assistant rule raw");
    assert_eq!(value["input"]["user_content"], "team wake raw content");
    assert_eq!(value["resolved_context"]["provider"], "openai");
    assert_eq!(value["resolved_context"]["model"], "gpt-test");
    assert_eq!(value["resolved_context"]["workspace"]["path"], "/workspace");
    assert_eq!(value["resolved_context"]["skills"][0], "aionui-config");
    assert_eq!(
        value["resolved_context"]["mcp_servers"]["raw-mcp"]["env"]["TOKEN"],
        "raw-token-value"
    );
    assert_eq!(value["resolved_context"]["runtime_env"][0][1], "raw-env-value");
}

#[tokio::test]
async fn aionrs_agent_returns_correct_type() {
    let agent = AionrsAgentManager::new("conv-1".into(), "/project".into(), make_test_config(), None)
        .await
        .unwrap();
    assert_eq!(agent.agent_type(), AgentType::Aionrs);
    assert_eq!(agent.workspace(), "/project");
    assert_eq!(agent.conversation_id(), "conv-1");
}

#[tokio::test]
async fn aionrs_agent_rejects_session_initialization_failure() {
    let root = tempfile::tempdir().unwrap();
    let session_path = root.path().join("session-path-file");
    fs::write(&session_path, "not a directory").unwrap();
    let mut config = make_test_config();
    config.session_directory = session_path;

    let error = match AionrsAgentManager::new("conv-init-failure".into(), "/project".into(), config, None).await {
        Ok(_) => panic!("session initialization failure must prevent a non-persistent agent"),
        Err(error) => error,
    };

    assert!(
        error.to_string().contains("session initialization failed"),
        "unexpected error: {error}"
    );
}

#[tokio::test]
async fn aionrs_agent_initial_status_is_pending() {
    let agent = AionrsAgentManager::new("conv-1".into(), "/project".into(), make_test_config(), None)
        .await
        .unwrap();
    assert_eq!(agent.status(), Some(ConversationStatus::Pending));
}

#[tokio::test]
async fn aionrs_agent_subscribe_returns_receiver() {
    let agent = AionrsAgentManager::new("conv-1".into(), "/project".into(), make_test_config(), None)
        .await
        .unwrap();
    let _rx = agent.subscribe();
}

#[tokio::test]
async fn aionrs_agent_kill_succeeds() {
    let agent = AionrsAgentManager::new("conv-1".into(), "/project".into(), make_test_config(), None)
        .await
        .unwrap();
    assert!(agent.kill(None).is_ok());
    // Idle kill only clears transient state; task-manager removal owns lifecycle cleanup.
    assert_eq!(agent.status(), Some(ConversationStatus::Pending));
}

#[tokio::test]
async fn aionrs_agent_kill_with_reason_succeeds() {
    let agent = AionrsAgentManager::new("conv-1".into(), "/project".into(), make_test_config(), None)
        .await
        .unwrap();
    assert!(agent.kill(Some(AgentKillReason::IdleTimeout)).is_ok());
}

#[tokio::test]
async fn aionrs_agent_kill_running_turn_sends_stop_signal() {
    let agent = AionrsAgentManager::new("conv-1".into(), "/project".into(), make_test_config(), None)
        .await
        .unwrap();
    agent.runtime.reset_for_new_turn(ConversationStatus::Running);

    let notified = agent.cancel_notify.notified();
    tokio::pin!(notified);
    assert!(timeout(Duration::from_millis(20), &mut notified).await.is_err());

    agent
        .kill(Some(AgentKillReason::ConversationDeleted))
        .expect("kill should request stop");

    timeout(Duration::from_millis(50), &mut notified)
        .await
        .expect("running kill should wake in-flight turn");
}

#[tokio::test]
async fn aionrs_agent_kill_and_wait_waits_for_running_turn_terminal() {
    let agent = AionrsAgentManager::new("conv-1".into(), "/project".into(), make_test_config(), None)
        .await
        .unwrap();
    agent.runtime.reset_for_new_turn(ConversationStatus::Running);

    let wait = agent.kill_and_wait(Some(AgentKillReason::ConversationDeleted));
    tokio::pin!(wait);
    assert!(
        timeout(Duration::from_millis(20), &mut wait).await.is_err(),
        "kill_and_wait must not return before a running turn reaches a terminal event"
    );

    agent.runtime.emit_finish(None);
    agent.turn_finished_notify.notify_waiters();

    timeout(Duration::from_millis(50), &mut wait)
        .await
        .expect("kill_and_wait should return after terminal notification");
}

#[tokio::test]
async fn aionrs_agent_kill_idle_turn_does_not_leave_stale_stop_signal() {
    let agent = AionrsAgentManager::new("conv-1".into(), "/project".into(), make_test_config(), None)
        .await
        .unwrap();

    agent
        .kill(Some(AgentKillReason::ConversationDeleted))
        .expect("idle kill should be harmless");

    assert_no_stop_signal(&agent).await;
}

#[tokio::test]
async fn aionrs_agent_confirmations_initially_empty() {
    let agent = AionrsAgentManager::new("conv-1".into(), "/project".into(), make_test_config(), None)
        .await
        .unwrap();
    assert!(agent.get_confirmations().is_empty());
}

#[tokio::test]
async fn aionrs_agent_get_slash_commands_does_not_wait_for_engine_lock() {
    let agent = AionrsAgentManager::new("conv-1".into(), "/project".into(), make_test_config(), None)
        .await
        .unwrap();

    let _engine_guard = agent.engine.lock().await;
    let commands = timeout(Duration::from_millis(50), agent.get_slash_commands())
        .await
        .expect("slash command metadata should not wait for an active engine run")
        .unwrap();

    assert!(!commands.is_empty());
}

#[tokio::test]
async fn aionrs_agent_check_approval_returns_false_by_default() {
    let agent = AionrsAgentManager::new("conv-1".into(), "/project".into(), make_test_config(), None)
        .await
        .unwrap();
    assert!(!agent.check_approval("any_action", None));
}

#[tokio::test]
async fn stop_only_signals_in_flight_run() {
    let agent = AionrsAgentManager::new("conv-stop".into(), "/project".into(), make_test_config(), None)
        .await
        .unwrap();
    let mut rx = agent.subscribe();

    agent.cancel().await.unwrap();

    assert_eq!(agent.status(), Some(ConversationStatus::Pending));
    assert!(matches!(rx.try_recv(), Err(TryRecvError::Empty)));
    assert_no_stop_signal(&agent).await;
}

#[tokio::test]
async fn runtime_can_emit_error_and_finish() {
    let agent = AionrsAgentManager::new("conv-err".into(), "/project".into(), make_test_config(), None)
        .await
        .unwrap();
    let mut rx = agent.subscribe();

    agent.runtime.emit_error("test error");
    // emit_error sets status to Finished, so emit_finish is a no-op here.
    // We emit directly for the Finish broadcast path test:
    agent.runtime.emit(AgentStreamEvent::Finish(FinishEventData {
        session_id: None,
        ..Default::default()
    }));

    match rx.try_recv().unwrap() {
        AgentStreamEvent::Error(data) => assert_eq!(data.message, "test error"),
        other => panic!("Expected Error, got {:?}", other),
    }
    match rx.try_recv().unwrap() {
        AgentStreamEvent::Finish(_) => {}
        other => panic!("Expected Finish, got {:?}", other),
    }
}

mod approval_integration {
    use super::*;

    fn message(id: &str) -> SendMessageData {
        SendMessageData {
            raw_command_input: None,
            content: id.into(),
            msg_id: id.into(),
            turn_id: Some(id.into()),
            files: vec![],
            inject_skills: vec![],
        }
    }

    #[tokio::test]
    async fn stop_while_waiting_for_engine_does_not_dispatch_or_cancel_next_turn() {
        let root = tempfile::tempdir().unwrap();
        let mut config = make_test_config();
        config.session_directory = root.path().join("sessions");
        let agent = AionrsAgentManager::new("lock".into(), root.path().display().to_string(), config, None)
            .await
            .unwrap();
        let mut events = agent.subscribe();
        let lock = agent.engine.lock().await;
        let work = agent.send_message(message("/help"));
        tokio::pin!(work);
        tokio::select! {
            result = &mut work => panic!("unexpected early dispatch: {result:?}"),
            event = events.recv() => assert!(matches!(event.unwrap(), AgentStreamEvent::BackendTurnBound(_))),
        }
        assert_eq!(agent.status(), Some(ConversationStatus::Running));
        agent.cancel().await.unwrap();
        timeout(Duration::from_secs(1), &mut work)
            .await
            .expect("cancel lost while engine was locked")
            .unwrap();
        assert!(matches!(
            events.try_recv().unwrap(),
            AgentStreamEvent::Finish(FinishEventData {
                local_completion: false,
                ..
            })
        ));
        assert!(matches!(events.try_recv(), Err(TryRecvError::Empty)));
        drop(lock);
        agent.send_message(message("/help")).await.unwrap();
        assert!(std::iter::from_fn(|| events.try_recv().ok()).any(|event| matches!(
            event,
            AgentStreamEvent::Finish(FinishEventData {
                local_completion: true,
                ..
            })
        )));
    }

    #[tokio::test]
    async fn stop_during_native_approval_finishes_without_error_or_another_write() {
        use aion_agent::session::SessionManager;
        use aion_types::message::ContentBlock;
        use axum::{Json, Router, routing::post};
        use serde_json::json;
        let temp = tempfile::tempdir().unwrap();
        let files = ["first", "waiting"].map(|name| temp.path().join(name));
        let writes: Vec<_> = files
            .iter()
            .enumerate()
            .map(|(index, path)| {
                json!({
                    "index": index, "id": format!("write-{index}"), "type": "function",
                    "function": {"name":"Write", "arguments":json!({"file_path":path, "content":"done"}).to_string()}
                })
            })
            .collect();
        let calls = Arc::new(AtomicU64::new(0));
        let requests = calls.clone();
        let app = Router::new().route(
            "/v1/chat/completions",
            post(move |Json(_): Json<Value>| {
                requests.fetch_add(1, Ordering::SeqCst);
                let delta = json!({"choices":[{"delta":{"tool_calls":writes},"finish_reason":null}]});
                let end = json!({"choices":[{"delta":{},"finish_reason":"tool_calls"}]});
                async move {
                    (
                        [("content-type", "text/event-stream")],
                        format!("data: {delta}\n\ndata: {end}\n\ndata: [DONE]\n\n"),
                    )
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let mut config = make_test_config();
        config.provider = "openai".into();
        config.model = "fixture".into();
        config.base_url = Some(format!("http://{addr}/v1"));
        config.compat_overrides.openai_api_mode = Some(aion_config::compat::OpenAiApiMode::ChatCompletions);
        config.session_directory = temp.path().join("sessions");
        let sessions = SessionManager::new(config.session_directory.clone(), 10);
        let agent = AionrsAgentManager::new("stop".into(), temp.path().display().to_string(), config, None)
            .await
            .unwrap();
        let mut events = agent.subscribe();
        let work = agent.send_message(message("write-pair"));
        tokio::pin!(work);
        timeout(Duration::from_secs(10), async {
            loop {
                tokio::select! {
                    result = &mut work => panic!("approval did not wait for stop: {result:?}"),
                    event = events.recv() => if let AgentStreamEvent::AcpPermission(request) = event.unwrap() {
                        let card = request.as_confirmation().unwrap();
                        if card.call_id == "write-1" {
                            agent.cancel().await.unwrap();
                            // Do not poll work between Stop and a late click.
                            assert!(agent.get_confirmations().is_empty());
                            let late = agent.confirm_and_wait("write-pair", &card.call_id,
                                json!({"value":"proceed_once", "confirmation_id":card.id})).await;
                            assert!(matches!(late, Err(AgentError::Conflict(_))));
                            break;
                        }
                        assert_eq!(card.call_id, "write-0");
                        agent.confirm_and_wait("write-pair", &card.call_id,
                            json!({"value":"proceed_once", "confirmation_id":card.id})).await.unwrap();
                    }
                }
            }
            work.await.expect("a stop must not be reported as a provider failure");
        })
        .await
        .unwrap();
        server.abort();
        let mut finishes = 0;
        while let Ok(event) = events.try_recv() {
            match event {
                AgentStreamEvent::Error(_) => panic!("unexpected error on stop"),
                AgentStreamEvent::Finish(_) => finishes += 1,
                _ => {}
            }
        }
        assert_eq!(finishes, 1);
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert!(agent.get_confirmations().is_empty());
        assert_eq!(fs::read_to_string(&files[0]).unwrap(), "done");
        assert!(!files[1].exists());
        let saved = sessions.load("stop").unwrap();
        assert!(matches!(saved.messages.last().unwrap().content.as_slice(), [
            ContentBlock::ToolResult { tool_use_id: first, is_error:false, .. },
            ContentBlock::ToolResult { tool_use_id: second, is_error:true, content },
        ] if first == "write-0" && second == "write-1" && content.contains("canceled by user") && content.contains("not started")));
    }

    async fn write_turn(manager: &AionrsAgentManager, msg: &str, answers: &[&str]) {
        let mut rx = manager.subscribe();
        let work = manager.send_message(SendMessageData {
            raw_command_input: None,
            content: format!("write {msg}"),
            msg_id: msg.into(),
            turn_id: Some(msg.into()),
            files: vec![],
            inject_skills: vec![],
        });
        tokio::pin!(work);
        let mut received = Vec::new();
        timeout(Duration::from_secs(15),async {
        loop {
            tokio::select! {
                result=&mut work => {result.unwrap();break;}
                item=rx.recv() => if let AgentStreamEvent::AcpPermission(request)=item.unwrap() {
                    let card=request.as_confirmation().unwrap();
                    let choice=answers.get(received.len()).expect("remembered native Write prompted again after rebuild");
                    assert!(!received.contains(&card.id),"duplicate prompt for the same call occurrence");
                    if !received.is_empty() {
                        assert!(manager.confirm_and_wait(msg,&card.call_id,serde_json::json!({"value":"proceed_once"})).await.is_err());
                        assert!(manager.confirm_and_wait(msg,&card.call_id,serde_json::json!({"value":"proceed_once","confirmation_id":received[0]})).await.is_err());
                    }
                    received.push(card.id.clone());
                    manager.confirm_and_wait(msg,&card.call_id,serde_json::json!({"value":choice,"confirmation_id":card.id})).await.unwrap();
                }
            }
        }
    }).await.expect("native approval turn did not finish");
        assert_eq!(received.len(), answers.len());
    }

    #[tokio::test]
    async fn native_tool_permissions_survive_rebuild_and_revoke() {
        use aion_agent::session::SessionManager;
        use axum::{Json, Router, routing::post};
        use serde_json::json;
        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().to_string_lossy().into_owned();
        let workspace_for_server = workspace.clone();
        let repeated_rounds = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let shell_results = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let observed = shell_results.clone();
        let app=Router::new().route("/v1/chat/completions",post(move |Json(body):Json<Value>| {
        let messages=body["messages"].as_array().unwrap();
        let last=messages.last().unwrap();
        let user_index=messages.iter().rposition(|m|m["role"]=="user").unwrap();
        let user=&messages[user_index];
        let text=user["content"].as_str().or_else(||user["content"][0]["text"].as_str()).unwrap();
        let msg=text.strip_prefix("write ").unwrap();
        if msg=="shell-automatic" && last["role"]=="tool" {
            observed.lock().unwrap().extend(messages[user_index+1..].iter()
                .filter(|m|m["role"]=="tool")
                .map(|m|m["content"].as_str().unwrap().to_owned()));
        }
        // Two real calls deliberately carry identical provider IDs and arguments.
        // Drive the provider by round, independently of deduplicated wire history.
        let send_tool=if msg=="reused" { repeated_rounds.fetch_add(1,Ordering::SeqCst)<2 } else { last["role"]=="user" };
        let (delta,finish)=if send_tool && msg.starts_with("shell-") {
            let args = if cfg!(windows) {
                json!({"cmd": r#"& "$pwd\check.ps1""#, "shell":"powershell"})
            } else {
                json!({"cmd":"sh ./check.sh","shell":"sh"})
            };
            let calls = (0..2).map(|index| json!({
                "index":index, "id":format!("exec-{msg}-{index}"), "type":"function",
                "function":{"name":"ExecCommand","arguments":args.to_string()}
            })).collect::<Vec<_>>();
            (json!({"tool_calls":calls}),"tool_calls")
        } else if send_tool {
            let file=PathBuf::from(&workspace_for_server).join(format!("{msg}.txt"));
            (json!({"tool_calls":[{"index":0,"id":format!("write-{msg}"),"type":"function","function":{"name":"Write","arguments":json!({"file_path":file,"content":msg}).to_string()}}]}),"tool_calls")
        } else { (json!({"content":"done"}),"stop") };
        async move {([("content-type","text/event-stream")],format!("data: {}\n\ndata: {}\n\ndata: [DONE]\n\n",
            json!({"choices":[{"delta":delta,"finish_reason":null}]}),json!({"choices":[{"delta":{},"finish_reason":finish}]})))}
    }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let mut config = make_test_config();
        config.provider = "openai".into();
        config.model = "fixture".into();
        config.base_url = Some(format!("http://{addr}/v1"));
        config.compat_overrides.openai_api_mode = Some(aion_config::compat::OpenAiApiMode::ChatCompletions);
        config.session_directory = temp.path().join("sessions");
        let path = temp.path().join("approvals.sqlite");
        let db = openh3_db::init_database(&path).await.unwrap();
        for conv in ["original", "another"] {
            sqlx::query("INSERT INTO conversations(id,user_id,name,type,created_at,updated_at) VALUES(?,'system_default_user','test','aionrs',0,0)")
            .bind(conv).execute(db.pool()).await.unwrap();
        }
        let service = |pool: sqlx::SqlitePool| {
            Arc::new(crate::approval::UserApprovalService::new(Arc::new(
                openh3_db::SqliteUserApprovalRepository::new(pool),
            )))
        };
        let live = service(db.pool().clone());
        let make = |service: Arc<crate::approval::UserApprovalService>,
                    conv: &'static str,
                    resume: Option<aion_agent::session::Session>| {
            let config = config.clone();
            let workspace = workspace.clone();
            async move {
                let ctx = service.for_user("system_default_user", conv, "aionrs").await.unwrap();
                AionrsAgentManager::new_with_approvals(
                    conv.into(),
                    workspace,
                    config,
                    resume,
                    vec![],
                    None,
                    Some(ctx),
                    HashMap::new(),
                )
                .await
                .unwrap()
            }
        };
        let original = make(live.clone(), "original", None).await;
        write_turn(&original, "first", &["proceed_always"]).await;
        assert_eq!(fs::read_to_string(temp.path().join("first.txt")).unwrap(), "first");
        write_turn(&original, "warm", &[]).await;
        drop(original);
        drop(live);
        db.close().await;
        let db = openh3_db::init_database(&path).await.unwrap();
        let reopened = service(db.pool().clone());
        let saved = SessionManager::new(config.session_directory.clone(), 100)
            .load("original")
            .unwrap();
        let original = make(reopened.clone(), "original", Some(saved)).await;
        write_turn(&original, "resumed", &[]).await;
        assert_eq!(fs::read_to_string(temp.path().join("resumed.txt")).unwrap(), "resumed");
        let another = make(reopened.clone(), "another", None).await;
        write_turn(&another, "new", &[]).await;
        let row = reopened.list("system_default_user").await.unwrap().pop().unwrap();
        assert!(reopened.revoke("system_default_user", &row.id).await.unwrap());
        write_turn(&another, "once", &["proceed_once"]).await;
        write_turn(&original, "denied", &["cancel"]).await;
        assert!(temp.path().join("once.txt").exists());
        assert!(!temp.path().join("denied.txt").exists());
        write_turn(&another, "reused", &["proceed_once", "cancel"]).await;
        // Exercise a real engine started in automatic mode, then change its live policy.
        let mut automatic = config.clone();
        automatic.session_mode = Some("yolo".into());
        let manager = AionrsAgentManager::new("mode-switch".into(), workspace, automatic, None)
            .await
            .unwrap();
        write_turn(&manager, "automatic", &[]).await;
        assert!(temp.path().join("automatic.txt").exists());
        manager.set_config_option("mode", "default").await.unwrap();
        write_turn(&manager, "manual", &["cancel"]).await;
        assert!(!temp.path().join("manual.txt").exists());
        manager.set_config_option("mode", "auto_edit").await.unwrap();
        write_turn(&manager, "auto-edit", &[]).await;
        assert!(temp.path().join("auto-edit.txt").exists());
        manager.set_config_option("mode", "yolo").await.unwrap();
        write_turn(&manager, "automatic-again", &[]).await;
        assert!(temp.path().join("automatic-again.txt").exists());
        // Match the repeated dynamic invocation reported on Windows. Use only
        // this test's own script and count both the prompts and actual side effects.
        let marker = temp.path().join("runs.txt");
        if cfg!(windows) {
            fs::write(temp.path().join("check.ps1"), "Add-Content -Path runs.txt -Value run").unwrap();
        } else {
            fs::write(temp.path().join("check.sh"), "echo run >> runs.txt\n").unwrap();
        }
        write_turn(&manager, "shell-automatic", &[]).await;
        let shell_executed = marker.is_file();
        {
            let results = shell_results.lock().unwrap();
            assert_eq!(results.len(), 2);
            if shell_executed {
                assert_eq!(fs::read_to_string(&marker).unwrap().lines().count(), 2);
                assert!(results.iter().all(|result| result.contains("Exit code: 0")));
            } else {
                // Restricted Windows installations decline scripts even after
                // agent approval. Verify both outcomes instead of changing policy.
                assert!(cfg!(windows));
                assert!(
                    results.iter().all(|result| result.contains("PSSecurityException")
                        && result.contains("PowerShell denied this script")),
                    "{results:?}"
                );
            }
        }
        for mode in ["auto_edit", "default"] {
            manager.set_config_option("mode", mode).await.unwrap();
            write_turn(&manager, &format!("shell-{mode}"), &["cancel", "cancel"]).await;
        }
        if shell_executed {
            assert_eq!(fs::read_to_string(marker).unwrap().lines().count(), 2);
        } else {
            assert!(!marker.exists());
        }
        server.abort();
    }
}
