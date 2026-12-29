use super::*;
use crate::{
    agent_task::IAgentTask,
    manager::aionrs::AionrsAgentManager,
    types::{AionrsResolvedConfig, SendMessageData},
};
use serde_json::{Value, json};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

#[test]
fn managed_webm_uses_its_actual_media_stream() {
    let mut video = json!({"type": crate::types::MANAGED_AUDIO_REFERENCE_TYPE});
    super::classify_webm_reference(&mut video, true);
    assert_eq!(video["type"], crate::types::MANAGED_VIDEO_REFERENCE_TYPE);

    let mut audio = json!({"type": crate::types::MANAGED_VIDEO_REFERENCE_TYPE});
    super::classify_webm_reference(&mut audio, false);
    assert_eq!(audio["type"], crate::types::MANAGED_AUDIO_REFERENCE_TYPE);
}

#[test]
fn managed_media_urls_respect_the_account_gateway_request_budget() {
    let mime = "audio/wav";
    let prefix_len = format!("data:{mime};base64,").len();
    let max_file_bytes = max_managed_data_url_file_bytes(mime, MAX_MANAGED_MEDIA_DATA_URL_BYTES);
    let encoded_len = prefix_len + max_file_bytes.div_ceil(3) * 4;
    assert!(encoded_len <= MAX_MANAGED_MEDIA_DATA_URL_BYTES);
    assert!(prefix_len + (max_file_bytes + 1).div_ceil(3) * 4 > MAX_MANAGED_MEDIA_DATA_URL_BYTES);

    let mut total = MAX_MANAGED_MEDIA_DATA_URL_BYTES - 8;
    reserve_managed_media_bytes(&mut total, 8).unwrap();
    assert_eq!(total, MAX_MANAGED_MEDIA_DATA_URL_BYTES);
    assert!(matches!(
        reserve_managed_media_bytes(&mut total, 1),
        Err(ProviderError::Api { status: 413, .. })
    ));
}

#[tokio::test]
async fn oversized_managed_audio_is_rejected_before_gateway_request() {
    let dir = tempfile::tempdir().unwrap();
    let audio = dir.path().join("recording.wav");
    std::fs::File::create(&audio)
        .unwrap()
        .set_len(max_managed_data_url_file_bytes("audio/wav", MAX_MANAGED_MEDIA_DATA_URL_BYTES) as u64 + 1)
        .unwrap();
    let resolver = Arc::new(Resolver {
        endpoint: "http://127.0.0.1:1".into(),
        lifetime: watch::channel(false).0,
        resolutions: AtomicUsize::new(0),
    });
    let provider = ManagedProvider::bind(
        resolver.clone(),
        "owner".into(),
        "original-provider".into(),
        "test-model".into(),
        OpenAiApiMode::Responses,
    )
    .await
    .unwrap();
    let request = LlmRequest {
        model: "test-model".into(),
        system: String::new(),
        messages: vec![aion_types::message::Message::new(
            aion_types::message::Role::User,
            vec![ContentBlock::ProviderItem {
                provider: crate::types::MANAGED_MEDIA_REFERENCE_OWNER.into(),
                item: json!({
                    "type": crate::types::MANAGED_AUDIO_REFERENCE_TYPE,
                    "path": audio.to_string_lossy(),
                }),
            }],
        )],
        tools: vec![],
        max_tokens: None,
        thinking: None,
        reasoning_effort: None,
    };

    assert!(matches!(
        provider.stream(&request).await,
        Err(ProviderError::Api { status: 413, .. })
    ));
    assert_eq!(resolver.resolutions.load(Ordering::SeqCst), 0);
}

#[path = "children_test.rs"]
mod children_test;
#[path = "turn_test.rs"]
mod turn_test;

