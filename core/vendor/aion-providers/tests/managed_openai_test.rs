//! OpenH3 managed transport contract. Synthetic loopback fixtures derive from
//! upstream provider_openai_test.rs and openai_responses_test.rs, not a live gateway.
use std::sync::{Arc, Mutex};
use std::time::Duration;

use aion_config::compat::{OpenAiApiMode, ProviderCompat};
use aion_providers::openai::OpenAIProvider;
use aion_providers::{LlmProvider, ProviderError};
use aion_types::llm::{LlmEvent, LlmRequest};
use aion_types::message::StopReason;
use aion_types::tool::ToolDef;
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::time::timeout;
use wiremock::matchers::method;
use wiremock::{Mock, MockServer, Request, Respond, ResponseTemplate};

#[path = "managed/retry_guard.rs"]
mod retry_guard;
#[path = "managed/stream.rs"]
mod stream;
#[path = "managed/timing.rs"]
mod timing;

const SENTINEL: &str = "PRIVATE-UPSTREAM-SENTINEL";
const DEADLINE: Duration = Duration::from_secs(2);

fn provider(root: &str, mode: OpenAiApiMode) -> OpenAIProvider {
    let mut compat = ProviderCompat::openai_defaults();
    compat.transport.openai_api_mode = Some(match mode {
        OpenAiApiMode::ChatCompletions => OpenAiApiMode::Responses,
        OpenAiApiMode::Responses => OpenAiApiMode::ChatCompletions,
    });
    // Explicit mode and fixed endpoint must win over conflicting compat metadata.
    compat.transport.api_path = Some("/must-not-be-used".into());
    OpenAIProvider::new_managed("synthetic-credential", root, mode, compat).unwrap()
}

fn request() -> LlmRequest {
    LlmRequest {
        model: "opaque-catalog-model".into(),
        system: "Local protocol test".into(),
        messages: vec![],
        tools: vec![ToolDef {
            name: "read".into(),
            description: "Read a file".into(),
            input_schema: json!({"type":"object", "properties":{"path":{"type":"string"}}}),
            deferred: false,
        }],
        max_tokens: Some(64),
        thinking: None,
        reasoning_effort: None,
    }
}

fn sse(values: &[Value]) -> String {
    values.iter().map(|v| format!("data: {v}\n\n")).collect()
}

async fn collect(provider: &OpenAIProvider) -> Result<Vec<LlmEvent>, ProviderError> {
    let mut rx = provider.stream(&request()).await?;
    let mut events = vec![];
    while let Some(event) = rx.recv().await {
        events.push(event);
    }
    Ok(events)
}

async fn server(response: ResponseTemplate) -> MockServer {
    let server = MockServer::start().await;
    Mock::given(method("POST")).respond_with(response).mount(&server).await;
    server
}

async fn assert_one(server: &MockServer) {
    assert_eq!(server.received_requests().await.unwrap().len(), 1);
}

struct ScriptedResponses(Mutex<Vec<ResponseTemplate>>);

impl Respond for ScriptedResponses {
    fn respond(&self, _: &Request) -> ResponseTemplate {
        let mut responses = self.0.lock().unwrap();
        if responses.len() > 1 {
            responses.remove(0)
        } else {
            responses[0].clone()
        }
    }
}

fn successful_stream(mode: OpenAiApiMode) -> ResponseTemplate {
    let body = match mode {
        OpenAiApiMode::ChatCompletions => sse(&[
            json!({"choices":[{"delta":{"content":"recovered"},"finish_reason":"stop"}],"usage":{"prompt_tokens":7,"completion_tokens":2}}),
        ]),
        OpenAiApiMode::Responses => sse(&[
            json!({"type":"response.output_text.delta","delta":"recovered"}),
            json!({"type":"response.completed","response":{"output":[],"usage":{"input_tokens":7,"output_tokens":2}}}),
        ]),
    };
    ResponseTemplate::new(200).set_body_raw(body, "text/event-stream")
}

async fn scripted_server(responses: Vec<ResponseTemplate>) -> MockServer {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .respond_with(ScriptedResponses(Mutex::new(responses)))
        .mount(&server)
        .await;
    server
}

#[tokio::test]
async fn managed_recovery_retries_transient_http_statuses_for_both_protocols() {
    for mode in [OpenAiApiMode::ChatCompletions, OpenAiApiMode::Responses] {
        for status in [408, 429, 500, 502, 503, 504, 529] {
            let server = scripted_server(vec![
                ResponseTemplate::new(status).set_body_string(SENTINEL),
                successful_stream(mode),
            ])
            .await;
            let events = timeout(Duration::from_secs(4), collect(&provider(&server.uri(), mode)))
                .await
                .unwrap()
                .unwrap();
            assert!(
                matches!(events.as_slice(), [LlmEvent::TextDelta(text), LlmEvent::Done { usage, .. }] if text == "recovered" && usage.input_tokens == 7 && usage.output_tokens == 2)
            );
            let calls = server.received_requests().await.unwrap();
            assert_eq!(calls.len(), 2, "status={status}");
            assert_eq!(calls[0].body, calls[1].body);
        }
    }
}

#[tokio::test]
async fn managed_recovery_shares_one_budget_for_mixed_http_and_json_errors() {
    for mode in [OpenAiApiMode::ChatCompletions, OpenAiApiMode::Responses] {
        let server = scripted_server(vec![
            ResponseTemplate::new(500),
            ResponseTemplate::new(200).set_body_json(json!({"error":{"status":503,"message":SENTINEL}})),
            ResponseTemplate::new(429),
            ResponseTemplate::new(502),
            ResponseTemplate::new(503),
            successful_stream(mode),
        ])
        .await;
        let events = timeout(Duration::from_secs(22), collect(&provider(&server.uri(), mode)))
            .await
            .unwrap()
            .unwrap();
        assert!(matches!(events.last(), Some(LlmEvent::Done { .. })));
        assert!(!events.iter().any(|event| matches!(event, LlmEvent::Error(_))));
        assert_eq!(server.received_requests().await.unwrap().len(), 6);
    }
}

#[tokio::test]
async fn managed_recovery_exhaustion_retains_the_last_status_without_payloads() {
    let server = scripted_server(
        [500, 502, 503, 429, 529, 504]
            .into_iter()
            .map(|status| ResponseTemplate::new(status).set_body_string(SENTINEL))
            .collect(),
    )
    .await;
    let error = timeout(
        Duration::from_secs(22),
        collect(&provider(&server.uri(), OpenAiApiMode::ChatCompletions)),
    )
    .await
    .unwrap()
    .unwrap_err();
    assert!(matches!(error, ProviderError::Api { status: 504, .. }));
    assert_eq!(server.received_requests().await.unwrap().len(), 6);
    assert_safe(&format!("{error:?} {error}"));
}

#[tokio::test]
async fn a_gateway_that_already_failed_over_gets_at_most_one_new_submission() {
    let server = server(
        ResponseTemplate::new(503)
            .insert_header("x-openh3-failover", "exhausted")
            .insert_header("retry-after", "1"),
    )
    .await;
    let error = timeout(
        Duration::from_secs(4),
        collect(&provider(&server.uri(), OpenAiApiMode::ChatCompletions)),
    )
    .await
    .expect("the gateway gets only one recovery round")
    .unwrap_err();

    assert!(matches!(error, ProviderError::Api { status: 503, .. }));
    assert_eq!(server.received_requests().await.unwrap().len(), 2);
}

