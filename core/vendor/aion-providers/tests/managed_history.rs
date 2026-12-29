//! Managed history through the real provider with a synthetic loopback gateway.
use aion_config::compat::{OpenAiApiMode, ProviderCompat};
use aion_providers::openai::OpenAIProvider;
use aion_providers::{LlmProvider, ProviderError, validate_managed_history};
use aion_types::llm::LlmRequest;
use aion_types::message::{ContentBlock, ImageInputCapability, ImageUrl, Message, Role};
use aion_types::tool::ToolDef;
use serde_json::{Value, json};
use wiremock::matchers::method;
use wiremock::{Mock, MockServer, ResponseTemplate};

use OpenAiApiMode::{ChatCompletions, Responses};

fn text(value: &str) -> ContentBlock {
    ContentBlock::Text { text: value.into() }
}

fn call(id: &str) -> ContentBlock {
    ContentBlock::ToolUse {
        id: id.into(),
        name: "read".into(),
        input: json!({"path": id}),
        extra: None,
    }
}

fn output(id: &str, value: &str, is_error: bool) -> ContentBlock {
    ContentBlock::ToolResult {
        tool_use_id: id.into(),
        content: value.into(),
        is_error,
    }
}

fn request(messages: Vec<Message>) -> LlmRequest {
    LlmRequest {
        model: "opaque-model".into(),
        system: "initial".into(),
        tools: vec![ToolDef {
            name: "read".into(),
            description: "Read a file".into(),
            input_schema: json!({"type":"object","properties":{"path":{"type":"string"}},"required":["path"]}),
            deferred: false,
        }],
        messages,
        max_tokens: Some(64),
        thinking: None,
        reasoning_effort: None,
    }
}

async fn gateway(mode: OpenAiApiMode) -> MockServer {
    let server = MockServer::start().await;
    let body = match mode {
        ChatCompletions => {
            "data: {\"choices\":[{\"delta\":{\"content\":\"ok\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n"
        }
        Responses => {
            "data: {\"type\":\"response.output_text.delta\",\"delta\":\"ok\"}\n\ndata: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\",\"output\":[]}}\n\n"
        }
    };
    Mock::given(method("POST"))
        .respond_with(ResponseTemplate::new(200).set_body_raw(body, "text/event-stream"))
        .mount(&server)
        .await;
    server
}

fn provider(server: &MockServer, mode: OpenAiApiMode) -> OpenAIProvider {
    OpenAIProvider::new_managed("fixture", &server.uri(), mode, ProviderCompat::openai_defaults()).unwrap()
}

async fn sent(req: &LlmRequest, mode: OpenAiApiMode) -> Value {
    sent_with_compat(req, mode, ProviderCompat::openai_defaults()).await
}

async fn sent_with_compat(req: &LlmRequest, mode: OpenAiApiMode, compat: ProviderCompat) -> Value {
    let server = gateway(mode).await;
    let before = serde_json::to_value(&req.messages).unwrap();
    let provider = OpenAIProvider::new_managed("fixture", &server.uri(), mode, compat).unwrap();
    let mut stream = provider.stream(req).await.unwrap();
    while stream.recv().await.is_some() {}
    assert_eq!(serde_json::to_value(&req.messages).unwrap(), before);
    let calls = server.received_requests().await.unwrap();
    assert_eq!(calls.len(), 1);
    let path = match mode {
        Responses => "/v1/responses",
        ChatCompletions => "/v1/chat/completions",
    };
    assert_eq!(calls[0].url.path(), path);
    calls[0].body_json().unwrap()
}

const PNG: &str = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const GIF: &str = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==";

fn image(uri: &str) -> ContentBlock {
    ContentBlock::Image {
        image_url: ImageUrl { url: uri.into() },
    }
}

fn native(item: Value) -> ContentBlock {
    ContentBlock::ProviderItem {
        provider: "openai_responses".into(),
        item,
    }
}