#[derive(Clone, Default)]
struct Logs(Arc<std::sync::Mutex<Vec<u8>>>);
impl std::io::Write for Logs {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(bytes);
        Ok(bytes.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

struct Resolver {
    endpoint: String,
    lifetime: watch::Sender<bool>,
    resolutions: AtomicUsize,
}

struct BlockedResolver {
    lifetime: watch::Sender<bool>,
    entered: tokio::sync::Notify,
}

#[tokio::test]
async fn forged_request_model_is_rejected_before_credential_resolution_or_http() {
    let resolver = Arc::new(Resolver {
        endpoint: "http://127.0.0.1:1".into(),
        lifetime: watch::channel(false).0,
        resolutions: AtomicUsize::new(0),
    });
    let provider = ManagedProvider::bind(
        resolver.clone(),
        "owner".into(),
        "original-provider".into(),
        "verified".into(),
        OpenAiApiMode::Responses,
    )
    .await
    .unwrap();
    let request = LlmRequest {
        model: "forged".into(),
        system: String::new(),
        messages: vec![],
        tools: vec![],
        max_tokens: None,
        thinking: None,
        reasoning_effort: None,
    };
    let error = provider.stream(&request).await.unwrap_err();
    assert!(matches!(error,ProviderError::Parse(message) if message=="Managed model differs from verified selection"));
    assert_eq!(resolver.resolutions.load(Ordering::SeqCst), 0);
}
#[async_trait::async_trait]
impl ManagedCredentialResolver for BlockedResolver {
    async fn supports_tools(&self, _: &str, _: &str, _: &str, _: OpenAiApiMode) -> Result<bool, ProviderError> {
        Ok(true)
    }
    async fn subscribe(&self, _: &str, _: &str) -> Result<watch::Receiver<bool>, ProviderError> {
        Ok(self.lifetime.subscribe())
    }
    async fn resolve(&self, _: &str, _: &str, _: &str, _: OpenAiApiMode) -> Result<ManagedCredentials, ProviderError> {
        self.entered.notify_one();
        std::future::pending().await
    }
}

#[tokio::test]
async fn cancellation_interrupts_shared_provider_credential_resolution() {
    let resolver = Arc::new(BlockedResolver {
        lifetime: watch::channel(false).0,
        entered: tokio::sync::Notify::new(),
    });
    let provider = ManagedProvider::bind(
        resolver.clone(),
        "owner".into(),
        "original-provider".into(),
        "test-model".into(),
        OpenAiApiMode::ChatCompletions,
    )
    .await
    .unwrap();
    let running = tokio::spawn(async move {
        let request = LlmRequest {
            model: "test-model".into(),
            system: String::new(),
            messages: vec![],
            tools: vec![],
            max_tokens: None,
            thinking: None,
            reasoning_effort: None,
        };
        provider.clone().stream(&request).await
    });
    tokio::time::timeout(Duration::from_secs(2), resolver.entered.notified())
        .await
        .unwrap();
    resolver.lifetime.send_replace(true);
    let error = tokio::time::timeout(Duration::from_secs(2), running)
        .await
        .unwrap()
        .unwrap()
        .unwrap_err();
    assert_eq!(
        error.to_string(),
        "Connection error: Managed account invocation cancelled"
    );
}
#[async_trait::async_trait]
impl ManagedCredentialResolver for Resolver {
    async fn selection(
        &self,
        _: &str,
        _: &str,
        _: &str,
        previous: Option<OpenAiApiMode>,
    ) -> Result<ManagedModelSelection, ProviderError> {
        let mode = previous.unwrap();
        Ok(ManagedModelSelection {
            mode,
            supports_tools: true,
            supports_images: true,
            audio_input: true,
            file_input: true,
            video_input: mode == OpenAiApiMode::Responses,
            supports_reasoning_effort: true,
            context_limit: None,
            max_output_tokens: None,
        })
    }
    async fn authorize_image(&self, _: &str, _: &str, _: &str) -> Result<bool, ProviderError> {
        Ok(true)
    }

    async fn supports_tools(&self, _: &str, _: &str, _: &str, _: OpenAiApiMode) -> Result<bool, ProviderError> {
        Ok(true)
    }
    async fn subscribe(&self, owner: &str, provider: &str) -> Result<watch::Receiver<bool>, ProviderError> {
        assert_eq!((owner, provider), ("owner", "original-provider"));
        Ok(self.lifetime.subscribe())
    }
    async fn resolve(
        &self,
        owner: &str,
        provider: &str,
        _: &str,
        _: OpenAiApiMode,
    ) -> Result<ManagedCredentials, ProviderError> {
        assert_eq!((owner, provider), ("owner", "original-provider"));
        let index = self.resolutions.fetch_add(1, Ordering::SeqCst);
        Ok(
            ManagedCredentials::new(self.endpoint.clone(), format!("synthetic-actor-{index}"))
                .with_supports_images(true),
        )
    }
    async fn supports_input(
        &self,
        _: &str,
        _: &str,
        _: &str,
        _: OpenAiApiMode,
        _: ManagedInputCapability,
    ) -> Result<bool, ProviderError> {
        Ok(true)
    }
}

fn config(dir: &std::path::Path, mode: OpenAiApiMode) -> AionrsResolvedConfig {
    AionrsResolvedConfig {
        thought_level: None,
        provider: "openai".into(),
        api_key: MANAGED_KEY_PLACEHOLDER.into(),
        model: "test-model".into(),
        base_url: Some("http://127.0.0.1:1".into()),
        system_prompt: None,
        max_tokens: None,
        max_turns: None,
        max_tool_call_malformed_turns: None,
        max_tool_call_failure_turns: None,
        compat_overrides: crate::types::AionrsCompatOverrides {
            openai_api_mode: Some(mode),
            ..Default::default()
        },
        session_directory: dir.join("sessions"),
        session_mode: Some("yolo".into()),
        skills: vec![],
        extra_mcp_servers: Default::default(),
        bedrock_config: None,
        runtime_env: vec![],
        prompt_dump_dir: None,
    }
}

#[tokio::test]
async fn managed_chat_and_responses_send_only_verified_native_media_inputs() {
    use axum::{Json, Router, routing::post};

    for mode in [OpenAiApiMode::ChatCompletions, OpenAiApiMode::Responses] {
        let dir = tempfile::tempdir().unwrap();
        let image = dir.path().join("reference.png");
        let audio = dir.path().join("recording.wav");
        let pdf = dir.path().join("report.pdf");
        let docx = dir.path().join("report.docx");
        std::fs::write(
            &image,
            base64::engine::general_purpose::STANDARD
                .decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+yhzsAAAAASUVORK5CYII=")
                .unwrap(),
        )
        .unwrap();
        std::fs::write(&audio, b"synthetic audio bytes").unwrap();
        std::fs::write(&pdf, b"synthetic PDF bytes").unwrap();
        std::fs::write(&docx, b"synthetic DOCX bytes").unwrap();
        let requests = Arc::new(std::sync::Mutex::new(Vec::new()));
        let app = Router::new().route(
            "/{*path}",
            post({
                let requests = requests.clone();
                move |Json(body): Json<Value>| {
                    requests.lock().unwrap().push(body);
                    async move {
                        (
                            [("content-type", "text/event-stream")],
                            format!("{}{}", text(mode, "OK"), done(mode)),
                        )
                    }
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let resolver = Arc::new(Resolver {
            endpoint,
            lifetime: watch::channel(false).0,
            resolutions: AtomicUsize::new(0),
        });
        let provider = ManagedProvider::bind(
            resolver,
            "owner".into(),
            "original-provider".into(),
            "test-model".into(),
            mode,
        )
        .await
        .unwrap();
        let mut cfg = config(dir.path(), mode);
        cfg.compat_overrides.image_input = Some(aion_types::message::ImageInputCapability::Supported);
        let manager = AionrsAgentManager::new_with_managed_provider(
            "native-media".into(),
            dir.path().to_string_lossy().into(),
            cfg,
            None,
            vec![],
            Some(provider),
        )
        .await
        .unwrap();
        manager
            .send_message(SendMessageData {
                content: "Describe the attached files".into(),
                files: if mode == OpenAiApiMode::Responses {
                    vec![
                        image.to_string_lossy().into_owned(),
                        audio.to_string_lossy().into_owned(),
                        pdf.to_string_lossy().into_owned(),
                        docx.to_string_lossy().into_owned(),
                    ]
                } else {
                    vec![
                        image.to_string_lossy().into_owned(),
                        audio.to_string_lossy().into_owned(),
                        pdf.to_string_lossy().into_owned(),
                    ]
                },
                ..message()
            })
            .await
            .unwrap();

        let requests = requests.lock().unwrap();
        let body = &requests[0];
        let serialized = body.to_string();
        assert!(!serialized.contains("Local attachment excerpts"));
        assert!(!serialized.contains("synthetic DOCX bytes"));
        assert!(serialized.contains("data:image/png;base64,"), "mode={mode:?}");
        if mode == OpenAiApiMode::Responses {
            assert!(serialized.contains("data:audio/wav;base64,"));
            assert!(serialized.contains("data:application/pdf;base64,"));
            assert!(
                serialized
                    .contains("data:application/vnd.openxmlformats-officedocument.wordprocessingml.document;base64,")
            );
            let content = body["input"][0]["content"].as_array().unwrap();
            assert_eq!(content[0]["type"], "input_text");
            assert_eq!(content[1]["type"], "input_image");
            assert_eq!(content[2]["type"], "input_audio");
            assert_eq!(content[3]["type"], "input_file");
            assert_eq!(content[3]["filename"], "report.pdf");
            assert_eq!(content[4]["type"], "input_file");
            assert_eq!(content[4]["filename"], "report.docx");
        } else {
            assert!(serialized.contains("\"type\":\"input_audio\""));
            assert!(serialized.contains("\"format\":\"wav\""));
            assert!(serialized.contains("\"data\":\"c3ludGhldGljIGF1ZGlvIGJ5dGVz\""));
            assert!(serialized.contains("data:application/pdf;base64,"));
            assert!(
                !serialized
                    .contains("data:application/vnd.openxmlformats-officedocument.wordprocessingml.document;base64,")
            );
            let user_message = body["messages"]
                .as_array()
                .unwrap()
                .iter()
                .find(|message| message["role"] == "user")
                .unwrap();
            let content = user_message["content"].as_array().unwrap();
            let file = content.iter().find(|block| block["type"] == "file").unwrap();
            assert_eq!(file["file"]["filename"], "report.pdf");
        }
        drop(requests);
        server.abort();
    }
}

#[tokio::test]
async fn managed_video_is_sent_as_a_client_video_reference_for_responses() {
    use axum::{Json, Router, routing::post};

    let dir = tempfile::tempdir().unwrap();
    let video = dir.path().join("clip.mp4");
    std::fs::write(&video, b"synthetic video bytes").unwrap();
    let requests = Arc::new(std::sync::Mutex::new(Vec::new()));
    let app = Router::new().route(
        "/{*path}",
        post({
            let requests = requests.clone();
            move |Json(body): Json<Value>| {
                requests.lock().unwrap().push(body);
                async move {
                    (
                        [("content-type", "text/event-stream")],
                        format!(
                            "{}{}",
                            text(OpenAiApiMode::Responses, "The clip shows a test scene."),
                            done(OpenAiApiMode::Responses)
                        ),
                    )
                }
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let resolver = Arc::new(Resolver {
        endpoint,
        lifetime: watch::channel(false).0,
        resolutions: AtomicUsize::new(0),
    });
    let provider = ManagedProvider::bind(
        resolver,
        "owner".into(),
        "original-provider".into(),
        "test-model".into(),
        OpenAiApiMode::Responses,
    )
    .await
    .unwrap();
    let cfg = config(dir.path(), OpenAiApiMode::Responses);
    let manager = AionrsAgentManager::new_with_managed_provider(
        "native-video".into(),
        dir.path().to_string_lossy().into(),
        cfg,
        None,
        vec![],
        Some(provider),
    )
    .await
    .unwrap();
    manager
        .send_message(SendMessageData {
            content: "Describe this video".into(),
            files: vec![video.to_string_lossy().into_owned()],
            ..message()
        })
        .await
        .unwrap();

    let requests = requests.lock().unwrap();
    let body = &requests[0];
    let video_tool = body["tools"]
        .as_array()
        .unwrap()
        .iter()
        .find(|tool| tool["type"] == "video_read")
        .unwrap();
    assert_eq!(video_tool["execution"], "client");
    let content = body["input"][0]["content"].as_array().unwrap();
    let video_reference = content
        .iter()
        .find(|part| part["type"] == "input_video_reference")
        .unwrap();
    assert_eq!(video_reference["execution"], "client");
    assert!(
        video_reference["video_id"]
            .as_str()
            .is_some_and(|value| !value.is_empty())
    );
    assert!(content.iter().any(|part| part["type"] == "input_text"));
    drop(requests);
    server.abort();
}

#[tokio::test]
async fn managed_video_is_decoded_replayed_and_usage_is_accumulated() {
    check_video_continuation(Continuation::Success).await;
}

#[tokio::test]
async fn managed_video_admission_failure_keeps_prior_usage_and_rejected_request_id() {
    check_video_continuation(Continuation::Admission).await;
}

#[tokio::test]
async fn managed_video_stream_interruption_accounts_for_completed_internal_requests() {
    check_video_continuation(Continuation::Interrupted).await;
}

#[derive(Clone, Copy, PartialEq)]
enum Continuation {
    Success,
    Admission,
    Interrupted,
}

async fn check_video_continuation(scenario: Continuation) {
    use axum::{Json, Router, response::IntoResponse, routing::post};
    const RID: &str = "20261215060507123456789abcdefghijklmnop";

    let dir = tempfile::tempdir().unwrap();
    let video = dir.path().join("clip.mp4");
    std::fs::write(&video, include_bytes!("fixtures/managed-video-with-audio.mp4")).unwrap();
    let requests = Arc::new(std::sync::Mutex::new(Vec::new()));
    let round = Arc::new(AtomicUsize::new(0));
    let app = Router::new().route(
        "/{*path}",
        post({
            let requests = requests.clone();
            let round = round.clone();
            move |Json(body): Json<Value>| {
                requests.lock().unwrap().push(body.clone());
                let round = round.fetch_add(1, Ordering::SeqCst);
                async move {
                    if scenario == Continuation::Interrupted && round == 1 {
                        return ([("content-type", "text/event-stream"), ("x-oneapi-request-id", RID)],
                            text(OpenAiApiMode::Responses, "partial")).into_response();
                    }
                    if scenario == Continuation::Admission && round == 1 {
                        return (axum::http::StatusCode::BAD_REQUEST, [("x-oneapi-request-id", RID)],
                            Json(json!({"error":{"code":"native_invalid_request","stage":"admission","reason":"history_incompatible","message":"SECRET"}}))).into_response();
                    }
                    let response = if round == 0 {
                        let reference = body["input"]
                            .as_array()
                            .unwrap()
                            .iter()
                            .flat_map(|item| item["content"].as_array().unwrap())
                            .find(|item| item["type"] == "input_video_reference")
                            .unwrap();
                        let video_id = reference["video_id"].as_str().unwrap();
                        let metadata_call = json!({
                            "id": "metadata-item",
                            "type": "video_metadata_call",
                            "execution": "client",
                            "call_id": "metadata-call",
                            "video_id": video_id,
                        });
                        let read_call = json!({
                            "id": "read-item",
                            "type": "video_read_call",
                            "execution": "client",
                            "call_id": "read-call",
                            "status": "completed",
                            "compression": 0.05,
                            "video_id": video_id,
                            "start_seconds": 0.0,
                            "end_seconds": 1.0,
                            "modalities": ["frames", "audio"],
                            "frames": {"fps": 2.0, "size": {"width": 160, "height": 90}},
                        });
                        format!(
                            "data: {}\n\ndata: {}\n\ndata: {}\n\n",
                            json!({"type":"response.output_item.done","item":metadata_call}),
                            json!({"type":"response.output_item.done","item":read_call}),
                            json!({
                                "type":"response.completed",
                                "response":{
                                    "status":"completed",
                                    "output":[metadata_call,read_call],
                                    "usage":{"input_tokens":10,"output_tokens":1}
                                }
                            })
                        )
                    } else {
                        let input = body["input"].as_array().unwrap();
                        let history = input
                            .iter()
                            .filter(|item| item["type"] == "video_metadata_call" || item["type"] == "video_read_call")
                            .collect::<Vec<_>>();
                        assert_eq!(history.len(), 2);
                        let exchange = input
                            .iter()
                            .filter_map(|item| {
                                item["type"].as_str().filter(|kind| {
                                    kind.starts_with("video_metadata_call") || kind.starts_with("video_read_call")
                                })
                            })
                            .collect::<Vec<_>>();
                        assert_eq!(
                            exchange,
                            [
                                "video_metadata_call",
                                "video_read_call",
                                "video_metadata_call_output",
                                "video_read_call_output"
                            ]
                        );
                        let read_output = input
                            .iter()
                            .find(|item| item["type"] == "video_read_call_output")
                            .unwrap();
                        assert!(
                            read_output
                                .pointer("/output/frames/0/image_url")
                                .and_then(Value::as_str)
                                .is_some_and(|value| value.starts_with("data:image/jpeg;base64,"))
                        );
                        assert!(
                            read_output
                                .pointer("/output/audio/audio_url")
                                .and_then(Value::as_str)
                                .is_some_and(|value| value.starts_with("data:audio/wav;base64,"))
                        );
                        format!(
                            "{}{}",
                            text(OpenAiApiMode::Responses, "The clip has audio."),
                            done(OpenAiApiMode::Responses).replace(
                                "\"input_tokens\":10,\"output_tokens\":1",
                                "\"input_tokens\":20,\"output_tokens\":2"
                            )
                        )
                    };
                    ([("content-type", "text/event-stream")], response).into_response()
                }
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let resolver = Arc::new(Resolver {
        endpoint,
        lifetime: watch::channel(false).0,
        resolutions: AtomicUsize::new(0),
    });
    let provider = ManagedProvider::bind(
        resolver.clone(),
        "owner".into(),
        "original-provider".into(),
        "test-model".into(),
        OpenAiApiMode::Responses,
    )
    .await
    .unwrap();
    let request = LlmRequest {
        model: "test-model".into(),
        system: String::new(),
        messages: vec![Message::new(
            Role::User,
            vec![
                ContentBlock::Text {
                    text: "Describe this video".into(),
                },
                ContentBlock::ProviderItem {
                    provider: crate::types::MANAGED_MEDIA_REFERENCE_OWNER.into(),
                    item: json!({
                        "type": crate::types::MANAGED_VIDEO_REFERENCE_TYPE,
                        "path": video.to_string_lossy(),
                    }),
                },
            ],
        )],
        tools: vec![],
        max_tokens: None,
        thinking: None,
        reasoning_effort: None,
    };

    let mut turn = provider.stream_turn(&request).await.unwrap();
    let mut events = turn.events;
    let mut final_usage = None;
    while let Some(event) = events.recv().await {
        if let LlmEvent::ProviderItem { item, .. } = &event {
            assert!(
                !item
                    .get("type")
                    .and_then(Value::as_str)
                    .is_some_and(|kind| kind.starts_with("video_"))
            );
        }
        if let LlmEvent::Done { usage, .. } = event {
            final_usage = Some(usage);
            break;
        }
        if let LlmEvent::Error(message) = event {
            if scenario == Continuation::Interrupted {
                assert!(message.contains("kind=interrupted") && message.contains(RID));
                let TurnReport::Interrupted { completed, .. } =
                    turn.report.as_mut().unwrap().try_recv().expect("missing prior usage")
                else {
                    panic!("unexpected final usage")
                };
                assert_eq!((completed.input_tokens, completed.output_tokens), (10, 1));
                assert_eq!(requests.lock().unwrap().len(), 2);
                server.abort();
                return;
            }
            if scenario == Continuation::Admission {
                assert!(!message.contains("SECRET"));
                let TurnReport::Interrupted { completed, error } =
                    turn.report.as_mut().unwrap().try_recv().expect("missing admission")
                else {
                    panic!("missing continuation error")
                };
                assert_eq!((completed.input_tokens, completed.output_tokens), (10, 1));
                let error = error.expect("typed admission");
                assert_eq!(error.managed_request_id(), Some(RID));
                assert!(matches!(
                    error,
                    ProviderError::ManagedAdmission {
                        reason: aion_providers::error::AdmissionReason::HistoryIncompatible,
                        ..
                    }
                ));
                assert_eq!(requests.lock().unwrap().len(), 2);
                server.abort();
                return;
            }
            panic!("managed video stream failed: {message}");
        }
    }

    let usage = final_usage.expect("video continuation should finish");
    assert_eq!(resolver.resolutions.load(Ordering::SeqCst), 1);
    assert_eq!(usage.input_tokens, 30);
    assert_eq!(usage.output_tokens, 3);
    assert!(scenario == Continuation::Success);
    let TurnReport::LastRequest(context) = turn.report.as_mut().unwrap().try_recv().unwrap() else {
        panic!("missing final context");
    };
    assert_eq!((context.input_tokens, context.output_tokens), (20, 2));
    let requests = requests.lock().unwrap();
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[0]["store"], false);
    assert_eq!(requests[1]["store"], false);
    assert_eq!(requests[1]["input"][0], requests[0]["input"][0]);
    assert_eq!(requests[1]["input"][2]["compression"], 0.05);
    assert_eq!(requests[1]["input"][3]["output"]["width"], 160);
    assert_eq!(requests[1]["input"][3]["output"]["has_audio"], true);
    assert_eq!(requests[1]["input"][4]["output"]["frames"].as_array().unwrap().len(), 2);
    server.abort();
}

#[tokio::test]
async fn managed_initial_provider_http_status_is_preserved() {
    use axum::{Json, Router, http::StatusCode, routing::post};

    let app = Router::new().route(
        "/{*path}",
        post(|| async {
            (
                StatusCode::BAD_REQUEST,
                Json(json!({"error":{"message":"invalid managed model request"}})),
            )
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let resolver = Arc::new(Resolver {
        endpoint,
        lifetime: watch::channel(false).0,
        resolutions: AtomicUsize::new(0),
    });
    let provider = ManagedProvider::bind(
        resolver,
        "owner".into(),
        "original-provider".into(),
        "test-model".into(),
        OpenAiApiMode::Responses,
    )
    .await
    .unwrap();
    let request = LlmRequest {
        model: "test-model".into(),
        system: String::new(),
        messages: vec![Message::new(Role::User, vec![ContentBlock::Text { text: "Hi".into() }])],
        tools: vec![],
        max_tokens: None,
        thinking: None,
        reasoning_effort: None,
    };

    assert!(matches!(
        provider.stream(&request).await,
        Err(ProviderError::Api { status: 400, .. })
    ));
    server.abort();
}

#[tokio::test]
async fn managed_media_is_rejected_when_the_verified_catalog_does_not_grant_it() {
    let resolver = Arc::new(BlockedResolver {
        lifetime: watch::channel(false).0,
        entered: tokio::sync::Notify::new(),
    });
    let provider = ManagedProvider::bind(
        resolver,
        "owner".into(),
        "original-provider".into(),
        "test-model".into(),
        OpenAiApiMode::Responses,
    )
    .await
    .unwrap();
    for (media_type, path) in [
        (crate::types::MANAGED_IMAGE_REFERENCE_TYPE, "C:/workspace/image.png"),
        (crate::types::MANAGED_AUDIO_REFERENCE_TYPE, "C:/workspace/audio.wav"),
        (crate::types::MANAGED_FILE_REFERENCE_TYPE, "C:/workspace/report.pdf"),
        (crate::types::MANAGED_VIDEO_REFERENCE_TYPE, "C:/workspace/clip.mp4"),
    ] {
        let request = LlmRequest {
            model: "test-model".into(),
            system: String::new(),
            messages: vec![aion_types::message::Message::new(
                aion_types::message::Role::User,
                vec![ContentBlock::ProviderItem {
                    provider: crate::types::MANAGED_MEDIA_REFERENCE_OWNER.into(),
                    item: json!({"type":media_type,"path":path}),
                }],
            )],
            tools: vec![],
            max_tokens: None,
            thinking: None,
            reasoning_effort: None,
        };

        assert!(matches!(
            provider.stream(&request).await,
            Err(ProviderError::Api { status: 403, .. })
        ));
    }
}

#[test]
fn managed_file_media_matches_openai_endpoint_support() {
    assert_eq!(
        file_mime_for_path("C:/docs/report.pdf", OpenAiApiMode::ChatCompletions),
        Some("application/pdf")
    );
    assert_eq!(
        file_mime_for_path("C:/docs/report.docx", OpenAiApiMode::ChatCompletions),
        None
    );
    assert_eq!(
        file_mime_for_path("C:/docs/report.docx", OpenAiApiMode::Responses),
        Some("application/vnd.openxmlformats-officedocument.wordprocessingml.document")
    );
}

#[test]
fn managed_video_call_outputs_follow_the_openai_client_execution_shape() {
    let metadata_call = json!({"type":"video_metadata_call","call_id":"call_meta"});
    let metadata = video_read::VideoMetadata {
        duration_seconds: 12.0,
        width: 1920,
        height: 1080,
        source_fps: 30.0,
        has_audio: true,
    };
    let metadata_output = video_read::metadata_output(&metadata_call, &metadata);
    assert_eq!(metadata_output["type"], "video_metadata_call_output");
    assert_eq!(metadata_output["execution"], "client");
    assert_eq!(metadata_output["call_id"], "call_meta");
    assert!(metadata_output.get("id").is_none());

    let read_call = json!({"type":"video_read_call","call_id":"call_read"});
    let read_output = video_read_output(&read_call, json!({"frames":[]}));
    assert_eq!(read_output["type"], "video_read_call_output");
    assert_eq!(read_output["status"], "completed");
    assert_eq!(read_output["call_id"], "call_read");
    assert!(read_output.get("id").is_none());
}

#[tokio::test]
async fn managed_chat_rejects_non_pdf_files_before_gateway_resolution() {
    let resolver = Arc::new(Resolver {
        endpoint: "http://127.0.0.1:1".into(),
        lifetime: watch::channel(false).0,
        resolutions: AtomicUsize::new(0),
    });
    let provider = ManagedProvider::bind(
        resolver.clone(),
        "owner".into(),
        "original-provider".into(),
        "test-model".into(),
        OpenAiApiMode::ChatCompletions,
    )
    .await
    .unwrap();
    let request = LlmRequest {
        model: "test-model".into(),
        system: String::new(),
        messages: vec![aion_types::message::Message::new(
            aion_types::message::Role::User,
            vec![ContentBlock::ProviderItem {
                provider: crate::types::MANAGED_MEDIA_REFERENCE_OWNER.into(),
                item: json!({
                    "type": crate::types::MANAGED_FILE_REFERENCE_TYPE,
                    "path": "C:/docs/report.docx",
                }),
            }],
        )],
        tools: vec![],
        max_tokens: None,
        thinking: None,
        reasoning_effort: None,
    };
    assert!(matches!(
        provider.stream(&request).await,
        Err(ProviderError::Api { status: 400, .. })
    ));
    assert_eq!(resolver.resolutions.load(Ordering::SeqCst), 0);
}
fn message() -> SendMessageData {
    SendMessageData {
        raw_command_input: None,
        content: "Reply OK".into(),
        msg_id: "message".into(),
        turn_id: None,
        files: vec![],
        inject_skills: vec![],
    }
}
fn text(mode: OpenAiApiMode, value: &str) -> String {
    let data = if mode == OpenAiApiMode::Responses {
        json!({"type":"response.output_text.delta","delta":value})
    } else {
        json!({"choices":[{"delta":{"content":value},"finish_reason":null}]})
    };
    format!("data: {data}\n\n")
}
fn done(mode: OpenAiApiMode) -> &'static str {
    if mode == OpenAiApiMode::Responses {
        "data: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\",\"output\":[],\"usage\":{\"input_tokens\":10,\"output_tokens\":1}}}\n\n"
    } else {
        "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n"
    }
}

fn tool_round(mode: OpenAiApiMode, name: &str, input: Value) -> String {
    if mode == OpenAiApiMode::Responses {
        format!(
            "data: {}\n\n{}",
            json!({"type":"response.output_item.done","item":{"type":"function_call","id":"item-1","call_id":"call-1","name":name,"arguments":input.to_string()}}),
            done(mode)
        )
    } else {
        format!(
            "data: {}\n\ndata: {}\n\ndata: [DONE]\n\n",
            json!({"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call-1","type":"function","function":{"name":name,"arguments":input.to_string()}}]},"finish_reason":null}]}),
            json!({"choices":[{"delta":{},"finish_reason":"tool_calls"}]})
        )
    }
}

#[tokio::test]
async fn managed_tools_and_continuation_resolve_each_request_and_keep_selected_model() {
    use axum::{Json, Router, http::HeaderMap, routing::post};
    let logs = Logs::default();
    let writer = logs.clone();
    let subscriber = tracing_subscriber::fmt()
        .with_max_level(tracing::Level::DEBUG)
        .with_ansi(false)
        .with_writer(move || writer.clone())
        .finish();
    let _guard = tracing::subscriber::set_default(subscriber);
    for mode in [OpenAiApiMode::ChatCompletions, OpenAiApiMode::Responses] {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("fixture.txt");
        std::fs::write(&file, "SYNTHETIC_TOOL_RESULT").unwrap();
        let tool = tool_round(mode, "Read", json!({"file_path": file.to_string_lossy()}));
        let requests = Arc::new(std::sync::Mutex::new(Vec::new()));
        let app = Router::new().route(
            "/{*path}",
            post({
                let requests = requests.clone();
                move |headers: HeaderMap, Json(body): Json<Value>| {
                    let mut requests = requests.lock().unwrap();
                    let first = requests.is_empty();
                    requests.push((headers["authorization"].to_str().unwrap().to_owned(), body));
                    let response = if first {
                        tool.clone()
                    } else {
                        format!("{}{}", text(mode, "OK"), done(mode))
                    };
                    async move { ([("content-type", "text/event-stream")], response) }
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let resolver = Arc::new(Resolver {
            endpoint,
            lifetime: watch::channel(false).0,
            resolutions: AtomicUsize::new(0),
        });
        let provider = ManagedProvider::bind(
            resolver.clone(),
            "owner".into(),
            "original-provider".into(),
            "test-model".into(),
            mode,
        )
        .await
        .unwrap();
        let manager = AionrsAgentManager::new_with_managed_provider(
            "tools".into(),
            dir.path().to_string_lossy().into(),
            config(dir.path(), mode),
            None,
            vec![],
            Some(provider.clone()),
        )
        .await
        .unwrap();
        manager.send_message(message()).await.unwrap();
        manager.send_message(message()).await.unwrap();
        assert_eq!(resolver.resolutions.load(Ordering::SeqCst), 3);
        {
            let calls = requests.lock().unwrap();
            assert_eq!(calls.len(), 3);
            assert!(calls[1].1.to_string().contains("SYNTHETIC_TOOL_RESULT"));
            for (i, (auth, body)) in calls.iter().enumerate() {
                assert_eq!(auth, &format!("Bearer synthetic-actor-{i}"));
                assert_eq!(body["model"], "test-model");
                for key in ["max_tokens", "max_completion_tokens", "max_output_tokens"] {
                    assert!(body.get(key).is_none(), "unexpected {key} on tool continuation");
                }
            }
        }
        let different = LlmRequest {
            model: "fork-override".into(),
            system: String::new(),
            messages: vec![],
            tools: vec![],
            max_tokens: None,
            thinking: None,
            reasoning_effort: None,
        };
        assert!(provider.stream(&different).await.is_err());
        assert_eq!(resolver.resolutions.load(Ordering::SeqCst), 3);
        resolver.lifetime.send_replace(true);
        let same = LlmRequest {
            model: "test-model".into(),
            ..different
        };
        assert!(provider.clone().stream(&same).await.is_err());
        assert_eq!(resolver.resolutions.load(Ordering::SeqCst), 3);
        server.abort();
    }
    let captured = String::from_utf8(logs.0.lock().unwrap().clone()).unwrap();
    assert!(captured.contains("provider request projected"));
    assert!(!captured.contains("synthetic-actor-"));
}

#[tokio::test]
async fn managed_client_limits_resume_compact_and_stop_at_visible_output_limit() {
    use crate::protocol::events::AgentStreamEvent;
    use aion_agent::session::SessionManager;
    use axum::{Json, Router, routing::post};
    const MODEL: &str = "gpt-6.3-astra";
    let mode = OpenAiApiMode::Responses;
    let dir = tempfile::tempdir().unwrap();
    let mut cfg = config(dir.path(), mode);
    cfg.model = MODEL.into();
    let sessions = SessionManager::new(cfg.session_directory.clone(), 100);
    let mut saved = sessions
        .create("openai", MODEL, dir.path().to_str().unwrap(), Some("limits"))
        .unwrap();
    // The saved usage crosses the automatic threshold. Together the turns
    // estimate to 925k tokens: above the 922k input limit, below the window.
    for id in ["early-turn", "recent-turn"] {
        let mut turn = Message::new(
            Role::User,
            vec![ContentBlock::Text {
                text: format!("{id} {}", "a".repeat(1_850_000)),
            }],
        );
        turn.turn_id = Some(id.into());
        saved.messages.push(turn);
    }
    saved.context_state.context_usage = 915_000;
    sessions.save(&saved).unwrap();
    let calls = Arc::new(Mutex::new(Vec::new()));
    let app = Router::new().route(
        "/v1/responses",
        post({
            let calls = calls.clone();
            move |Json(body): Json<Value>| {
                let mut sent = calls.lock().unwrap();
                sent.push(body);
                let data = match sent.len() {
                    1 => format!("{}{}", text(mode, "<summary>kept fact</summary>"), done(mode)),
                    2 => format!("{}{}", text(mode, "OK"), done(mode)),
                    3 => format!(
                        "{}data: {}\n\ndata: {}\n\n",
                        text(mode, "partial answer"),
                        json!({"type":"response.output_item.done","item":{
                            "type":"function_call","name":"Write","id":"unfinished-item","call_id":"never-run",
                            "arguments":"{\"file_path\":"
                        }}),
                        json!({
                            "type":"response.incomplete", "response":{"status":"incomplete",
                            "incomplete_details":{"reason":"max_output_tokens"}, "output":[],
                            "usage":{"input_tokens":21,"output_tokens":8}}
                        })
                    ),
                    _ => format!(
                        "data: {}\n\n",
                        json!({
                            "type":"response.incomplete","response":{"status":"incomplete",
                            "incomplete_details":{"reason":"max_output_tokens"},"output":[],
                            "usage":{"input_tokens":25,"output_tokens":4}}
                        })
                    ),
                };
                async move { ([("content-type", "text/event-stream")], data) }
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let resolver = Arc::new(Resolver {
        endpoint: format!("http://{}", listener.local_addr().unwrap()),
        lifetime: watch::channel(false).0,
        resolutions: AtomicUsize::new(0),
    });
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let provider = ManagedProvider::bind(resolver, "owner".into(), "original-provider".into(), MODEL.into(), mode)
        .await
        .unwrap();
    let manager = AionrsAgentManager::new_with_managed_provider(
        "limits".into(),
        dir.path().to_string_lossy().into(),
        cfg,
        Some(saved),
        vec![],
        Some(provider),
    )
    .await
    .unwrap();
    let mut events = manager.subscribe();
    manager.send_message(message()).await.unwrap();
    let status = std::iter::from_fn(|| events.try_recv().ok())
        .find_map(|event| match event {
            AgentStreamEvent::AcpContextUsage(value) => Some(value),
            _ => None,
        })
        .unwrap();
    assert_eq!(status, json!({"model_id":MODEL, "size":1_050_000, "used":11}));
    let error = manager.send_message(message()).await.unwrap_err();
    assert_eq!(
        error.code(),
        Some(openh3_api_types::AgentErrorCode::UserLlmProviderContextTooLarge)
    );
    assert!(error.stream_error().detail.as_deref().unwrap().contains("output_limit"));
    let partial = sessions.load("limits").unwrap();
    assert_eq!(
        (partial.total_usage.input_tokens, partial.total_usage.output_tokens),
        (41, 10)
    );
    assert!(
        partial.context_state.context_usage < 29,
        "abandoned tools do not occupy context"
    );
    let empty = manager.send_message(message()).await.unwrap_err();
    assert!(empty.stream_error().detail.as_deref().unwrap().contains("output_limit"));
    let sent = calls.lock().unwrap();
    assert_eq!(sent.len(), 4, "never resubmit capped responses, including empty ones");
    let resumed = sent[3]["input"].to_string();
    assert!(resumed.contains("partial answer") && !resumed.contains("never-run"));
    assert!(
        sent[0]["max_output_tokens"]
            .as_u64()
            .is_some_and(|n| n > 0 && n < 128_000)
    );
    let compact_input = sent[0]["input"].to_string();
    assert!(compact_input.contains("early-turn"));
    assert!(!compact_input.contains("recent-turn") && !compact_input.contains("Reply OK"));
    let next_input = sent[1]["input"].to_string();
    assert!(next_input.contains("kept fact") && !next_input.contains("early-turn"));
    assert!(next_input.contains("recent-turn") && next_input.contains("Reply OK"));
    assert!(sent[1..].iter().all(|body| body.get("max_output_tokens").is_none()));
    let persisted = sessions.load("limits").unwrap();
    assert_eq!(
        (persisted.total_usage.input_tokens, persisted.total_usage.output_tokens),
        (66, 14)
    );
    assert_eq!(
        persisted.messages.len(),
        partial.messages.len() + 1,
        "no empty assistant"
    );
    assert_eq!(persisted.context_state.compact_count, 1);
    assert!(
        serde_json::to_string(&persisted.messages)
            .unwrap()
            .contains("partial answer")
    );
    server.abort();
}

#[tokio::test]
async fn account_cancellation_stops_whole_turn_during_tool_approval() {
    use axum::{Router, routing::post};
    let dir = tempfile::tempdir().unwrap();
    let output = dir.path().join("must-not-exist.txt");
    let mode = OpenAiApiMode::ChatCompletions;
    let body = tool_round(
        mode,
        "Write",
        json!({"file_path":output.to_string_lossy(),"content":"must not write"}),
    );
    let calls = Arc::new(AtomicUsize::new(0));
    let app = Router::new().route(
        "/{*path}",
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
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let resolver = Arc::new(Resolver {
        endpoint,
        lifetime: watch::channel(false).0,
        resolutions: AtomicUsize::new(0),
    });
    let provider = ManagedProvider::bind(
        resolver.clone(),
        "owner".into(),
        "original-provider".into(),
        "test-model".into(),
        mode,
    )
    .await
    .unwrap();
    let mut cfg = config(dir.path(), mode);
    cfg.session_mode = Some("default".into());
    let manager = Arc::new(
        AionrsAgentManager::new_with_managed_provider(
            "tool-wait".into(),
            dir.path().to_string_lossy().into(),
            cfg,
            None,
            vec![],
            Some(provider),
        )
        .await
        .unwrap(),
    );
    let mut events = manager.subscribe();
    let running = tokio::spawn({
        let manager = manager.clone();
        async move { manager.send_message(message()).await }
    });
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if !manager.get_confirmations().is_empty() {
                break;
            }
            events.recv().await.unwrap();
        }
    })
    .await
    .unwrap();
    assert!(!running.is_finished());
    resolver.lifetime.send_replace(true);
    tokio::time::timeout(Duration::from_secs(2), running)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert!(!output.exists());
    assert!(manager.get_confirmations().is_empty());
    server.abort();
}

#[tokio::test]
async fn partial_tcp_disconnect_after_text_or_terminal_is_not_replayed() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    for mode in [OpenAiApiMode::ChatCompletions, OpenAiApiMode::Responses] {
        for terminal in [false, true] {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let endpoint = format!("http://{}", listener.local_addr().unwrap());
            let calls = Arc::new(AtomicUsize::new(0));
            let server = tokio::spawn({
                let calls = calls.clone();
                async move {
                    loop {
                        let (mut socket, _) = listener.accept().await.unwrap();
                        let mut received = Vec::new();
                        let mut buffer = [0; 8192];
                        while !received.windows(4).any(|w| w == b"\r\n\r\n") {
                            let n = socket.read(&mut buffer).await.unwrap();
                            if n == 0 {
                                break;
                            }
                            received.extend_from_slice(&buffer[..n]);
                        }
                        calls.fetch_add(1, Ordering::SeqCst);
                        let finish = if mode == OpenAiApiMode::ChatCompletions {
                            "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n"
                        } else {
                            done(mode)
                        };
                        let body = format!("{}{}", text(mode, "partial"), if terminal { finish } else { "" });
                        socket.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: 999999\r\nConnection: close\r\n\r\n{body}").as_bytes()).await.unwrap();
                        socket.shutdown().await.unwrap();
                    }
                }
            });
            let resolver = Arc::new(Resolver {
                endpoint,
                lifetime: watch::channel(false).0,
                resolutions: AtomicUsize::new(0),
            });
            let provider = ManagedProvider::bind(
                resolver,
                "owner".into(),
                "original-provider".into(),
                "test-model".into(),
                mode,
            )
            .await
            .unwrap();
            let dir = tempfile::tempdir().unwrap();
            let manager = AionrsAgentManager::new_with_managed_provider(
                "disconnect".into(),
                dir.path().to_string_lossy().into(),
                config(dir.path(), mode),
                None,
                vec![],
                Some(provider),
            )
            .await
            .unwrap();
            assert_eq!(
                tokio::time::timeout(Duration::from_secs(5), manager.send_message(message()))
                    .await
                    .unwrap()
                    .is_ok(),
                terminal && mode == OpenAiApiMode::Responses,
                "Responses terminal completes the model response; Chat finish_reason alone requires clean EOF"
            );
            assert_eq!(calls.load(Ordering::SeqCst), 1);
            server.abort();
        }
    }
}

#[tokio::test]
async fn cancellation_closes_upstream_even_when_shared_consumer_stops_reading() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let closed = Arc::new(tokio::sync::Notify::new());
    let server = tokio::spawn({
        let closed = closed.clone();
        async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut buffer = [0; 8192];
            let mut request = Vec::new();
            while !request.windows(4).any(|w| w == b"\r\n\r\n") {
                let n = socket.read(&mut buffer).await.unwrap();
                request.extend_from_slice(&buffer[..n]);
            }
            let body = text(OpenAiApiMode::ChatCompletions, "buffered").repeat(300);
            socket
                .write_all(
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: 999999\r\n\r\n{body}"
                    )
                    .as_bytes(),
                )
                .await
                .unwrap();
            loop {
                match socket.read(&mut buffer).await {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {}
                }
            }
            closed.notify_one();
        }
    });
    let resolver = Arc::new(Resolver {
        endpoint,
        lifetime: watch::channel(false).0,
        resolutions: AtomicUsize::new(0),
    });
    let provider = ManagedProvider::bind(
        resolver.clone(),
        "owner".into(),
        "original-provider".into(),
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
    let receiver = provider.stream(&request).await.unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        while receiver.len() < 64 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    resolver.lifetime.send_replace(true);
    tokio::time::timeout(Duration::from_secs(2), closed.notified())
        .await
        .unwrap();
    assert_eq!(resolver.resolutions.load(Ordering::SeqCst), 1);
    drop(receiver);
    server.await.unwrap();
}

#[tokio::test]
async fn managed_bootstrap_never_replays_ambiguous_paid_requests() {
    use axum::{Router, http::StatusCode, routing::post};
    for mode in [OpenAiApiMode::ChatCompletions, OpenAiApiMode::Responses] {
        let reasoning = if mode == OpenAiApiMode::Responses {
            json!({"type":"response.reasoning_summary_text.delta","delta":"think"})
        } else {
            json!({"choices":[{"delta":{"reasoning_content":"think"},"finish_reason":null}]})
        };
        let mut cases = vec![
            (
                200,
                "application/json",
                r#"{"error":{"message":"synthetic-secret failure"}}"#.into(),
            ),
            (200, "text/event-stream", "".into()),
            (200, "text/event-stream", "data: [DONE]\n\n".into()),
            (
                200,
                "text/event-stream",
                format!("{}{}", text(mode, " \n\t"), done(mode)),
            ),
            (200, "text/event-stream", text(mode, "partial")),
            (
                200,
                "text/event-stream",
                format!(
                    "{}data: {{\"type\":\"error\",\"error\":{{\"message\":\"upstream stream failed\"}}}}\n\n",
                    text(mode, "partial")
                ),
            ),
            (200, "text/event-stream", format!("data: {reasoning}\n\n{}", done(mode))),
            (200, "text/event-stream", format!("data: broken-json\n\n{}", done(mode))),
            (200, "text/event-stream", tool_round(mode, "", json!({}))),
            (
                200,
                "text/event-stream",
                format!("{}{}", text(mode, "partial"), tool_round(mode, "", json!({}))),
            ),
        ];
        if mode == OpenAiApiMode::ChatCompletions {
            cases.push((
                200,
                "text/event-stream",
                format!(
                    "{}data: {{\"choices\":[{{\"delta\":{{}},\"finish_reason\":\"tool_calls\"}}]}}\n\n",
                    text(mode, "partial")
                ),
            ));
        }
        for (status, content_type, body) in cases {
            let calls = Arc::new(AtomicUsize::new(0));
            let app = Router::new().route(
                "/{*path}",
                post({
                    let calls = calls.clone();
                    move || {
                        calls.fetch_add(1, Ordering::SeqCst);
                        let body = body.clone();
                        async move {
                            (
                                StatusCode::from_u16(status).unwrap(),
                                [("content-type", content_type)],
                                body,
                            )
                        }
                    }
                }),
            );
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let endpoint = format!("http://{}", listener.local_addr().unwrap());
            let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
            let resolver = Arc::new(Resolver {
                endpoint,
                lifetime: watch::channel(false).0,
                resolutions: AtomicUsize::new(0),
            });
            let provider = ManagedProvider::bind(
                resolver,
                "owner".into(),
                "original-provider".into(),
                "test-model".into(),
                mode,
            )
            .await
            .unwrap();
            let dir = tempfile::tempdir().unwrap();
            let manager = AionrsAgentManager::new_with_managed_provider(
                "managed".into(),
                dir.path().to_string_lossy().into(),
                config(dir.path(), mode),
                None,
                vec![],
                Some(provider),
            )
            .await
            .unwrap();
            let result = tokio::time::timeout(Duration::from_secs(10), manager.send_message(message()))
                .await
                .unwrap();
            assert!(result.is_err(), "ambiguous response must fail status={status}");
            assert_eq!(calls.load(Ordering::SeqCst), 1, "no hidden engine/provider replay");
            server.abort();
        }
    }
}

#[tokio::test]
async fn managed_malformed_payloads_fail_before_normalization() {
    use axum::{Router, routing::post};
    for mode in [OpenAiApiMode::ChatCompletions, OpenAiApiMode::Responses] {
        for defect in ["invalid_json", "missing_id", "missing_arguments", "broken_frame"] {
            let malformed = if mode == OpenAiApiMode::Responses {
                let mut item =
                    json!({"type":"function_call","id":"item-bad","call_id":"call-bad","name":"Read","arguments":"{}"});
                if defect == "invalid_json" {
                    item["arguments"] = json!("{");
                }
                if defect == "missing_id" {
                    item.as_object_mut().unwrap().remove("call_id");
                }
                if defect == "missing_arguments" {
                    item.as_object_mut().unwrap().remove("arguments");
                }
                format!(
                    "data: {}\n\n{}",
                    json!({"type":"response.output_item.done","item":item}),
                    done(mode)
                )
            } else {
                let mut call =
                    json!({"index":0,"id":"call-bad","type":"function","function":{"name":"Read","arguments":"{}"}});
                if defect == "invalid_json" {
                    call["function"]["arguments"] = json!("{");
                }
                if defect == "missing_id" {
                    call.as_object_mut().unwrap().remove("id");
                }
                if defect == "missing_arguments" {
                    call["function"].as_object_mut().unwrap().remove("arguments");
                }
                format!(
                    "data: {}\n\ndata: {{\"choices\":[{{\"delta\":{{}},\"finish_reason\":\"tool_calls\"}}]}}\n\ndata: [DONE]\n\n",
                    json!({"choices":[{"delta":{"tool_calls":[call]},"finish_reason":null}]})
                )
            };
            let first = if defect == "broken_frame" {
                format!("{}data: broken-json\n\n{}", text(mode, "partial text"), done(mode))
            } else {
                format!("{}{}", text(mode, "partial text"), malformed)
            };
            let calls = Arc::new(AtomicUsize::new(0));
            let app = Router::new().route(
                "/{*path}",
                post({
                    let calls = calls.clone();
                    move || {
                        let n = calls.fetch_add(1, Ordering::SeqCst);
                        let body = if n == 0 {
                            first.clone()
                        } else {
                            format!("{}{}", text(mode, "OK"), done(mode))
                        };
                        async move { ([("content-type", "text/event-stream")], body) }
                    }
                }),
            );
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let endpoint = format!("http://{}", listener.local_addr().unwrap());
            let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
            let resolver = Arc::new(Resolver {
                endpoint,
                lifetime: watch::channel(false).0,
                resolutions: AtomicUsize::new(0),
            });
            let provider = ManagedProvider::bind(
                resolver,
                "owner".into(),
                "original-provider".into(),
                "test-model".into(),
                mode,
            )
            .await
            .unwrap();
            let dir = tempfile::tempdir().unwrap();
            let manager = AionrsAgentManager::new_with_managed_provider(
                format!("review-{defect}"),
                dir.path().to_string_lossy().into(),
                config(dir.path(), mode),
                None,
                vec![],
                Some(provider),
            )
            .await
            .unwrap();
            let result = tokio::time::timeout(Duration::from_secs(10), manager.send_message(message()))
                .await
                .unwrap();
            let error = result.expect_err("malformed payload must fail before normalization");
            assert_eq!(
                error.to_string(),
                "The account response could not be parsed",
                "mode={mode:?} defect={defect}"
            );
            assert_eq!(
                error.code(),
                Some(openh3_api_types::AgentErrorCode::UserAgentProtocolParseError)
            );
            let diagnostic: Value = serde_json::from_str(error.stream_error().detail.as_deref().unwrap()).unwrap();
            assert_eq!(diagnostic["reason"], "invalid");
            assert_eq!(diagnostic["stage"], "streaming");
            assert_eq!(diagnostic["protocol"], protocol_name(mode));
            assert!(!format!("{error:?}").contains("partial text"));
            assert_eq!(
                calls.load(Ordering::SeqCst),
                1,
                "mode={mode:?} defect={defect} must never replay"
            );
            server.abort();
        }
    }
}

#[tokio::test]
async fn managed_empty_object_tools_and_lifecycle_frames_are_valid() {
    use axum::{Json, Router, routing::post};
    for mode in [OpenAiApiMode::ChatCompletions, OpenAiApiMode::Responses] {
        let first = if mode == OpenAiApiMode::Responses {
            let item = json!({"type":"function_call","id":"item-1","call_id":"call-1","name":"EnterPlanMode","arguments":"{}"});
            [
                json!({"type":"response.created","response":{"status":"in_progress"}}),
                json!({"type":"response.output_item.added","item":{"type":"function_call","id":"item-1","call_id":"call-1","name":"EnterPlanMode","arguments":""}}),
                json!({"type":"response.function_call_arguments.delta","item_id":"item-1","delta":"{"}),
                json!({"type":"response.function_call_arguments.delta","item_id":"item-1","delta":"}"}),
                json!({"type":"response.output_item.done","item":item}),
                json!({"type":"response.completed","response":{"status":"completed","output":[item]}}),
            ].iter().map(|event| format!("data: {event}\n\n")).collect::<String>()
        } else {
            [
                json!({"choices":[{"delta":{"role":"assistant"},"finish_reason":null}]}),
                json!({"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call-1","type":"function","function":{"name":"EnterPlanMode","arguments":"{"}}]},"finish_reason":null}]}),
                json!({"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"","arguments":"}"}}]},"finish_reason":null}]}),
                json!({"choices":[{"delta":{},"finish_reason":"tool_calls"}]}),
                json!({"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":2}}),
            ].iter().map(|event| format!("data: {event}\n\n")).collect::<String>() // finish_reason + clean EOF
        };
        let calls = Arc::new(AtomicUsize::new(0));
        let app = Router::new().route(
            "/{*path}",
            post({
                let calls = calls.clone();
                move |Json(body): Json<Value>| {
                    let n = calls.fetch_add(1, Ordering::SeqCst);
                    let response = if n == 0 {
                        first.clone()
                    } else {
                        assert!(
                            body.to_string().contains("Entered plan mode"),
                            "valid no-argument tool must actually execute"
                        );
                        format!("{}{}", text(mode, "OK"), done(mode))
                    };
                    async move { ([("content-type", "text/event-stream")], response) }
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let resolver = Arc::new(Resolver {
            endpoint,
            lifetime: watch::channel(false).0,
            resolutions: AtomicUsize::new(0),
        });
        let provider = ManagedProvider::bind(
            resolver,
            "owner".into(),
            "original-provider".into(),
            "test-model".into(),
            mode,
        )
        .await
        .unwrap();
        let dir = tempfile::tempdir().unwrap();
        let manager = AionrsAgentManager::new_with_managed_provider(
            "no-args".into(),
            dir.path().to_string_lossy().into(),
            config(dir.path(), mode),
            None,
            vec![],
            Some(provider),
        )
        .await
        .unwrap();
        tokio::time::timeout(Duration::from_secs(5), manager.send_message(message()))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        server.abort();
    }
}