#[tokio::test]
async fn managed_recovery_stops_on_authentication_or_balance_after_a_server_failure() {
    for status in [401, 402, 403] {
        let final_response = ResponseTemplate::new(status)
            .set_body_json(json!({"error":{"code":"native_insufficient_balance","message":SENTINEL}}));
        let server = scripted_server(vec![ResponseTemplate::new(500), final_response]).await;
        let error = collect(&provider(&server.uri(), OpenAiApiMode::Responses))
            .await
            .unwrap_err();
        if status == 402 {
            assert!(matches!(error, ProviderError::ManagedInsufficientBalance));
        } else {
            assert!(matches!(error, ProviderError::Api { status: actual, .. } if actual == status));
        }
        assert_eq!(server.received_requests().await.unwrap().len(), 2);
        assert_safe(&format!("{error:?} {error}"));
    }
}

#[tokio::test]
async fn managed_recovery_honors_retry_after_and_falls_back_for_invalid_headers() {
    for retry_after in ["1", "invalid", "0"] {
        let server = scripted_server(vec![
            ResponseTemplate::new(429).insert_header("retry-after", retry_after),
            successful_stream(OpenAiApiMode::ChatCompletions),
        ])
        .await;
        let started = tokio::time::Instant::now();
        let events = collect(&provider(&server.uri(), OpenAiApiMode::ChatCompletions))
            .await
            .unwrap();
        if retry_after == "1" {
            assert!(started.elapsed() >= Duration::from_secs(1));
        }
        assert!(matches!(events.last(), Some(LlmEvent::Done { .. })));
        assert_eq!(server.received_requests().await.unwrap().len(), 2);
    }
}

#[tokio::test]
async fn managed_recovery_cancel_during_retry_after_does_not_send_again() {
    let server = server(ResponseTemplate::new(503).insert_header("retry-after", "1")).await;
    let provider = provider(&server.uri(), OpenAiApiMode::ChatCompletions);
    let request = request();
    let mut future = Box::pin(provider.stream(&request));
    tokio::select! {
        result = &mut future => panic!("must be waiting to retry: {result:?}"),
        _ = tokio::time::sleep(Duration::from_millis(100)) => {}
    }
    assert_eq!(server.received_requests().await.unwrap().len(), 1);
    drop(future);
    tokio::time::sleep(Duration::from_millis(1200)).await;
    assert_eq!(server.received_requests().await.unwrap().len(), 1);
}

#[tokio::test]
async fn managed_recovery_drops_a_silent_error_body_before_retrying() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let root = format!("http://{}", listener.local_addr().unwrap());
    let observed = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        read_request(&mut socket).await;
        socket
            .write_all(b"HTTP/1.1 502 Bad Gateway\r\ncontent-type: application/json\r\ncontent-length: 999999\r\n\r\n")
            .await
            .unwrap();
        let mut buf = [0u8; 1];
        assert!(matches!(
            timeout(DEADLINE, socket.read(&mut buf)).await.unwrap(),
            Ok(0) | Err(_)
        ));
        let (mut socket, _) = timeout(DEADLINE, listener.accept()).await.unwrap().unwrap();
        read_request(&mut socket).await;
        let body = "data: {\"choices\":[{\"delta\":{\"content\":\"recovered\"},\"finish_reason\":\"stop\"}]}\n\n";
        socket
            .write_all(
                format!(
                    "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ncontent-length: {}\r\n\r\n{body}",
                    body.len()
                )
                .as_bytes(),
            )
            .await
            .unwrap();
    });
    let events = timeout(DEADLINE, collect(&provider(&root, OpenAiApiMode::ChatCompletions)))
        .await
        .unwrap()
        .unwrap();
    assert!(matches!(events.last(), Some(LlmEvent::Done { .. })));
    observed.await.unwrap();
}

#[tokio::test]
async fn managed_truncated_initial_json_never_resubmits_an_ambiguous_post() {
    let request_id = "20261214093354123000000aabbccddAb12Cd34";
    for (mode, success) in [
        (
            OpenAiApiMode::ChatCompletions,
            r#"{"choices":[{"message":{"content":"partial"#,
        ),
        (
            OpenAiApiMode::Responses,
            r#"{"output":[{"type":"message","content":[{"text":"partial"#,
        ),
    ] {
        for prefix in [r#"{"error":"#, success] {
            let header = if prefix == success { request_id } else { SENTINEL };
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let root = format!("http://{}", listener.local_addr().unwrap());
            let observed = tokio::spawn(async move {
                let (mut socket, _) = listener.accept().await.unwrap();
                read_request(&mut socket).await;
                let body = format!(
                    "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\nx-oneapi-request-id: {header}\r\ncontent-length: 999999\r\n\r\n{prefix}{SENTINEL}"
                );
                socket.write_all(body.as_bytes()).await.unwrap();
                drop(socket);
                if let Ok(Ok((mut socket, _))) = timeout(Duration::from_secs(1), listener.accept()).await {
                    read_request(&mut socket).await;
                    socket
                        .write_all(b"HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\n\r\n")
                        .await
                        .unwrap();
                    return 2;
                }
                1
            });
            let error = timeout(DEADLINE, collect(&provider(&root, mode)))
                .await
                .unwrap()
                .unwrap_err();
            assert_eq!(observed.await.unwrap(), 1, "unexpected replay for {mode:?}");
            assert!(matches!(error, ProviderError::Connection(_)));
            assert_eq!(error.managed_request_id(), (header == request_id).then_some(request_id));
            assert_safe(&format!("{error:?} {error}"));
        }
    }
}

#[tokio::test]
async fn managed_recovery_bounds_native_balance_body_inspection() {
    let (root, observed_disconnect) = silent_server(402, "application/json").await;
    let error = timeout(DEADLINE, collect(&provider(&root, OpenAiApiMode::ChatCompletions)))
        .await
        .unwrap()
        .unwrap_err();
    assert!(matches!(error, ProviderError::Api { status: 402, .. }));
    observed_disconnect.await.unwrap();
}