#[tokio::test]
async fn managed_media_preserves_order_and_changes_only_wire_format_across_modes() {
    let req = request(vec![Message::new(
        Role::User,
        vec![
            text("before"),
            native(json!({"type":"input_audio","audio_url":"data:audio/wav;base64,UklGRg==","extra":"PRIVATE-FIELD"})),
            image(PNG),
            text("after"),
            native(
                json!({"type":"input_file","filename":"report.pdf","file_data":"data:application/pdf;base64,JVBERg=="}),
            ),
            native(json!({"type":"input_audio","input_audio":{"data":"SUQz","format":"mp3"}})),
        ],
    )]);
    let compat = with_images(Some(ImageInputCapability::Supported));
    let chat = sent_with_compat(&req, ChatCompletions, compat.clone()).await;
    assert_eq!(
        chat["messages"][1]["content"],
        json!([
            {"type":"text","text":"before"},
            {"type":"input_audio","input_audio":{"data":"UklGRg==","format":"wav"}},
            {"type":"image_url","image_url":{"url":PNG}},
            {"type":"text","text":"after"},
            {"type":"file","file":{"filename":"report.pdf","file_data":"data:application/pdf;base64,JVBERg=="}},
            {"type":"input_audio","input_audio":{"data":"SUQz","format":"mp3"}}
        ])
    );
    let responses = sent_with_compat(&req, Responses, compat).await;
    assert_eq!(
        responses["input"][0]["content"],
        json!([
            {"type":"input_text","text":"before"},
            {"type":"input_audio","audio_url":"data:audio/wav;base64,UklGRg=="},
            {"type":"input_image","image_url":PNG},
            {"type":"input_text","text":"after"},
            {"type":"input_file","filename":"report.pdf","file_data":"data:application/pdf;base64,JVBERg=="},
            {"type":"input_audio","audio_url":"data:audio/mpeg;base64,SUQz"}
        ])
    );
}

#[tokio::test]
async fn saved_media_references_are_accepted_only_before_materialization_and_bad_media_never_leaks() {
    for mode in [ChatCompletions, Responses] {
        let server = gateway(mode).await;
        let provider = provider(&server, mode);
        let local = ContentBlock::ProviderItem {
            provider: "openh3_managed_media_reference".into(),
            item: json!({"type":"audio_reference","path":"PRIVATE-PATH.wav"}),
        };
        let saved = request(vec![Message::new(Role::User, vec![local])]);
        validate_managed_history(&saved.messages, mode).unwrap();
        assert!(matches!(
            provider.stream(&saved).await,
            Err(ProviderError::ManagedHistoryIncompatible)
        ));
        for item in [
            json!({"type":"input_audio","audio_url":"https://invalid.example/PRIVATE-URL"}),
            json!({"type":"input_audio","input_audio":{"format":"wav","data":"PRIVATE-BAD"}}),
            json!({"type":"input_file","filename":"PRIVATE-DIR/a.pdf","file_data":"data:application/pdf;base64,AA=="}),
            json!({"type":"input_video_reference","execution":"client","video_id":""}),
            json!({"type":"input_file","filename":"a.pdf","file_data":"data:application/pdf;base64,"}),
        ] {
            let req = request(vec![Message::new(
                Role::User,
                vec![text("PRIVATE-PROMPT"), native(item)],
            )]);
            assert!(matches!(
                validate_managed_history(&req.messages, mode),
                Err(ProviderError::ManagedHistoryIncompatible)
            ));
            let err = provider.stream(&req).await.unwrap_err();
            assert!(matches!(err, ProviderError::ManagedHistoryIncompatible));
            assert!(!format!("{err:?} {err}").contains("PRIVATE-"));
        }
        assert!(server.received_requests().await.unwrap().is_empty());
    }
}

#[test]
fn saved_references_need_a_protocol_that_can_represent_the_attachment() {
    for (kind, path, supports_chat) in [
        ("image_reference", "image.png", true),
        ("audio_reference", "sound.MP3", true),
        ("audio_reference", "sound.ogg", false),
        ("file_reference", "report.PDF", true),
        ("file_reference", "notes.docx", false),
        ("video_reference", "clip.mp4", false),
    ] {
        let messages = vec![Message::new(
            Role::User,
            vec![ContentBlock::ProviderItem {
                provider: "openh3_managed_media_reference".into(),
                item: json!({"type":kind,"path":path}),
            }],
        )];
        validate_managed_history(&messages, Responses).unwrap();
        let chat = validate_managed_history(&messages, ChatCompletions);
        if supports_chat {
            chat.unwrap();
        } else {
            assert!(matches!(chat, Err(ProviderError::ManagedHistoryIncompatible)));
        }
    }
}

fn video_exchange() -> Vec<Value> {
    let metadata = json!({"type":"video_metadata_call","video_id":"v","call_id":"m","id":"metadata"});
    let read = json!({
        "type":"video_read_call","execution":"client","id":"read","video_id":"v","call_id":"r",
        "status":"completed","start_seconds":0,"end_seconds":1,"modalities":["frames","audio"],
        "frames":{"fps":1,"size":{"width":160,"height":90},"crop":{"x":0,"y":0,"width":320,"height":180}},
        "compression":0.05
    });
    let metadata_output = json!({
        "type":"video_metadata_call_output","execution":"client","call_id":"m",
        "output":{"duration_seconds":1,"width":320,"height":180,"source_fps":24,"has_audio":true}
    });
    let read_output = json!({
        "type":"video_read_call_output","execution":"client","call_id":"r","status":"completed",
        "output":{"frames":[{"timestamp_seconds":0,"image_url":PNG}],
                  "audio":{"start_seconds":0,"audio_url":"data:audio/wav;base64,UklGRg=="}}
    });
    vec![metadata, read, metadata_output, read_output]
}

