use std::sync::atomic::{AtomicUsize, Ordering};

use super::*;

const HTTP2_STREAM_FAILURE: &str = "Upstream HTTP/2 stream failed";

fn responses_sse(events: &[serde_json::Value]) -> String {
    events.iter().map(|event| format!("data: {event}\n\n")).collect()
}

fn successful_response() -> String {
    responses_sse(&[
        serde_json::json!({"type":"response.output_text.delta","delta":"recovered"}),
        serde_json::json!({"type":"response.completed","response":{"output":[],"usage":{"input_tokens":7,"output_tokens":2}}}),
    ])
}

async fn responses_fixture(
    responses: Vec<String>,
) -> (
    RecoveringProvider,
    Arc<std::sync::Mutex<Vec<serde_json::Value>>>,
    tokio::task::JoinHandle<()>,
) {
    use aion_config::compat::{OpenAiApiMode, ProviderCompat};
    use aion_providers::openai::OpenAIProvider;
    use axum::{Json, Router, routing::post};
    let requests = Arc::new(std::sync::Mutex::new(Vec::new()));
    let received = requests.clone();
    let responses = Arc::new(responses);
    let app = Router::new().route(
        "/responses",
        post(move |Json(body): Json<serde_json::Value>| {
            let index = {
                let mut requests = received.lock().unwrap();
                let index = requests.len();
                requests.push(body);
                index
            };
            let response = responses[index.min(responses.len() - 1)].clone();
            async move { ([("content-type", "text/event-stream")], response) }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let mut compat = ProviderCompat::openai_defaults();
    compat.transport.openai_api_mode = Some(OpenAiApiMode::Responses);
    let provider = RecoveringProvider(Arc::new(OpenAIProvider::new("loopback", &endpoint, compat)));
    (provider, requests, server)
}

async fn provider_events(provider: &RecoveringProvider, request: &LlmRequest) -> Vec<LlmEvent> {
    tokio::time::timeout(Duration::from_secs(10), async {
        let mut receiver = provider.stream(request).await.unwrap();
        let mut events = Vec::new();
        while let Some(event) = receiver.recv().await {
            events.push(event);
        }
        events
    })
    .await
    .unwrap()
}

#[tokio::test]
async fn exact_http2_failure_recovers_through_the_real_responses_sse_boundary() {
    for failure in [
        serde_json::json!({"type":"error","error":{"message":HTTP2_STREAM_FAILURE}}),
        serde_json::json!({"type":"response.failed","response":{"error":{"message":HTTP2_STREAM_FAILURE}}}),
    ] {
        let (provider, requests, server) =
            responses_fixture(vec![responses_sse(&[failure]), successful_response()]).await;
        let events = provider_events(&provider, &request()).await;
        assert!(
            matches!(events.as_slice(), [LlmEvent::TextDelta(text), LlmEvent::Done { usage, .. }] if text == "recovered" && usage.input_tokens == 7 && usage.output_tokens == 2)
        );
        let requests = requests.lock().unwrap();
        assert_eq!(requests.len(), 2);
        assert_eq!(requests[0], requests[1]);
        server.abort();
    }
}

#[tokio::test]
async fn exact_http2_failure_exhausts_the_existing_empty_stream_budget() {
    let (provider, requests, server) = responses_fixture(vec![responses_sse(&[
        serde_json::json!({"type":"error","error":{"message":HTTP2_STREAM_FAILURE}}),
    ])])
    .await;
    let events = provider_events(&provider, &request()).await;
    assert!(matches!(events.as_slice(), [LlmEvent::Error(detail)] if detail == HTTP2_STREAM_FAILURE));
    assert_eq!(requests.lock().unwrap().len(), 3);
    server.abort();
}

#[tokio::test]
async fn done_or_thinking_signature_before_an_http2_error_prevents_wrapper_replay() {
    struct EventThenFailure {
        calls: AtomicUsize,
        done: bool,
    }
    #[async_trait::async_trait]
    impl LlmProvider for EventThenFailure {
        async fn stream(&self, _: &LlmRequest) -> Result<mpsc::Receiver<LlmEvent>, ProviderError> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            let (tx, rx) = mpsc::channel(2);
            let first = if self.done {
                LlmEvent::Done {
                    stop_reason: aion_types::message::StopReason::EndTurn,
                    usage: Default::default(),
                }
            } else {
                LlmEvent::ThinkingSignature("opaque".into())
            };
            tx.send(first).await.unwrap();
            tx.send(LlmEvent::Error(HTTP2_STREAM_FAILURE.into())).await.unwrap();
            Ok(rx)
        }
    }
    for done in [false, true] {
        let inner = Arc::new(EventThenFailure {
            calls: AtomicUsize::new(0),
            done,
        });
        let events = provider_events(&RecoveringProvider(inner.clone()), &request()).await;
        assert_eq!(events.len(), 2);
        assert!(matches!(events.last(), Some(LlmEvent::Error(detail)) if detail == HTTP2_STREAM_FAILURE));
        assert_eq!(inner.calls.load(Ordering::SeqCst), 1);
    }
}

#[tokio::test]
async fn exact_http2_failure_never_replays_a_responses_event_already_delivered() {
    for (index, prefix) in [
        serde_json::json!({"type":"response.output_text.delta","delta":"partial"}),
        serde_json::json!({"type":"response.reasoning_summary_text.delta","delta":"thinking"}),
        serde_json::json!({"type":"response.output_item.done","item":{"type":"reasoning","id":"reasoning-1","encrypted_content":"opaque","summary":[]}}),
        serde_json::json!({"type":"response.output_item.done","item":{"type":"function_call","id":"tool-1","call_id":"call-1","name":"generate_video","arguments":"{}"}}),
        serde_json::json!({"type":"response.completed","response":{"output":[],"usage":{"input_tokens":7,"output_tokens":2}}}),
    ].into_iter().enumerate() {
        let body = responses_sse(&[
            prefix,
            serde_json::json!({"type":"error","error":{"message":HTTP2_STREAM_FAILURE}}),
        ]);
        let (provider, requests, server) = responses_fixture(vec![body, successful_response()]).await;
        let events = provider_events(&provider, &request()).await;
        assert!(match (index, events.first()) {
            (0, Some(LlmEvent::TextDelta(text))) => text == "partial",
            (1, Some(LlmEvent::ThinkingDelta(text))) => text == "thinking",
            (2, Some(LlmEvent::ProviderItem { .. })) => true,
            (3, Some(LlmEvent::ToolUse { name, .. })) => name == "generate_video",
            (4, Some(LlmEvent::Done { .. })) => true,
            _ => false,
        }, "expected prefix event not delivered: {events:?}");
        if index < 4 {
            assert!(matches!(events.last(), Some(LlmEvent::Error(detail)) if detail == HTTP2_STREAM_FAILURE));
        }
        assert_eq!(requests.lock().unwrap().len(), 1);
        assert!(
            !events
                .iter()
                .any(|event| matches!(event, LlmEvent::TextDelta(text) if text == "recovered"))
        );
        server.abort();
    }
}

#[tokio::test]
async fn unrelated_or_authentication_sse_errors_are_not_retried() {
    for message in [
        "Authentication failed",
        "401: Upstream HTTP/2 stream failed",
        "Upstream HTTP/2 stream failed: invalid request",
        "Unknown upstream failure",
    ] {
        let (provider, requests, server) = responses_fixture(vec![
            responses_sse(&[serde_json::json!({"type":"error","error":{"message":message}})]),
            successful_response(),
        ])
        .await;
        let events = provider_events(&provider, &request()).await;
        assert!(matches!(events.as_slice(), [LlmEvent::Error(detail)] if detail == message));
        assert_eq!(requests.lock().unwrap().len(), 1);
        server.abort();
    }
}

#[tokio::test]
async fn exact_http2_failure_on_the_next_model_round_does_not_execute_finished_tools_again() {
    use aion_agent::{engine::AgentEngine, output::null_sink::NullSink};
    use aion_config::{
        compat::ProviderCompat,
        config::{Config, ProviderType},
    };
    use aion_protocol::events::ToolCategory;
    use aion_tools::{Tool, registry::ToolRegistry};
    use aion_types::tool::ToolResult;
    use serde_json::{Value, json};

    struct CountTool(Arc<AtomicUsize>);
    #[async_trait::async_trait]
    impl Tool for CountTool {
        fn name(&self) -> &str {
            "CountFinishedTool"
        }
        fn description(&self) -> &str {
            "Count a completed local tool execution"
        }
        fn input_schema(&self) -> Value {
            json!({"type":"object"})
        }
        fn is_concurrency_safe(&self, _: &Value) -> bool {
            true
        }
        async fn execute(&self, _: Value) -> ToolResult {
            self.0.fetch_add(1, Ordering::SeqCst);
            ToolResult {
                content: "finished-once".into(),
                is_error: false,
            }
        }
        fn category(&self) -> ToolCategory {
            ToolCategory::Info
        }
    }
    let tool_round = responses_sse(&[
        json!({"type":"response.output_item.done","item":{"type":"function_call","id":"item-finished","call_id":"call-finished","name":"CountFinishedTool","arguments":"{}"}}),
        json!({"type":"response.completed","response":{"output":[],"usage":{"input_tokens":7,"output_tokens":2}}}),
    ]);
    let failure = responses_sse(&[json!({"type":"error","error":{"message":HTTP2_STREAM_FAILURE}})]);
    let (provider, requests, server) = responses_fixture(vec![tool_round, failure, successful_response()]).await;
    let executions = Arc::new(AtomicUsize::new(0));
    let mut tools = ToolRegistry::new();
    tools.register(Box::new(CountTool(executions.clone())));
    let workspace = tempfile::tempdir().unwrap();
    let mut config = Config {
        provider_label: "fixture".into(),
        provider: ProviderType::OpenAI,
        api_key: "loopback".into(),
        base_url: "http://127.0.0.1".into(),
        model: "test".into(),
        max_tokens: Some(64),
        max_turns: Some(3),
        max_tool_call_malformed_turns: None,
        max_tool_call_failure_turns: None,
        system_prompt: None,
        thinking: None,
        prompt_caching: false,
        compat: ProviderCompat::openai_defaults(),
        tools: Default::default(),
        session: Default::default(),
        compact: Default::default(),
        plan: Default::default(),
        shell: Default::default(),
        file_cache: Default::default(),
        hooks: Default::default(),
        bedrock: None,
        vertex: None,
        mcp: Default::default(),
        logging: Default::default(),
    };
    config.tools.auto_approve = true;
    config.session.enabled = false;
    let mut engine = AgentEngine::new_with_provider(
        Arc::new(provider),
        config,
        tools,
        Arc::new(NullSink),
        workspace.path().into(),
    );
    let result = tokio::time::timeout(
        Duration::from_secs(10),
        engine.run("Complete a counted tool then reply", "fixture-message"),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(result.text, "recovered");
    assert_eq!(executions.load(Ordering::SeqCst), 1);
    let requests = requests.lock().unwrap();
    assert_eq!(requests.len(), 3);
    assert_ne!(requests[0], requests[1]);
    assert_eq!(requests[1], requests[2]);
    assert_eq!(
        requests[1]["input"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|item| item["type"] == "function_call_output" && item["output"] == "finished-once")
            .count(),
        1
    );
    server.abort();
}

struct FailingStream {
    calls: AtomicUsize,
    tool_event: bool,
}

#[async_trait::async_trait]
impl LlmProvider for FailingStream {
    async fn stream(&self, _: &LlmRequest) -> Result<mpsc::Receiver<LlmEvent>, ProviderError> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = mpsc::channel(2);
        if self.tool_event {
            tx.send(LlmEvent::ToolUse {
                id: "generation".into(),
                name: "generate_video".into(),
                input: serde_json::json!({}),
                extra: None,
            })
            .await
            .unwrap();
        }
        tx.send(LlmEvent::Error(
            "SSE parse error: upstream stream failed after response started".into(),
        ))
        .await
        .unwrap();
        Ok(rx)
    }
}

fn request() -> LlmRequest {
    LlmRequest {
        model: "test".into(),
        system: String::new(),
        messages: vec![],
        tools: vec![],
        max_tokens: None,
        thinking: None,
        reasoning_effort: None,
    }
}

#[tokio::test]
async fn compaction_omits_unsupported_thinking_at_the_actual_openai_http_boundary() {
    use aion_agent::compact::{auto::autocompact, state::CompactState};
    use aion_config::compat::ProviderCompat;
    use axum::{Json, Router, routing::post};
    let captured = Arc::new(tokio::sync::Mutex::new(None));
    let observed = captured.clone();
    let router = Router::new().route("/chat/completions", post(move |Json(body): Json<serde_json::Value>| {
        let observed = observed.clone();
        async move {
            *observed.lock().await = Some(body);
            ([ ("content-type", "text/event-stream") ], "data: {\"choices\":[{\"delta\":{\"content\":\"summary\"},\"finish_reason\":null}]}\n\ndata: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n")
        }
    }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        axum::serve(listener, router).await.unwrap();
    });
    let provider = aion_providers::openai::OpenAIProvider::new(
        "test",
        &format!("http://{address}"),
        ProviderCompat::openai_defaults(),
    );
    let provider = RequestCompatibilityProvider {
        inner: Arc::new(provider),
        supports_thinking: false,
    };
    let mut state = CompactState::new();
    state.last_input_tokens = 180_000;
    let result = autocompact(&provider, &[], "gpt-test", &Default::default(), &mut state)
        .await
        .unwrap();
    assert_eq!(result.messages.len(), 2);
    assert_eq!(state.consecutive_failures, 0);
    let body = captured.lock().await.clone().expect("actual HTTP request captured");
    assert!(
        body.get("thinking").is_none(),
        "unsupported thinking field sent: {body}"
    );
    server.abort();
}

#[tokio::test]
async fn supported_thinking_and_reasoning_effort_are_preserved() {
    struct Capture(tokio::sync::Mutex<Option<LlmRequest>>);
    #[async_trait::async_trait]
    impl LlmProvider for Capture {
        async fn stream(&self, request: &LlmRequest) -> Result<mpsc::Receiver<LlmEvent>, ProviderError> {
            *self.0.lock().await = Some(request.clone());
            let (_, rx) = mpsc::channel(1);
            Ok(rx)
        }
    }
    let capture = Arc::new(Capture(tokio::sync::Mutex::new(None)));
    let provider = RequestCompatibilityProvider {
        inner: capture.clone(),
        supports_thinking: true,
    };
    let mut original = request();
    original.thinking = Some(aion_types::llm::ThinkingConfig::Disabled);
    original.reasoning_effort = Some("high".into());
    provider.stream(&original).await.unwrap();
    let sent = capture.0.lock().await.clone().unwrap();
    assert!(matches!(sent.thinking, Some(aion_types::llm::ThinkingConfig::Disabled)));
    assert_eq!(sent.reasoning_effort, original.reasoning_effort);
}

#[tokio::test]
async fn empty_stream_recovery_is_bounded() {
    let inner = Arc::new(FailingStream {
        calls: AtomicUsize::new(0),
        tool_event: false,
    });
    let mut events = RecoveringProvider(inner.clone()).stream(&request()).await.unwrap();
    assert!(matches!(events.recv().await, Some(LlmEvent::Error(_))));
    assert!(events.recv().await.is_none());
    assert_eq!(inner.calls.load(Ordering::SeqCst), 3);
}

#[tokio::test]
async fn tool_events_prevent_replay() {
    let inner = Arc::new(FailingStream {
        calls: AtomicUsize::new(0),
        tool_event: true,
    });
    let mut events = RecoveringProvider(inner.clone()).stream(&request()).await.unwrap();
    assert!(matches!(events.recv().await, Some(LlmEvent::ToolUse { .. })));
    assert!(matches!(events.recv().await, Some(LlmEvent::Error(_))));
    assert_eq!(inner.calls.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn closing_receiver_cancels_recovery() {
    let inner = Arc::new(FailingStream {
        calls: AtomicUsize::new(0),
        tool_event: false,
    });
    let events = RecoveringProvider(inner.clone()).stream(&request()).await.unwrap();
    drop(events);
    tokio::time::sleep(Duration::from_millis(20)).await;
    assert_eq!(inner.calls.load(Ordering::SeqCst), 1);
}