#[tokio::test]
async fn managed_recovery_emits_tools_usage_and_finish_reason_only_once() {
    for mode in [OpenAiApiMode::ChatCompletions, OpenAiApiMode::Responses] {
        let stream = match mode {
            OpenAiApiMode::ChatCompletions => sse(&[
                json!({"choices":[{"delta":{"tool_calls":[{"index":0,"id":"fixture-tool","function":{"name":"read","arguments":"{\"path\":\"fixture\"}"}}]},"finish_reason":null}]}),
                json!({"choices":[{"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":7,"completion_tokens":2}}),
            ]),
            OpenAiApiMode::Responses => sse(&[
                json!({"type":"response.output_item.done","item":{"type":"function_call","id":"item-fixture","call_id":"fixture-tool","name":"read","arguments":"{\"path\":\"fixture\"}"}}),
                json!({"type":"response.completed","response":{"output":[],"usage":{"input_tokens":7,"output_tokens":2}}}),
            ]),
        };
        let server = scripted_server(vec![
            ResponseTemplate::new(502),
            ResponseTemplate::new(200).set_body_raw(stream, "text/event-stream"),
        ])
        .await;
        let events = collect(&provider(&server.uri(), mode)).await.unwrap();
        assert!(
            matches!(events.as_slice(), [LlmEvent::ToolUse { id, name, input, .. }, LlmEvent::Done { stop_reason: StopReason::ToolUse, usage }] if id == "fixture-tool" && name == "read" && input == &json!({"path":"fixture"}) && usage.input_tokens == 7 && usage.output_tokens == 2)
        );
        assert_eq!(server.received_requests().await.unwrap().len(), 2);
    }
}

#[tokio::test]
async fn managed_invalid_url_or_authorization_is_a_permanent_configuration_failure() {
    for provider in [
        provider("invalid://endpoint", OpenAiApiMode::ChatCompletions),
        OpenAIProvider::new_managed(
            "bad\ncredential",
            "http://127.0.0.1:1",
            OpenAiApiMode::ChatCompletions,
            ProviderCompat::openai_defaults(),
        )
        .unwrap(),
    ] {
        let error = timeout(DEADLINE, collect(&provider)).await.unwrap().unwrap_err();
        assert!(
            matches!(&error, ProviderError::Api { status: 400, message } if message == "Managed transport configuration invalid")
        );
        assert_safe(&format!("{error:?} {error}"));
    }
}

fn assert_safe(text: &str) {
    for forbidden in [SENTINEL, "synthetic-credential", "http://", "https://"] {
        assert!(!text.contains(forbidden), "leaked {forbidden}: {text}");
    }
}

#[tokio::test]
async fn managed_prefix_preserves_base_path_for_both_protocols() {
    for (mode, route) in [
        (OpenAiApiMode::ChatCompletions, "/v1/chat/completions"),
        (OpenAiApiMode::Responses, "/v1/responses"),
    ] {
        for prefix in ["", "/hhaiapi", "/hhaiapi/"] {
            let server = server(ResponseTemplate::new(401).set_body_string(SENTINEL)).await;
            let endpoint = format!("{}{prefix}", server.uri());
            assert!(collect(&provider(&endpoint, mode)).await.is_err());
            let requests = server.received_requests().await.unwrap();
            assert_eq!(requests.len(), 1);
            assert_eq!(
                requests[0].url.path(),
                format!("{}{route}", prefix.trim_end_matches('/'))
            );
            assert_eq!(requests[0].headers["authorization"], "Bearer synthetic-credential");
        }
    }
}

#[tokio::test]
async fn managed_admission_is_bound_to_the_status_code_stage_and_reason() {
    use aion_providers::error::AdmissionReason;
    let id = "20261214093354123000000aabbccddAb12Cd34";
    for (status, code, stage, reason, expected) in [
        (
            400,
            "native_invalid_request",
            "admission",
            "history_incompatible",
            Some(AdmissionReason::HistoryIncompatible),
        ),
        (
            400,
            "native_invalid_request",
            "admission",
            "invalid_input",
            Some(AdmissionReason::InvalidInput),
        ),
        (422, "native_invalid_request", "admission", "invalid_input", None),
        (400, "native_request_failed", "admission", "invalid_input", None),
        (400, "native_invalid_request", "supplier", "invalid_input", None),
        (400, "native_invalid_request", "admission", SENTINEL, None),
    ] {
        let service = server(ResponseTemplate::new(status)
            .insert_header("x-oneapi-request-id", id)
            .set_body_json(json!({"error":{"code":code,"stage":stage,"reason":reason,"message":SENTINEL,"request_id":SENTINEL}}))).await;
        for mode in [OpenAiApiMode::Responses, OpenAiApiMode::ChatCompletions] {
            let error = collect(&provider(&service.uri(), mode)).await.unwrap_err();
            assert_safe(&format!("{error:?} {error}"));
            assert_eq!(error.managed_request_id(), Some(id));
            match (error, expected) {
                (ProviderError::ManagedAdmission { reason, .. }, Some(want)) => assert_eq!(reason, want),
                (ProviderError::Api { status: actual, .. }, None) => assert_eq!(actual, status),
                other => panic!("unexpected classification {other:?}"),
            }
        }
        assert_eq!(service.received_requests().await.unwrap().len(), 2);
    }
}

#[tokio::test]
async fn managed_400_diagnostic_retains_only_the_gateway_correlation_id() {
    let request_id = "20261214093354123000000aabbccddAb12Cd34";
    for (header, valid) in [(request_id, true), (SENTINEL, false)] {
        let server = server(
            ResponseTemplate::new(400)
                .insert_header("x-oneapi-request-id", header)
                .insert_header("x-request-id", SENTINEL)
                .set_body_json(json!({"error":{"code":"native_request_failed","message":SENTINEL}})),
        )
        .await;
        let error = collect(&provider(&server.uri(), OpenAiApiMode::Responses))
            .await
            .unwrap_err();
        assert_safe(&format!("{error:?} {error}"));
        assert_eq!(error.to_string().contains(request_id), valid);
        assert_one(&server).await;
    }
}

#[tokio::test]
async fn managed_responses_replay_only_gateway_accepted_fields() {
    use aion_types::message::{ContentBlock, Message, Role};
    let mut req = request();
    req.messages = vec![
        Message::new(Role::User, vec![ContentBlock::Text { text: "file".into() }]),
        Message::new(
            Role::Assistant,
            vec![
                ContentBlock::ProviderItem {
                    provider: "openai_responses".into(),
                    item: json!({
                        "type":"reasoning","id":"rs_1","content":[],"encrypted_content":"private",
                        "summary":[{"type":"summary_text","text":"summary","extension":1}]
                    }),
                },
                ContentBlock::ToolUse {
                    id: "call_x".into(),
                    name: "Read".into(),
                    input: json!({}),
                    extra: Some(json!({
                        "openai_responses":{"function_call":{"type":"function_call","id":"fc_x","status":"completed",
                        "name":"Read","namespace":"tools","arguments":"{}","call_id":"call_x"}}
                    })),
                },
            ],
        ),
        Message::new(
            Role::User,
            vec![ContentBlock::ToolResult {
                tool_use_id: "call_x".into(),
                content: "file result".into(),
                is_error: false,
            }],
        ),
    ];
    let mode = OpenAiApiMode::Responses;
    let server = server(successful_stream(mode)).await;
    provider(&server.uri(), mode).stream(&req).await.unwrap();
    let calls = server.received_requests().await.unwrap();
    assert_eq!(calls.len(), 1);
    let body: Value = calls[0].body_json().unwrap();
    assert_eq!(
        body["input"][1],
        json!({"type":"reasoning","id":"rs_1","encrypted_content":"private",
        "summary":[{"type":"summary_text","text":"summary"}]})
    );
    assert_eq!(
        body["input"][2],
        json!({"type":"function_call","name":"Read","id":"fc_x","status":"completed",
        "arguments":"{}","call_id":"call_x"})
    );
    assert_eq!(body["input"][3]["output"], "file result");

    // A different channel may not recognize the previous channel's item id.
    // Rebuild the wire history only, preserving the tool call_id and output.
    req.messages[1].content.remove(0);
    let gateway = scripted_server(vec![
        ResponseTemplate::new(400).set_body_json(json!({"error":{"code":"native_request_failed"}})),
        successful_stream(mode),
    ])
    .await;
    let mut stream = provider(&gateway.uri(), mode).stream(&req).await.unwrap();
    while stream.recv().await.is_some() {}
    let calls = gateway.received_requests().await.unwrap();
    assert_eq!(calls.len(), 2);
    let mut original: Value = calls[0].body_json().unwrap();
    assert_eq!(original["input"][1]["call_id"], "call_x");
    original["input"][1].as_object_mut().unwrap().remove("id");
    original["input"][1].as_object_mut().unwrap().remove("status");
    assert_eq!(calls[1].body_json::<Value>().unwrap(), original);
}

fn document_continuation() -> LlmRequest {
    use aion_types::message::{ContentBlock, Message, Role};
    let mut req = request();
    req.messages = vec![
        Message::new(
            Role::User,
            vec![ContentBlock::Text {
                text: "read the document".into(),
            }],
        ),
        Message::new(
            Role::Assistant,
            vec![
                ContentBlock::ProviderItem {
                    provider: "openai_responses".into(),
                    item: json!({
                        "type":"reasoning","id":"rs_1","encrypted_content":"encrypted","summary":[]
                    }),
                },
                ContentBlock::ToolUse {
                    id: "call_1".into(),
                    name: "read".into(),
                    input: json!({"path":"file.docx"}),
                    extra: None,
                },
            ],
        ),
        Message::new(
            Role::User,
            vec![ContentBlock::ToolResult {
                tool_use_id: "call_1".into(),
                content: "processed-once".into(),
                is_error: false,
            }],
        ),
    ];
    req
}

#[tokio::test]
async fn managed_400_rebuilds_only_rejected_responses_history_once() {
    let req = document_continuation();
    for (code, should_repair, succeeds) in [
        ("invalid_encrypted_content", true, true),
        ("native_request_failed", true, true),
        ("native_request_failed", true, false),
        ("content_policy_violation", false, false),
        ("bad_model", false, false),
        ("native_invalid_request", false, false),
    ] {
        let error = || ResponseTemplate::new(400).set_body_json(json!({"error":{"code":code,"message":SENTINEL}}));
        let server = scripted_server(vec![
            error(),
            if succeeds {
                successful_stream(OpenAiApiMode::Responses)
            } else {
                error()
            },
        ])
        .await;
        let provider = provider(&server.uri(), OpenAiApiMode::Responses);
        let response = provider.stream(&req).await;
        assert_eq!(response.is_ok(), succeeds, "{code}");
        if let Err(error) = response {
            assert_safe(&format!("{error:?} {error}"));
        }
        let calls = server.received_requests().await.unwrap();
        assert_eq!(calls.len(), if should_repair { 2 } else { 1 }, "{code}");
        if should_repair {
            let mut original: Value = calls[0].body_json().unwrap();
            let retry: Value = calls[1].body_json().unwrap();
            let input = original["input"].as_array_mut().unwrap();
            assert_eq!(input.remove(1)["type"], "reasoning");
            assert_eq!(input[1]["call_id"], "call_1");
            assert_eq!(input[2]["output"], "processed-once");
            assert_eq!(retry, original);
        }
    }
}

#[tokio::test]
async fn managed_400_applies_distinct_repairs_without_replaying_a_tool_or_resetting_transient_retries() {
    let mode = OpenAiApiMode::Responses;
    let unsupported = || {
        ResponseTemplate::new(400).set_body_json(json!({"error":{
            "code":"unsupported_parameter","param":"include","message":SENTINEL
        }}))
    };
    let encrypted = || {
        ResponseTemplate::new(400).set_body_json(json!({"error":{
            "code":"invalid_encrypted_content","message":SENTINEL
        }}))
    };
    let server = scripted_server(vec![
        unsupported(),
        encrypted(),
        ResponseTemplate::new(502),
        successful_stream(mode),
    ])
    .await;
    let mut stream = provider(&server.uri(), mode)
        .stream(&document_continuation())
        .await
        .unwrap();
    assert!(matches!(stream.recv().await, Some(LlmEvent::TextDelta(text)) if text == "recovered"));
    let requests = server.received_requests().await.unwrap();
    assert_eq!(requests.len(), 4);
    let mut expected = requests[0].body_json::<Value>().unwrap();
    assert_eq!(
        expected.as_object_mut().unwrap().remove("include"),
        Some(json!(["reasoning.encrypted_content"]))
    );
    assert_eq!(requests[1].body_json::<Value>().unwrap(), expected);
    assert_eq!(expected["input"].as_array_mut().unwrap().remove(1)["type"], "reasoning");
    assert_eq!(expected["input"][2]["output"], "processed-once");
    assert_eq!(requests[2].body_json::<Value>().unwrap(), expected);
    assert_eq!(requests[2].body, requests[3].body);

    let repeated = scripted_server(vec![unsupported(), unsupported(), successful_stream(mode)]).await;
    let error = provider(&repeated.uri(), mode)
        .stream(&document_continuation())
        .await
        .unwrap_err();
    assert!(matches!(error, ProviderError::Api { status: 400, .. }));
    assert_eq!(repeated.received_requests().await.unwrap().len(), 2);
    assert_safe(&error.to_string());
}

#[tokio::test]
async fn managed_400_does_not_drop_user_fields_change_models_or_retry_without_a_fix() {
    for param in ["model", "input", "tools", "reasoning", "instructions", "not_include"] {
        let error = ResponseTemplate::new(400).set_body_json(json!({"error":{
            "code":"unsupported_parameter","param":param,"message":"unsupported include"
        }}));
        let service = server(error).await;
        let result = provider(&service.uri(), OpenAiApiMode::Responses)
            .stream(&document_continuation())
            .await;
        assert!(matches!(result, Err(ProviderError::Api { status: 400, .. })));
        assert_one(&service).await;
    }
    let mut req = document_continuation();
    req.messages[1].content.remove(0);
    let service =
        server(ResponseTemplate::new(400).set_body_json(json!({"error":{"code":"native_request_failed"}}))).await;
    assert!(
        provider(&service.uri(), OpenAiApiMode::Responses)
            .stream(&req)
            .await
            .is_err()
    );
    assert_one(&service).await;
}

#[tokio::test]
async fn managed_400_encrypted_reasoning_repairs_regular_followups_but_never_unrelated_tool_ids() {
    use aion_types::message::{ContentBlock, Message, Role};
    let mode = OpenAiApiMode::Responses;
    let rejected = |code: &str| ResponseTemplate::new(400).set_body_json(json!({"error":{"code":code}}));
    let mut req = document_continuation();
    req.messages[1].content.truncate(1);
    req.messages[1].content.push(ContentBlock::Text {
        text: "previous answer".into(),
    });
    req.messages[2] = Message::new(
        Role::User,
        vec![ContentBlock::Text {
            text: "follow up".into(),
        }],
    );
    let service = scripted_server(vec![rejected("invalid_encrypted_content"), successful_stream(mode)]).await;
    let mut stream = provider(&service.uri(), mode).stream(&req).await.unwrap();
    while stream.recv().await.is_some() {}
    let calls = service.received_requests().await.unwrap();
    assert_eq!(calls.len(), 2);
    let mut original = calls[0].body_json::<Value>().unwrap();
    assert_eq!(original["input"].as_array_mut().unwrap().remove(1)["type"], "reasoning");
    assert_eq!(calls[1].body_json::<Value>().unwrap(), original);
    let generic = server(rejected("native_request_failed")).await;
    assert!(provider(&generic.uri(), mode).stream(&req).await.is_err());
    assert_one(&generic).await;
    let mut req = document_continuation();
    req.messages[1].content.remove(0);
    let ContentBlock::ToolUse { extra, .. } = &mut req.messages[1].content[0] else {
        unreachable!()
    };
    *extra = Some(
        json!({"openai_responses":{"function_call":{"type":"function_call","id":"fc_a",
         "call_id":"call_1","name":"read","arguments":json!({"path":"file.docx"}).to_string(),"status":"completed"}}}),
    );
    let service = server(rejected("invalid_encrypted_content")).await;
    assert!(provider(&service.uri(), mode).stream(&req).await.is_err());
    assert_one(&service).await;
}

#[tokio::test]
async fn managed_400_honors_stop_and_one_budget_after_repair() {
    let mode = OpenAiApiMode::Responses;
    let reject = || ResponseTemplate::new(400).set_body_json(json!({"error":{"code":"native_request_failed"}}));
    let service = scripted_server(vec![
        reject().insert_header("retry-after", "1"),
        successful_stream(mode),
    ])
    .await;
    let client = provider(&service.uri(), mode);
    let req = document_continuation();
    let beyond = server(reject().insert_header("retry-after", "61")).await;
    let blocked = timeout(DEADLINE, provider(&beyond.uri(), mode).stream(&req))
        .await
        .unwrap();
    assert!(matches!(blocked, Err(ProviderError::Api { status: 400, .. })));
    assert_one(&beyond).await;
    let mut future = Box::pin(client.stream(&req));
    assert!(timeout(Duration::from_millis(300), &mut future).await.is_err());
    drop(future);
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert_one(&service).await;
    let service = scripted_server(vec![
        reject(),
        ResponseTemplate::new(502),
        ResponseTemplate::new(500),
        ResponseTemplate::new(429),
        ResponseTemplate::new(502),
        ResponseTemplate::new(503),
        successful_stream(mode),
    ])
    .await;
    let error = provider(&service.uri(), mode).stream(&req).await.unwrap_err();
    assert!(matches!(error, ProviderError::Api { status: 503, .. }));
    assert_eq!(service.received_requests().await.unwrap().len(), 6);
}

#[tokio::test]
async fn managed_permanent_http_errors_are_not_replayed_or_retained() {
    for status in [400, 401, 402, 403, 404, 409, 413, 422] {
        let server = server(ResponseTemplate::new(status).set_body_string(SENTINEL)).await;
        let result = timeout(
            DEADLINE,
            collect(&provider(&server.uri(), OpenAiApiMode::ChatCompletions)),
        )
        .await
        .expect("managed HTTP errors must return without retry backoff");
        assert_one(&server).await;
        let error = result.unwrap_err();
        assert_safe(&format!("{error:?} {error}"));
        assert!(
            matches!(error, ProviderError::Api { status: s, .. } if s == status)
                || matches!(error, ProviderError::RateLimited { body: None, .. }) && status == 429
        );
    }
}

#[tokio::test]
async fn managed_retries_gateway_admission_refusals_then_streams_success() {
    struct AdmissionThenSuccess {
        refusals_remaining: Mutex<usize>,
        status: u16,
        reason: &'static str,
        stream: String,
    }
    impl Respond for AdmissionThenSuccess {
        fn respond(&self, _: &Request) -> ResponseTemplate {
            let mut refusals_remaining = self.refusals_remaining.lock().unwrap();
            if *refusals_remaining > 0 {
                *refusals_remaining -= 1;
                return ResponseTemplate::new(self.status).set_body_json(json!({"error": {
                    "type": "new_api_error", "code": "", "message": format!("{} (request id: fixture-id)", self.reason)
                }}));
            }
            ResponseTemplate::new(200).set_body_raw(self.stream.clone(), "text/event-stream")
        }
    }
    let responses_stream = sse(&[
        json!({"type":"response.output_text.delta","delta":"ok"}),
        json!({"type":"response.completed","response":{"output":[]}}),
    ]);
    let chat_stream =
        "data: {\"choices\":[{\"delta\":{\"content\":\"ok\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n";
    for (mode, status, reason, stream, refusals) in [
        (
            OpenAiApiMode::ChatCompletions,
            429,
            "native_inflight_limit",
            chat_stream.to_owned(),
            1,
        ),
        (
            OpenAiApiMode::Responses,
            503,
            "native_inference_unavailable",
            responses_stream,
            4,
        ),
    ] {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .respond_with(AdmissionThenSuccess {
                refusals_remaining: Mutex::new(refusals),
                status,
                reason,
                stream,
            })
            .mount(&server)
            .await;
        let events = timeout(Duration::from_secs(10), collect(&provider(&server.uri(), mode)))
            .await
            .unwrap()
            .unwrap();
        assert!(matches!(events.as_slice(), [LlmEvent::TextDelta(text), LlmEvent::Done { .. }] if text == "ok"));
        let calls = server.received_requests().await.unwrap();
        assert_eq!(calls.len(), refusals + 1);
        assert!(calls.iter().all(|call| call.body == calls[0].body));
    }
}

#[tokio::test]
async fn managed_admission_retry_honors_retry_after_outside_its_wait_budget() {
    let admission =
        json!({"error":{"type":"new_api_error","code":"","message":"native_inflight_limit (request id: fixture-id)"}});
    for retry_after in ["61", "Tue, 01 Jan 2030 00:00:00 GMT"] {
        let mut response = ResponseTemplate::new(429).set_body_json(&admission);
        response = response.insert_header("retry-after", retry_after);
        let server = server(response).await;
        let error = timeout(
            Duration::from_secs(7),
            collect(&provider(&server.uri(), OpenAiApiMode::ChatCompletions)),
        )
        .await
        .unwrap()
        .unwrap_err();
        assert!(matches!(error, ProviderError::RateLimited { body: None, .. }));
        assert_eq!(server.received_requests().await.unwrap().len(), 1);
    }
}

#[tokio::test]
async fn managed_transient_status_recovery_does_not_require_gateway_error_text() {
    for (status, kind, code) in [
        (503, "new_api_error", ""),
        (429, "upstream_error", ""),
        (429, "new_api_error", "charged"),
    ] {
        let mode = OpenAiApiMode::Responses;
        let server = scripted_server(vec![
            ResponseTemplate::new(status).set_body_json(json!({"error": {
                "type": kind, "code": code, "message": "native_inflight_limit (request id: fixture-id)"
            }})),
            successful_stream(mode),
        ])
        .await;
        assert!(collect(&provider(&server.uri(), mode)).await.is_ok());
        assert_eq!(server.received_requests().await.unwrap().len(), 2);
    }
}

#[tokio::test]
async fn managed_balance_error_requires_the_gateway_code_and_retains_no_payload() {
    for mode in [OpenAiApiMode::ChatCompletions, OpenAiApiMode::Responses] {
        let body =
            json!({"error":{"code":"native_insufficient_balance", "message":SENTINEL, "token":"synthetic-credential"}});
        let server = server(ResponseTemplate::new(402).set_body_json(body)).await;
        let error = timeout(DEADLINE, collect(&provider(&server.uri(), mode)))
            .await
            .unwrap()
            .unwrap_err();
        assert_eq!(error.to_string(), "Cloud account balance is insufficient");
        assert!(matches!(error, ProviderError::ManagedInsufficientBalance));
        assert!(!error.is_retryable());
        assert_safe(&format!("{error:?} {error}"));
        assert_one(&server).await;
    }
}

#[tokio::test]
async fn managed_status_or_untrusted_balance_text_is_not_account_balance_evidence() {
    for (status, body) in [
        (402, json!({"error":{"message":"native_insufficient_balance"}})),
        (402, json!({"code":"native_insufficient_balance"})),
        (402, json!({"error":{"code":"insufficient_quota", "message":SENTINEL}})),
        (
            403,
            json!({"error":{"code":"native_insufficient_balance", "message":SENTINEL}}),
        ),
    ] {
        let server = server(ResponseTemplate::new(status).set_body_json(body)).await;
        let error = collect(&provider(&server.uri(), OpenAiApiMode::ChatCompletions))
            .await
            .unwrap_err();
        assert!(matches!(error, ProviderError::Api { status: s, .. } if s == status));
        assert_safe(&format!("{error:?} {error}"));
        assert_one(&server).await;
    }
}

#[tokio::test]
async fn byok_does_not_adopt_the_native_account_balance_classification() {
    for status in [402, 403] {
        let server = server(ResponseTemplate::new(status).set_body_json(json!({
            "error":{"code":"native_insufficient_balance", "message":"BYOK provider error"}
        })))
        .await;
        let provider = OpenAIProvider::new("byok-key", &server.uri(), ProviderCompat::openai_defaults());
        let error = collect(&provider).await.unwrap_err();
        assert!(matches!(error, ProviderError::Api { status: s, .. } if s == status));
        assert_one(&server).await;
    }
}

#[tokio::test]
async fn managed_redirect_never_reaches_target() {
    let target = server(ResponseTemplate::new(200)).await;
    let origin = server(ResponseTemplate::new(307).insert_header("location", target.uri())).await;
    let result = collect(&provider(&origin.uri(), OpenAiApiMode::ChatCompletions)).await;
    assert_one(&origin).await;
    assert!(target.received_requests().await.unwrap().is_empty());
    assert!(matches!(result, Err(ProviderError::Api { status: 307, .. })));
}

#[tokio::test]
async fn managed_empty_malformed_partial_and_in_stream_errors_are_not_replayed() {
    for mode in [OpenAiApiMode::ChatCompletions, OpenAiApiMode::Responses] {
        let partial = match mode {
            OpenAiApiMode::ChatCompletions => json!({"choices":[{"delta":{"content":"partial"}}]}),
            OpenAiApiMode::Responses => json!({"type":"response.output_text.delta", "delta":"partial"}),
        };
        let error = match mode {
            OpenAiApiMode::ChatCompletions => json!({"error":{"code":503,"message":SENTINEL}}),
            OpenAiApiMode::Responses => json!({"type":"error", "error":{"message":SENTINEL}}),
        };
        for body in [
            String::new(),
            format!("data: {SENTINEL}\n\n"),
            sse(&[partial]),
            sse(&[error]),
        ] {
            let server = server(ResponseTemplate::new(200).set_body_raw(body, "text/event-stream")).await;
            let events = timeout(DEADLINE, collect(&provider(&server.uri(), mode)))
                .await
                .expect("managed stream failures must not enter retry backoff")
                .unwrap();
            assert_one(&server).await;
            assert!(events.iter().any(|e| matches!(e, LlmEvent::Error(_))), "{events:?}");
            assert!(!events.iter().any(|e| matches!(e, LlmEvent::Done { .. })));
            assert_safe(&format!("{events:?}"));
        }
    }
}

#[tokio::test]
async fn managed_json_errors_are_safe_in_debug_and_display() {
    for body in [
        json!({"error":{"code":401,"message":SENTINEL}}).to_string(),
        json!({"error":{"code":"native_insufficient_balance","status":402,"message":SENTINEL}}).to_string(),
        json!({"error":SENTINEL}).to_string(),
    ] {
        let server = server(ResponseTemplate::new(200).set_body_raw(body, "application/json")).await;
        let result = timeout(
            DEADLINE,
            collect(&provider(&server.uri(), OpenAiApiMode::ChatCompletions)),
        )
        .await
        .unwrap();
        let error = result.unwrap_err();
        assert!(!matches!(error, ProviderError::ManagedInsufficientBalance));
        assert_safe(&format!("{error:?} {error}"));
        assert_one(&server).await;
    }
}

#[tokio::test]
async fn managed_chat_preserves_tools_usage_and_finish_reason_at_clean_eof() {
    for sentinel in [false, true] {
        let mut body = sse(&[
            json!({"choices":[{"delta":{"content":"Hello"}}]}),
            json!({"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"read","arguments":"{\"path\":\"a.txt\"}"}}]}}]}),
            json!({"choices":[{"delta":{},"finish_reason":"tool_calls"}]}),
            json!({"choices":[],"usage":{"prompt_tokens":30,"completion_tokens":12,"prompt_tokens_details":{"cached_tokens":20}}}),
        ]);
        if sentinel {
            body.push_str("data: [DONE]\n\n");
        }
        let server = server(ResponseTemplate::new(200).set_body_raw(body, "text/event-stream")).await;
        let events = collect(&provider(&server.uri(), OpenAiApiMode::ChatCompletions))
            .await
            .unwrap();
        assert!(matches!(&events[0], LlmEvent::TextDelta(s) if s == "Hello"));
        assert!(matches!(&events[1], LlmEvent::ToolUse { id, name, input, .. }
            if id == "call_1" && name == "read" && input["path"] == "a.txt"));
        assert!(
            matches!(&events[2], LlmEvent::Done { stop_reason: StopReason::ToolUse, usage }
            if usage.input_tokens == 30 && usage.output_tokens == 12 && usage.cache_read_tokens == 20)
        );
        assert_eq!(events.len(), 3);
        let received = server.received_requests().await.unwrap();
        assert_eq!(received.len(), 1);
        assert_eq!(received[0].url.path(), "/v1/chat/completions");
        assert_eq!(received[0].headers["authorization"], "Bearer synthetic-credential");
        let body: Value = received[0].body_json().unwrap();
        assert_eq!(body["tools"][0]["function"]["name"], "read");
    }
}