fn video_request(items: Vec<Value>) -> LlmRequest {
    let mut req = request(vec![
        Message::new(
            Role::User,
            vec![native(json!({
                "type":"input_video_reference","execution":"client","video_id":"v"
            }))],
        ),
        Message::new(Role::Assistant, items.into_iter().map(native).collect()),
    ]);
    req.tools[0].name = "video_read".into();
    req
}

#[tokio::test]
async fn native_video_history_projects_only_client_protocol_fields_including_nested_media() {
    let expected = video_exchange();
    let mut legacy = expected.clone();
    for item in &mut legacy {
        item["trace"] = json!("PRIVATE-TRACE");
    }
    legacy[1]["frames"]["size"]["extra"] = json!("PRIVATE-SIZE");
    legacy[1]["frames"]["crop"]["note"] = json!("PRIVATE-CROP");
    legacy[2]["output"]["local_path"] = json!("PRIVATE-PATH");
    legacy[3]["output"]["frames"][0]["extra"] = json!("PRIVATE-FRAME");
    legacy[3]["output"]["audio"]["extra"] = json!("PRIVATE-AUDIO");
    let req = video_request(legacy);
    let body = sent(&req, Responses).await;
    assert_eq!(&body["input"].as_array().unwrap()[1..], expected);
}

#[tokio::test]
async fn audio_only_video_read_replays_without_frame_parameters_or_compression() {
    let mut exchange = video_exchange();
    exchange[1]["modalities"] = json!(["audio"]);
    exchange[1].as_object_mut().unwrap().remove("frames");
    exchange[1].as_object_mut().unwrap().remove("compression");
    exchange[3]["output"].as_object_mut().unwrap().remove("frames");
    let req = video_request(exchange.clone());
    validate_managed_history(&req.messages, Responses).unwrap();
    let body = sent(&req, Responses).await;
    assert_eq!(&body["input"].as_array().unwrap()[1..], exchange);
}

#[tokio::test]
async fn malformed_video_replay_stops_before_http() {
    let server = gateway(Responses).await;
    let provider = provider(&server, Responses);
    for (index, key, value) in [
        (1, "id", Value::Null),
        (1, "id", json!(" ")),
        (1, "call_id", json!("")),
        (1, "video_id", json!(" ")),
        (1, "status", Value::Null),
        (1, "status", json!("incomplete")),
        (1, "execution", Value::Null),
        (1, "execution", json!("server")),
        (1, "start_seconds", json!(-1)),
        (1, "start_seconds", json!("0")),
        (1, "end_seconds", Value::Null),
        (1, "end_seconds", json!(0)),
        (1, "start_seconds", json!(2)),
        (1, "modalities", Value::Null),
        (1, "modalities", json!([])),
        (1, "modalities", json!(["audio", "other"])),
        (1, "modalities", json!(["frames", {"token":"PRIVATE-FIELD"}])),
        (1, "frames", Value::Null),
        (1, "frames", json!({"fps":0,"size":{"width":160,"height":90}})),
        (1, "frames", json!({"fps":1,"size":{"width":0,"height":90}})),
        (1, "frames", json!({"fps":1,"size":{"width":160}})),
        (1, "compression", json!(-0.01)),
        (1, "compression", json!(1.01)),
        (1, "compression", json!("0")),
        (3, "status", json!("incomplete")),
        (
            3,
            "output",
            json!({"frames":[{"timestamp_seconds":0,"image_url":"PRIVATE-LOCAL-PATH"}]}),
        ),
        (
            3,
            "output",
            json!({"audio":{"start_seconds":0,"audio_url":"https://invalid.example/PRIVATE-URL"}}),
        ),
        (3, "output", json!({"frames":[]})),
        (3, "output", json!({"extra":"PRIVATE-EXTENSION"})),
    ] {
        let mut exchange = video_exchange();
        exchange[index][key] = value;
        let req = video_request(exchange);
        assert!(
            matches!(
                validate_managed_history(&req.messages, Responses),
                Err(ProviderError::ManagedHistoryIncompatible)
            ),
            "accepted invalid {key} on video item {index}"
        );
        let error = provider.stream(&req).await.unwrap_err();
        assert!(matches!(error, ProviderError::ManagedHistoryIncompatible));
        assert!(!format!("{error:?} {error}").contains("PRIVATE-"));
    }
    assert!(server.received_requests().await.unwrap().is_empty());
}