#[tokio::test]
async fn managed_responses_preserves_typed_items_tools_and_usage() {
    let item =
        json!({"id":"fc_1","type":"function_call","call_id":"call_1","name":"read","arguments":"{\"path\":\"a.txt\"}"});
    let body = sse(&[
        json!({"type":"response.output_text.delta","delta":"Hello"}),
        json!({"type":"response.output_item.done","item":item.clone()}),
        json!({"type":"response.completed","response":{"output":[item],"usage":{"input_tokens":30,"output_tokens":12,"input_tokens_details":{"cached_tokens":20}}}}),
    ]);
    let server = server(ResponseTemplate::new(200).set_body_raw(body, "text/event-stream")).await;
    let events = collect(&provider(&server.uri(), OpenAiApiMode::Responses))
        .await
        .unwrap();
    assert!(matches!(&events[0], LlmEvent::TextDelta(s) if s == "Hello"));
    assert!(matches!(&events[1], LlmEvent::ToolUse { id, name, input, .. }
        if id == "call_1" && name == "read" && input["path"] == "a.txt"));
    assert!(
        matches!(&events[2], LlmEvent::Done { stop_reason: StopReason::ToolUse, usage }
        if usage.input_tokens == 30 && usage.output_tokens == 12 && usage.cache_read_tokens == 20)
    );
    assert_eq!(events.len(), 3);
    let received = server.received_requests().await.unwrap();
    assert_eq!(received.len(), 1);
    assert_eq!(received[0].url.path(), "/v1/responses");
    let body: Value = received[0].body_json().unwrap();
    assert_eq!(body["tools"][0]["type"], "function");
    assert!(body.get("messages").is_none());
}

// Raw TCP lets the fixture prove that the client actually closes the socket,
// including when no additional SSE chunk ever arrives.
async fn read_request(socket: &mut tokio::net::TcpStream) {
    let mut bytes = vec![];
    let mut buf = [0u8; 4096];
    loop {
        let n = socket.read(&mut buf).await.unwrap();
        assert!(n > 0);
        bytes.extend_from_slice(&buf[..n]);
        if let Some(end) = bytes.windows(4).position(|w| w == b"\r\n\r\n") {
            let headers = String::from_utf8_lossy(&bytes[..end]).to_lowercase();
            let size: usize = headers
                .lines()
                .find_map(|line| line.strip_prefix("content-length: "))
                .unwrap()
                .parse()
                .unwrap();
            if bytes.len() >= end + 4 + size {
                return;
            }
        }
    }
}

async fn silent_server(status: u16, content_type: &str) -> (String, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let root = format!("http://{}", listener.local_addr().unwrap());
    let response =
        format!("HTTP/1.1 {status} Test\r\ncontent-type: {content_type}\r\ncontent-length: 999999999\r\n\r\n");
    let task = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        read_request(&mut socket).await;
        let mut buf = [0u8; 4096];
        socket.write_all(response.as_bytes()).await.unwrap();
        match timeout(DEADLINE, socket.read(&mut buf))
            .await
            .expect("server must observe prompt client disconnect")
        {
            Ok(0) | Err(_) => {}
            Ok(n) => panic!("unexpected {n} bytes after request"),
        }
        assert!(
            timeout(Duration::from_millis(150), listener.accept()).await.is_err(),
            "request replayed"
        );
    });
    (root, task)
}