#[tokio::test]
async fn native_video_replay_needs_the_reference_and_matching_outputs_in_the_same_round() {
    let user = Message::new(
        Role::User,
        vec![native(
            json!({"type":"input_video_reference","execution":"client","video_id":"v"}),
        )],
    );
    let call = native(json!({"type":"video_metadata_call","video_id":"v","call_id":"m"}));
    let output =
        native(json!({"type":"video_metadata_call_output","execution":"client","call_id":"m","output":{"width":320}}));
    let round = Message::new(Role::Assistant, vec![call.clone(), output.clone()]);
    let mut req = request(vec![user.clone(), round.clone()]);
    req.tools[0].name = "video_read".into();
    let body = sent(&req, Responses).await;
    assert_eq!(body["tools"], json!([{"type":"video_read","execution":"client"}]));
    assert_eq!(body["input"][0]["content"][0]["video_id"], "v");
    assert_eq!(body["input"][1]["type"], "video_metadata_call");
    assert_eq!(body["input"][2]["output"]["width"], 320);
    let unknown = native(json!({"type":"video_metadata_call","video_id":"unknown","call_id":"m"}));
    let diagnostic =
        native(json!({"type":"video_metadata_call_output","execution":"client","call_id":"m","output":"unavailable"}));
    validate_managed_history(
        &[
            user.clone(),
            Message::new(Role::Assistant, vec![unknown.clone(), diagnostic]),
        ],
        Responses,
    )
    .unwrap();
    assert!(matches!(
        validate_managed_history(&req.messages, ChatCompletions),
        Err(ProviderError::ManagedHistoryIncompatible)
    ));
    for messages in [
        vec![round],
        vec![
            user.clone(),
            Message::new(Role::Assistant, vec![unknown, output.clone()]),
        ],
        vec![user.clone(), Message::new(Role::Assistant, vec![call.clone()])],
        vec![user.clone(), Message::new(Role::Assistant, vec![output.clone()])],
        vec![
            user.clone(),
            Message::new(Role::Assistant, vec![call.clone(), output.clone(), output]),
        ],
        vec![
            user,
            Message::new(
                Role::Assistant,
                vec![
                    call,
                    native(
                        json!({"type":"video_read_call_output","execution":"client","call_id":"m","output":"wrong kind"}),
                    ),
                ],
            ),
        ],
    ] {
        assert!(matches!(
            validate_managed_history(&messages, Responses),
            Err(ProviderError::ManagedHistoryIncompatible)
        ));
    }
}

fn with_images(capability: Option<ImageInputCapability>) -> ProviderCompat {
    ProviderCompat {
        image_input: capability,
        ..ProviderCompat::openai_defaults()
    }
}

#[tokio::test]
async fn managed_image_grant_preserves_order_and_exact_payload_through_both_protocols() {
    let req = request(vec![
        Message::new(
            Role::User,
            vec![text("before"), image(PNG), text("between"), image(GIF)],
        ),
        Message::new(Role::Assistant, vec![call("A")]),
        Message::new(Role::User, vec![output("A", "saved", false), image(GIF), text("after")]),
    ]);
    let compat = with_images(Some(ImageInputCapability::Supported));
    for mode in [ChatCompletions, Responses] {
        validate_managed_history(&req.messages, mode).expect("valid image history passes structural preflight");
    }
    let chat = sent_with_compat(&req, ChatCompletions, compat.clone()).await;
    assert_eq!(
        chat["messages"][1],
        json!({"role":"user","content":[
            {"type":"text","text":"before"},{"type":"image_url","image_url":{"url":PNG}},
            {"type":"text","text":"between"},{"type":"image_url","image_url":{"url":GIF}}
        ]})
    );
    assert_eq!(
        chat["messages"][3],
        json!({"role":"tool","tool_call_id":"A","content":"saved"})
    );
    assert_eq!(
        chat["messages"][4],
        json!({"role":"user","content":[
            {"type":"image_url","image_url":{"url":GIF}},{"type":"text","text":"after"}
        ]})
    );
    let responses = sent_with_compat(&req, Responses, compat).await;
    assert_eq!(
        responses["input"][0],
        json!({"role":"user","content":[
            {"type":"input_text","text":"before"},{"type":"input_image","image_url":PNG},
            {"type":"input_text","text":"between"},{"type":"input_image","image_url":GIF}
        ]})
    );
    assert_eq!(
        responses["input"][2],
        json!({"type":"function_call_output","call_id":"A","output":"saved"})
    );
    assert_eq!(
        responses["input"][3],
        json!({"role":"user","content":[
            {"type":"input_image","image_url":GIF},{"type":"input_text","text":"after"}
        ]})
    );
}