#[tokio::test]
async fn managed_consumer_drop_disconnects_silent_upstream() {
    for mode in [OpenAiApiMode::ChatCompletions, OpenAiApiMode::Responses] {
        let (root, observed_disconnect) = silent_server(200, "text/event-stream").await;
        let provider = provider(&root, mode);
        let receiver = provider.stream(&request()).await.unwrap();
        drop(receiver);
        observed_disconnect.await.unwrap();
    }
}

#[tokio::test]
async fn managed_non_success_body_is_discarded_without_reading() {
    let (root, observed_disconnect) = silent_server(400, "application/json").await;
    let result = timeout(DEADLINE, collect(&provider(&root, OpenAiApiMode::ChatCompletions)))
        .await
        .unwrap();
    assert!(matches!(result, Err(ProviderError::Api { status: 400, .. })));
    observed_disconnect.await.unwrap();
}

#[tokio::test]
async fn managed_partial_socket_failure_is_not_replayed() {
    for mode in [OpenAiApiMode::ChatCompletions, OpenAiApiMode::Responses] {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let root = format!("http://{}", listener.local_addr().unwrap());
        let partial = match mode {
            OpenAiApiMode::ChatCompletions => json!({"choices":[{"delta":{"content":"partial"}}]}),
            OpenAiApiMode::Responses => json!({"type":"response.output_text.delta","delta":"partial"}),
        };
        let task = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            read_request(&mut socket).await;
            let body = sse(&[partial]);
            socket
                .write_all(
                    format!(
                        "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ncontent-length: 999999\r\n\r\n{body}"
                    )
                    .as_bytes(),
                )
                .await
                .unwrap();
            // Ensure the visible delta reaches the client before truncating HTTP.
            tokio::time::sleep(Duration::from_millis(30)).await;
            drop(socket);
            assert!(
                timeout(Duration::from_millis(400), listener.accept()).await.is_err(),
                "request replayed"
            );
        });
        let events = timeout(DEADLINE, collect(&provider(&root, mode)))
            .await
            .unwrap()
            .unwrap();
        assert!(matches!(&events[0], LlmEvent::TextDelta(s) if s == "partial"));
        assert!(matches!(events.last(), Some(LlmEvent::Error(_))));
        assert_safe(&format!("{events:?}"));
        task.await.unwrap();
    }
}

#[tokio::test]
async fn managed_connection_error_values_omit_url() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let root = format!("http://{}", listener.local_addr().unwrap());
    let requests = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        read_request(&mut socket).await;
        drop(socket);
        assert!(timeout(Duration::from_secs(1), listener.accept()).await.is_err());
    });
    let error = timeout(
        Duration::from_secs(22),
        collect(&provider(&root, OpenAiApiMode::ChatCompletions)),
    )
    .await
    .expect("bounded connection failure")
    .unwrap_err();
    assert!(matches!(error, ProviderError::Connection(_)));
    assert_safe(&format!("{error:?} {error}"));
    requests.await.unwrap();
}

#[tokio::test]
async fn managed_retries_tls_handshake_failures_without_sending_model_http() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let root = format!("https://{}", listener.local_addr().unwrap());
    let handshakes = tokio::spawn(async move {
        for _ in 0..6 {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut record_type = [0];
            socket.read_exact(&mut record_type).await.unwrap();
            assert_eq!(record_type, [22], "expected a TLS handshake, before any HTTP request");
            socket
                .write_all(b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\n\r\n")
                .await
                .unwrap();
        }
    });
    let error = timeout(
        Duration::from_secs(22),
        collect(&provider(&root, OpenAiApiMode::Responses)),
    )
    .await
    .unwrap()
    .unwrap_err();
    assert!(matches!(error, ProviderError::Connection(_)));
    timeout(DEADLINE, handshakes).await.unwrap().unwrap();
}