#[tokio::test]
async fn managed_image_missing_or_denied_grant_stops_current_and_historical_images_before_http() {
    for mode in [ChatCompletions, Responses] {
        let server = gateway(mode).await;
        for grant in [
            None,
            Some(ImageInputCapability::Unknown),
            Some(ImageInputCapability::Unsupported),
        ] {
            let provider = OpenAIProvider::new_managed("fixture", &server.uri(), mode, with_images(grant)).unwrap();
            let mut req = request(vec![Message::new(Role::User, vec![image(PNG), text("PRIVATE-PROMPT")])]);
            req.model = "explicit-vision-in-model-name-is-not-a-grant".into();
            for historical in [false, true] {
                if historical {
                    req.messages.push(Message::new(Role::Assistant, vec![text("answer")]));
                    req.messages.push(Message::new(Role::User, vec![text("follow-up")]));
                }
                let before = serde_json::to_value(&req.messages).unwrap();
                let result = provider.stream(&req).await;
                assert!(
                    server.received_requests().await.unwrap().is_empty(),
                    "{mode:?} {grant:?} {historical}"
                );
                let err = result.unwrap_err();
                assert!(matches!(err, ProviderError::ManagedHistoryIncompatible));
                assert!(!err.is_retryable());
                let message = format!("{err:?} {err}");
                assert!(!message.contains("PRIVATE-") && !message.contains("base64"));
                assert_eq!(serde_json::to_value(&req.messages).unwrap(), before);
            }
        }
    }
}

#[tokio::test]
async fn managed_image_grant_rejects_empty_or_invalid_images_without_text_only_retry() {
    for mode in [ChatCompletions, Responses] {
        let server = gateway(mode).await;
        let provider = OpenAIProvider::new_managed(
            "fixture",
            &server.uri(),
            mode,
            with_images(Some(ImageInputCapability::Supported)),
        )
        .unwrap();
        for invalid in [
            "data:image/png;base64,",
            "data:image/png;base64,PRIVATE-INVALID",
            "data:image/svg+xml;base64,YQ==",
            "https://invalid.example/PRIVATE-URL",
        ] {
            let req = request(vec![Message::new(
                Role::User,
                vec![image(PNG), text("PRIVATE-PROMPT"), image(invalid)],
            )]);
            assert!(matches!(
                validate_managed_history(&req.messages, mode),
                Err(ProviderError::ManagedHistoryIncompatible)
            ));
            let err = provider.stream(&req).await.unwrap_err();
            assert!(matches!(err, ProviderError::ManagedHistoryIncompatible));
            assert!(!format!("{err:?} {err}").contains("PRIVATE-"));
        }
        assert!(server.received_requests().await.unwrap().is_empty());
    }
}

#[tokio::test]
async fn byok_image_compatibility_does_not_require_a_managed_grant() {
    for mode in [ChatCompletions, Responses] {
        let server = gateway(mode).await;
        let mut compat = ProviderCompat::openai_defaults();
        compat.transport.openai_api_mode = Some(mode);
        let provider = OpenAIProvider::new("fixture", &server.uri(), compat);
        let req = request(vec![Message::new(Role::User, vec![text("before"), image(PNG)])]);
        let mut stream = provider.stream(&req).await.unwrap();
        while stream.recv().await.is_some() {}
        let calls = server.received_requests().await.unwrap();
        assert_eq!(calls.len(), 1);
        let body: Value = calls[0].body_json().unwrap();
        match mode {
            ChatCompletions => assert_eq!(body["messages"][1]["content"][1]["image_url"]["url"], PNG),
            Responses => assert_eq!(body["input"][0]["content"][1]["image_url"], PNG),
        }
    }
}

#[tokio::test]
async fn image_policy_tracks_transport_ownership_without_inference_from_the_model_or_endpoint() {
    let server = gateway(Responses).await;
    assert!(provider(&server, Responses).is_managed());
    assert!(
        !OpenAIProvider::new(
            "fixture",
            &server.uri(),
            with_images(Some(ImageInputCapability::Supported))
        )
        .is_managed()
    );
    assert!(server.received_requests().await.unwrap().is_empty());
}

fn transcript() -> LlmRequest {
    request(vec![
        Message::new(Role::User, vec![text("question")]),
        Message::new(Role::System, vec![text("mid-turn rule")]),
        Message::new(
            Role::Assistant,
            vec![
                ContentBlock::Thinking {
                    thinking: "PRIVATE-THOUGHT".into(),
                    signature: None,
                },
                text("preface"),
                call("A"),
                call("B"),
            ],
        ),
        Message::new(Role::Tool, vec![output("B", "permission denied", true)]),
        Message::new(
            Role::User,
            vec![output("A", "successful", false), text("first"), text("second")],
        ),
        Message::new(Role::Assistant, vec![call("A")]),
        Message::new(Role::User, vec![output("A", "next round", false)]),
    ])
}