#[tokio::test]
async fn managed_cancel_before_reading_the_response_deletes_the_original_stream() {
    let server = server(
        ResponseTemplate::new(200)
            .insert_header("x-openh3-stream-resume", "resume_ABCDEFGHIJKLMNOPQRSTUVWXYZ")
            .set_body_raw("", "text/event-stream"),
    )
    .await;
    let provider = provider(&server.uri(), OpenAiApiMode::Responses);
    drop(provider.stream(&request()).await.unwrap());
    timeout(DEADLINE, async {
        loop {
            let calls = server.received_requests().await.unwrap();
            if calls.iter().any(|call| call.method.as_str() == "DELETE") {
                assert_eq!(calls.iter().filter(|call| call.method.as_str() == "POST").count(), 1);
                let cancel = calls.iter().find(|call| call.method.as_str() == "DELETE").unwrap();
                assert_eq!(
                    cancel.url.path(),
                    "/v1/openh3/streams/resume_ABCDEFGHIJKLMNOPQRSTUVWXYZ"
                );
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn managed_responses_reconnects_at_the_exact_byte_offset() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let root = format!("http://{}/hhaiapi", listener.local_addr().unwrap());
    let server = tokio::spawn(async move {
        let (mut initial, _) = listener.accept().await.unwrap();
        read_request(&mut initial).await;
        let id = "resume_ABCDEFGHIJKLMNOPQRSTUVWXYZ";
        let prefix = "data: {\"type\":\"response.output_text.delta\",\"delta\":\"first\"}\n\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"sec";
        initial.write_all(format!(
            "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\nx-openh3-stream-resume: {id}\r\ncontent-length: 999999\r\n\r\n{prefix}"
        ).as_bytes()).await.unwrap();
        tokio::time::sleep(Duration::from_millis(30)).await;
        drop(initial);

        let (mut resumed, _) = listener.accept().await.unwrap();
        let mut headers = Vec::new();
        while !headers.ends_with(b"\r\n\r\n") {
            headers.push(resumed.read_u8().await.unwrap());
        }
        let headers = String::from_utf8(headers).unwrap().to_ascii_lowercase();
        assert!(headers.starts_with(&format!(
            "get /hhaiapi/v1/openh3/streams/{} http/",
            id.to_ascii_lowercase()
        )));
        assert!(headers.contains(&format!("\r\nx-openh3-stream-offset: {}\r\n", prefix.len())));
        assert!(headers.contains("\r\nauthorization: bearer synthetic-credential\r\n"));
        let rest = format!(
            "ond\"}}\n\n{}",
            sse(&[json!({"type":"response.completed","response":{"output":[]}})])
        );
        resumed.write_all(format!(
            "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\nx-openh3-stream-offset: {}\r\ncontent-length: {}\r\n\r\n{rest}",
            prefix.len(), rest.len(),
        ).as_bytes()).await.unwrap();
    });
    let events = timeout(DEADLINE, collect(&provider(&root, OpenAiApiMode::Responses)))
        .await
        .unwrap()
        .unwrap();
    assert!(
        matches!(events.as_slice(), [LlmEvent::TextDelta(a), LlmEvent::TextDelta(b), LlmEvent::Done { .. }] if a == "first" && b == "second")
    );
    timeout(DEADLINE, server).await.unwrap().unwrap();
}

#[tokio::test]
async fn managed_chat_limits_reconnections_and_never_replays_the_post() {
    struct StreamReplies(Mutex<usize>);
    impl Respond for StreamReplies {
        fn respond(&self, request: &Request) -> ResponseTemplate {
            if request.method.as_str() == "DELETE" {
                return ResponseTemplate::new(204);
            }
            if request.method.as_str() == "POST" {
                return ResponseTemplate::new(200)
                    .insert_header("x-openh3-stream-resume", "resume_ABCDEFGHIJKLMNOPQRSTUVWXYZ")
                    .set_body_raw(
                        "data: {\"choices\":[{\"delta\":{\"content\":\"first\"}}]}\n\n",
                        "text/event-stream",
                    );
            }
            let mut reconnects = self.0.lock().unwrap();
            *reconnects += 1;
            let offset = request.headers["x-openh3-stream-offset"].to_str().unwrap();
            ResponseTemplate::new(200)
                .insert_header("x-openh3-stream-offset", offset)
                .set_body_raw(
                    "data: {\"choices\":[{\"delta\":{\"content\":\"continued\"}}]}\n\n",
                    "text/event-stream",
                )
        }
    }
    let server = MockServer::start().await;
    Mock::given(wiremock::matchers::any())
        .respond_with(StreamReplies(Mutex::new(0)))
        .mount(&server)
        .await;
    let events = timeout(
        Duration::from_secs(12),
        collect(&provider(&server.uri(), OpenAiApiMode::ChatCompletions)),
    )
    .await
    .unwrap()
    .unwrap();
    assert!(matches!(events.first(), Some(LlmEvent::TextDelta(text)) if text == "first"));
    assert_eq!(
        events
            .iter()
            .filter(|event| matches!(event, LlmEvent::TextDelta(_)))
            .count(),
        6
    );
    assert!(matches!(events.last(), Some(LlmEvent::Error(_))));
    let calls = server.received_requests().await.unwrap();
    assert_eq!(calls.iter().filter(|call| call.method.as_str() == "POST").count(), 1);
    assert_eq!(calls.iter().filter(|call| call.method.as_str() == "GET").count(), 5);
}

#[tokio::test]
async fn managed_lost_headers_after_post_are_not_proof_that_inference_was_rejected() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let root = format!("http://{}", listener.local_addr().unwrap());
    let observed_requests = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        read_request(&mut socket).await;
        drop(socket);
        assert!(timeout(Duration::from_secs(1), listener.accept()).await.is_err());
    });
    let error = timeout(DEADLINE, collect(&provider(&root, OpenAiApiMode::Responses)))
        .await
        .unwrap()
        .unwrap_err();
    assert!(matches!(error, ProviderError::Connection(ref text) if text == "Managed transport failure"));
    assert_safe(&format!("{error:?} {error}"));
    observed_requests.await.unwrap();
}

#[tokio::test]
async fn dropping_initial_request_future_disconnects_before_headers() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let root = format!("http://{}", listener.local_addr().unwrap());
    let (arrived, received) = tokio::sync::oneshot::channel();
    let observed_disconnect = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        read_request(&mut socket).await;
        arrived.send(()).unwrap();
        let mut buf = [0u8; 1];
        assert!(matches!(
            timeout(DEADLINE, socket.read(&mut buf)).await.unwrap(),
            Ok(0) | Err(_)
        ));
        assert!(timeout(Duration::from_millis(150), listener.accept()).await.is_err());
    });
    let provider = provider(&root, OpenAiApiMode::ChatCompletions);
    let request = request();
    let mut future = Box::pin(provider.stream(&request));
    tokio::select! {
        _ = &mut future => panic!("server has not sent headers"),
        _ = received => {}
    }
    drop(future);
    observed_disconnect.await.unwrap();
}

#[tokio::test]
async fn managed_done_without_finish_reason_does_not_invent_terminal_event() {
    let server = server(ResponseTemplate::new(200).set_body_raw("data: [DONE]\n\n", "text/event-stream")).await;
    let events = collect(&provider(&server.uri(), OpenAiApiMode::ChatCompletions))
        .await
        .unwrap();
    assert!(matches!(events.as_slice(), [LlmEvent::Error(detail)] if detail.ends_with("kind=invalid")));
    assert_one(&server).await;
}

#[derive(Clone)]
struct Logs(Arc<Mutex<Vec<u8>>>);
impl std::io::Write for Logs {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(bytes);
        Ok(bytes.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

#[tokio::test]
async fn managed_debug_logs_and_parser_errors_omit_upstream_text() {
    let logs = Logs(Arc::new(Mutex::new(vec![])));
    let writer = logs.clone();
    let subscriber = tracing_subscriber::fmt()
        .with_max_level(tracing::Level::DEBUG)
        .with_ansi(false)
        .with_writer(move || writer.clone())
        .finish();
    let _guard = tracing::subscriber::set_default(subscriber);
    let http = scripted_server(vec![
        ResponseTemplate::new(503).set_body_string(SENTINEL),
        ResponseTemplate::new(401).set_body_string(SENTINEL),
    ])
    .await;
    let error = timeout(
        DEADLINE,
        collect(&provider(&http.uri(), OpenAiApiMode::ChatCompletions)),
    )
    .await
    .unwrap()
    .unwrap_err();
    assert_safe(&format!("{error:?} {error}"));
    assert_eq!(http.received_requests().await.unwrap().len(), 2);
    for mode in [OpenAiApiMode::ChatCompletions, OpenAiApiMode::Responses] {
        let errors = match mode {
            OpenAiApiMode::ChatCompletions => vec![json!({"error":{"code":503,"message":SENTINEL}})],
            OpenAiApiMode::Responses => vec![
                json!({"type":"error","error":{"message":SENTINEL}}),
                json!({"type":"response.failed","response":{"error":{"message":SENTINEL}}}),
                json!({"type":"response.incomplete","response":{"incomplete_details":{"reason":SENTINEL}}}),
            ],
        };
        for error in errors {
            let body = format!("event: {SENTINEL}\ndata: {error}\n\n");
            let server = server(
                ResponseTemplate::new(200)
                    .insert_header("x-request-id", SENTINEL)
                    .set_body_raw(body, "text/event-stream"),
            )
            .await;
            let events = timeout(DEADLINE, collect(&provider(&server.uri(), mode)))
                .await
                .unwrap()
                .unwrap();
            assert!(events.iter().any(|e| matches!(e, LlmEvent::Error(_))));
            assert_safe(&format!("{events:?}"));
            assert_one(&server).await;
        }
    }
    let text = String::from_utf8(logs.0.lock().unwrap().clone()).unwrap();
    assert!(
        text.contains("provider stream response shape"),
        "must capture actual provider diagnostics: {text}"
    );
    assert!(!text.contains(SENTINEL), "upstream text leaked to DEBUG logs: {text}");
}