#[tokio::test]
async fn chat_history_to_responses_preserves_text_parallel_results_and_reused_ids() {
    let body = sent(&transcript(), Responses).await;
    assert_eq!(body["instructions"], "initial");
    assert_eq!(body["tools"][0]["name"], "read");
    assert_eq!(body["tools"][0]["parameters"]["required"], json!(["path"]));
    assert_eq!(body["tools"][0]["strict"], false);
    assert!(!body.to_string().contains("PRIVATE-THOUGHT"));
    let input = body["input"].as_array().unwrap();
    assert_eq!(input[0]["content"][0]["text"], "question");
    assert_eq!(input[1], json!({"role":"system","content":"mid-turn rule"}));
    assert_eq!(input[2], json!({"role":"assistant","content":"preface"}));
    for (index, id) in [(3, "A"), (4, "B"), (8, "A")] {
        assert_eq!(
            input[index],
            json!({"type":"function_call","name":"read","call_id":id,"arguments":json!({"path":id}).to_string()})
        );
    }
    assert_eq!(input[5]["call_id"], "B");
    assert_eq!(
        serde_json::from_str::<Value>(input[5]["output"].as_str().unwrap()).unwrap(),
        json!({"is_error":true,"content":"permission denied"})
    );
    assert_eq!(
        input[6],
        json!({"type":"function_call_output","call_id":"A","output":"successful"})
    );
    assert_eq!(
        input[7],
        json!({"role":"user","content":[{"type":"input_text","text":"first"},{"type":"input_text","text":"second"}]})
    );
    assert_eq!(
        input[9],
        json!({"type":"function_call_output","call_id":"A","output":"next round"})
    );
    assert_eq!(input.len(), 10);
}

#[tokio::test]
async fn responses_history_to_chat_does_not_leak_reasoning_or_provider_metadata() {
    let mut req = transcript();
    let assistant = &mut req.messages[2].content;
    assistant.insert(0, ContentBlock::ProviderItem {
        provider: "openai_responses".into(),
        item: json!({"type":"reasoning","id":"rs1","encrypted_content":"PRIVATE-CIPHER","summary":[{"type":"summary_text","text":"PRIVATE-SUMMARY"}]}),
    });
    let ContentBlock::ToolUse { extra, .. } = &mut assistant[3] else {
        unreachable!()
    };
    *extra = Some(json!({"openai_responses":{"function_call":{
        "type":"function_call","call_id":"A","name":"read","id":"fc_a","status":"completed",
        "arguments":"{\"path\":\"A\"}","extension":"PRIVATE-EXTENSION"
    }}}));
    let body = sent(&req, ChatCompletions).await;
    assert!(!body.to_string().contains("PRIVATE-"));
    assert_eq!(body["tools"][0]["function"]["name"], "read");
    assert_eq!(body["tools"][0]["function"]["parameters"]["required"], json!(["path"]));
    let messages = body["messages"].as_array().unwrap();
    assert_eq!(messages[0], json!({"role":"system","content":"initial"}));
    assert_eq!(messages[1], json!({"role":"user","content":"question"}));
    assert_eq!(messages[2], json!({"role":"system","content":"mid-turn rule"}));
    assert_eq!(messages[3]["content"], "preface");
    for (index, id) in [(0, "A"), (1, "B")] {
        assert_eq!(
            messages[3]["tool_calls"][index],
            json!({"id":id,"type":"function","function":{"name":"read","arguments":json!({"path":id}).to_string()}})
        );
    }
    assert_eq!(messages[4]["tool_call_id"], "B");
    assert_eq!(
        serde_json::from_str::<Value>(messages[4]["content"].as_str().unwrap()).unwrap(),
        json!({"is_error":true,"content":"permission denied"})
    );
    assert_eq!(
        messages[5],
        json!({"role":"tool","tool_call_id":"A","content":"successful"})
    );
    assert_eq!(messages[6], json!({"role":"user","content":"first\nsecond"}));
    assert_eq!(messages[7]["tool_calls"][0]["id"], "A");
    assert_eq!(
        messages[8],
        json!({"role":"tool","tool_call_id":"A","content":"next round"})
    );
    assert_eq!(messages.len(), 9);
}

#[tokio::test]
async fn legacy_reasoning_keeps_its_payload_when_optional_output_metadata_changes_shape() {
    let mut read = call("A");
    let ContentBlock::ToolUse { extra, .. } = &mut read else {
        unreachable!()
    };
    *extra = Some(json!({"openai_responses":{"function_call":{
        "type":"function_call","call_id":"A","name":"read","id":"fc","status":"completed",
        "arguments":"{ \"path\" : \"A\" }","extension":"PRIVATE-EXTRA"
    }}}));
    let req = request(vec![
        Message::new(Role::User, vec![text("first")]),
        Message::new(
            Role::Assistant,
            vec![
                native(json!({
                    "type":"reasoning","id":42,"status":{"value":"PRIVATE-STATUS"},
                    "encrypted_content":"cipher","content":[{"text":"PRIVATE-OUTPUT"}],
                    "summary":[{"type":"summary_text","text":"kept","annotation":"PRIVATE-ANNOTATION"}]
                })),
                read,
            ],
        ),
        Message::new(Role::Tool, vec![output("A", "saved", false)]),
        Message::new(Role::User, vec![text("continue")]),
    ]);
    for (mode, stale) in [(Responses, ChatCompletions), (ChatCompletions, Responses)] {
        validate_managed_history(&req.messages, mode).unwrap();
        let mut compat = ProviderCompat::openai_defaults();
        compat.transport.openai_api_mode = Some(stale);
        compat.messages.strip_patterns = Some(vec!["first".into(), "continue".into()]);
        let body = sent_with_compat(&req, mode, compat).await;
        assert!(!body.to_string().contains("PRIVATE-"));
        if mode == Responses {
            assert_eq!(body["input"][0]["content"][0]["text"], "first");
            assert_eq!(
                body["input"][1],
                json!({
                    "type":"reasoning","encrypted_content":"cipher","summary":[{"type":"summary_text","text":"kept"}]
                })
            );
            assert_eq!(
                body["input"][2],
                json!({
                    "type":"function_call","id":"fc","status":"completed","call_id":"A","name":"read",
                    "arguments":"{\"path\":\"A\"}"
                })
            );
            assert_eq!(
                body["input"][3],
                json!({"type":"function_call_output","call_id":"A","output":"saved"})
            );
            assert_eq!(body["input"][4]["content"][0]["text"], "continue");
        } else {
            assert!(!body.to_string().contains("cipher"));
            assert_eq!(body["messages"][1]["content"], "first");
            assert_eq!(body["messages"][2]["tool_calls"][0]["id"], "A");
            assert_eq!(
                body["messages"][3],
                json!({"role":"tool","tool_call_id":"A","content":"saved"})
            );
            assert_eq!(body["messages"][4]["content"], "continue");
        }
    }
}

#[tokio::test]
async fn malformed_reasoning_payloads_are_never_silently_discarded_on_responses() {
    let server = gateway(Responses).await;
    let provider = provider(&server, Responses);
    for item in [
        json!({"type":"reasoning","encrypted_content":{"text":"PRIVATE-CIPHER"}}),
        json!({"type":"reasoning","summary":[{"type":"summary_text","text":3}]}),
        json!({"type":"reasoning","summary":[{"type":"other","text":"PRIVATE-SUMMARY"}]}),
    ] {
        let req = request(vec![Message::new(Role::Assistant, vec![native(item), text("answer")])]);
        assert!(matches!(
            validate_managed_history(&req.messages, Responses),
            Err(ProviderError::ManagedHistoryIncompatible)
        ));
        let error = provider.stream(&req).await.unwrap_err();
        assert!(matches!(error, ProviderError::ManagedHistoryIncompatible));
        assert!(!format!("{error:?} {error}").contains("PRIVATE-"));
    }
    assert!(server.received_requests().await.unwrap().is_empty());
}

#[tokio::test]
async fn incomplete_history_must_fail_locally_without_silent_repair() {
    for mode in [ChatCompletions, Responses] {
        let server = gateway(mode).await;
        let req = request(vec![Message::new(Role::Assistant, vec![call("PRIVATE-ID")])]);
        let result = provider(&server, mode).stream(&req).await;
        assert!(server.received_requests().await.unwrap().is_empty());
        assert!(result.unwrap_err().to_string().contains("history is incompatible"));
    }
}

#[tokio::test]
async fn preflight_and_submission_reject_ambiguous_or_corrupt_history_without_exposing_it() {
    let assistant = |id| Message::new(Role::Assistant, vec![call(id)]);
    let reply = |id| Message::new(Role::User, vec![output(id, "PRIVATE-OUTPUT", false)]);
    let mut first = assistant("A");
    first.turn_id = Some("first".into());
    let mut second = reply("A");
    second.turn_id = Some("second".into());
    let mut other_reply = reply("B");
    other_reply.turn_id = Some("third".into());
    let mut invalid = vec![
        vec![reply("A")],
        vec![assistant("A"), reply("B")],
        vec![assistant("A"), reply("A"), reply("A")],
        vec![assistant(" "), reply(" ")],
        vec![assistant("A"), assistant("A"), reply("A")],
        vec![
            assistant("A"),
            Message::new(Role::User, vec![text("new question")]),
            reply("A"),
        ],
        vec![
            Message::new(Role::Assistant, vec![call("A"), call("A")]),
            reply("A"),
            reply("A"),
        ],
        vec![first, second.clone()],
        // An old call may lack a turn ID, but its results still cannot cross turns.
        vec![
            Message::new(Role::Assistant, vec![call("A"), call("B")]),
            second,
            other_reply,
        ],
        vec![Message::new(Role::User, vec![call("A")]), reply("A")],
        vec![Message::new(Role::System, vec![output("A", "PRIVATE-OUTPUT", false)])],
        vec![Message::new(
            Role::Assistant,
            vec![ContentBlock::ProviderItem {
                provider: "openai_responses".into(),
                item: json!({"type":"function_call_output","call_id":"A","output":"PRIVATE-OUTPUT"}),
            }],
        )],
    ];
    for (name, input, extra) in [
        ("  ", json!({}), None),
        ("read", json!(["PRIVATE-ARG"]), None),
        (
            "read",
            json!({}),
            Some(json!({"openai_responses":{"function_call":{
                "type":"function_call","call_id":"A","name":"read","arguments":"{}","status":"incomplete"
            }}})),
        ),
        (
            "read",
            json!({}),
            Some(json!({"openai_responses":{"function_call":{
                "type":"function_call","call_id":"different","name":"read","arguments":"{}"
            }}})),
        ),
        (
            "read",
            json!({}),
            Some(json!({"openai_responses":{"function_call":{
                "type":"function_call","call_id":"A","name":"read","arguments":"{\"other\":1}"
            }}})),
        ),
    ] {
        invalid.push(vec![
            Message::new(
                Role::Assistant,
                vec![ContentBlock::ToolUse {
                    id: "A".into(),
                    name: name.into(),
                    input,
                    extra,
                }],
            ),
            reply("A"),
        ]);
    }
    for mode in [ChatCompletions, Responses] {
        let server = gateway(mode).await;
        let provider = provider(&server, mode);
        for messages in &invalid {
            assert!(matches!(
                validate_managed_history(messages, mode),
                Err(ProviderError::ManagedHistoryIncompatible)
            ));
            let req = request(messages.clone());
            let before = serde_json::to_value(&req.messages).unwrap();
            let err = provider.stream(&req).await.unwrap_err();
            assert!(matches!(err, ProviderError::ManagedHistoryIncompatible));
            assert!(!err.is_retryable());
            assert!(!format!("{err:?} {err}").contains("PRIVATE-"));
            assert_eq!(serde_json::to_value(&req.messages).unwrap(), before);
        }
        assert!(server.received_requests().await.unwrap().is_empty());
    }
}

#[tokio::test]
async fn responses_keeps_interleaved_items_in_order_and_chat_rejects_unrepresentable_order() {
    let req = request(vec![
        Message::new(
            Role::Assistant,
            vec![
                text("before"),
                ContentBlock::ProviderItem {
                    provider: "openai_responses".into(),
                    item: json!({"type":"reasoning","encrypted_content":"cipher","summary":[],"private_extra":"PRIVATE-EXTENSION"}),
                },
                call("A"),
                text("middle"),
                call("B"),
            ],
        ),
        Message::new(
            Role::User,
            vec![
                output("B", "B first", false),
                text("between"),
                output("A", "A last", false),
                text("after"),
            ],
        ),
    ]);
    let body = sent(&req, Responses).await;
    let items = &body["input"];
    assert_eq!(items[0], json!({"role":"assistant","content":"before"}));
    assert_eq!(
        items[1],
        json!({"type":"reasoning","encrypted_content":"cipher","summary":[]})
    );
    assert_eq!(items[2]["call_id"], "A");
    assert_eq!(items[3], json!({"role":"assistant","content":"middle"}));
    assert_eq!(items[4]["call_id"], "B");
    assert_eq!(items[5]["output"], "B first");
    assert_eq!(items[6]["content"][0]["text"], "between");
    assert_eq!(items[7]["output"], "A last");
    assert_eq!(items[8]["content"][0]["text"], "after");
    assert!(!body.to_string().contains("PRIVATE-"));
    assert!(matches!(
        validate_managed_history(&req.messages, ChatCompletions),
        Err(ProviderError::ManagedHistoryIncompatible)
    ));
    let mut reply_only = req.messages.clone();
    reply_only[0].content = vec![call("A"), call("B")];
    assert!(matches!(
        validate_managed_history(&reply_only, ChatCompletions),
        Err(ProviderError::ManagedHistoryIncompatible)
    ));
}

#[tokio::test]
async fn byok_keeps_its_original_compat_policy_and_private_fields() {
    let server = gateway(ChatCompletions).await;
    let provider = OpenAIProvider::new("fixture", &server.uri(), ProviderCompat::openai_defaults());
    let mut req = transcript();
    let ContentBlock::ToolUse { extra, .. } = &mut req.messages[2].content[2] else {
        unreachable!()
    };
    *extra = Some(json!({"signature":"fixture-signature"}));
    req.messages.push(Message::new(Role::Assistant, vec![call("orphan")]));
    let mut stream = provider.stream(&req).await.unwrap();
    while stream.recv().await.is_some() {}
    let calls = server.received_requests().await.unwrap();
    assert_eq!(calls.len(), 1);
    let body: Value = calls[0].body_json().unwrap();
    let assistant = &body["messages"][2];
    assert_eq!(assistant["reasoning_content"], "PRIVATE-THOUGHT");
    assert_eq!(
        assistant["tool_calls"][0]["extra_content"]["signature"],
        "fixture-signature"
    );
    assert!(!body.to_string().contains("orphan"));
}
