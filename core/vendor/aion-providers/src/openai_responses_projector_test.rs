use super::*;

#[cfg(test)]
mod tests {
    use aion_types::tool::ToolDef;
    use serde_json::json;

    use super::*;

    fn request(messages: Vec<Message>, tools: Vec<ToolDef>) -> LlmRequest {
        LlmRequest {
            model: "gpt-5.6-sol".to_string(),
            system: "Be helpful".to_string(),
            messages,
            tools,
            max_tokens: Some(4096),
            thinking: None,
            reasoning_effort: Some("high".to_string()),
        }
    }

    fn tool() -> ToolDef {
        ToolDef {
            name: "get_weather".to_string(),
            description: "Get weather".to_string(),
            input_schema: json!({
                "type": "object",
                "properties": {"city": {"type": "string"}},
                "required": ["city"]
            }),
            deferred: false,
        }
    }

    #[test]
    fn projects_responses_request_fields_and_flat_function_tools() {
        let messages = vec![Message::new(
            Role::User,
            vec![ContentBlock::Text {
                text: "Weather?".to_string(),
            }],
        )];

        let body =
            OpenAiResponsesProjector::project(&request(messages, vec![tool()]), &ProviderCompat::openai_defaults())
                .expect("Responses body should project");

        assert_eq!(body["model"], "gpt-5.6-sol");
        assert_eq!(body["instructions"], "Be helpful");
        assert_eq!(body["max_output_tokens"], 4096);
        assert_eq!(body["reasoning"]["effort"], "high");
        assert_eq!(body["store"], false);
        assert_eq!(body["include"], json!(["reasoning.encrypted_content"]));
        assert_eq!(
            body["input"][0]["content"][0],
            json!({"type": "input_text", "text": "Weather?"})
        );
        assert_eq!(body["tools"][0]["type"], "function");
        assert_eq!(body["tools"][0]["name"], "get_weather");
        assert_eq!(body["tools"][0]["strict"], false);
        assert!(body["tools"][0].get("function").is_none());
        assert!(body.get("messages").is_none());
        assert!(body.get("max_tokens").is_none());
        assert!(body.get("reasoning_effort").is_none());
    }

    #[test]
    fn reused_tool_ids_cannot_borrow_outputs_from_other_rounds() {
        let call = || {
            Message::new(
                Role::Assistant,
                vec![ContentBlock::ToolUse {
                    id: "reused".into(),
                    name: "Write".into(),
                    input: json!({}),
                    extra: None,
                }],
            )
        };
        let reply = |value: &str| {
            Message::new(
                Role::User,
                vec![ContentBlock::ToolResult {
                    tool_use_id: "reused".into(),
                    content: value.into(),
                    is_error: value == "unknown",
                }],
            )
        };
        let history = [
            reply("orphan"),
            call(),
            reply("saved"),
            call(),
            reply("unknown"),
            call(),
        ];
        let wire = project_input(&history, &ProviderCompat::openai_defaults());
        assert_eq!(wire.len(), 4, "{wire:?}");
        assert_eq!(wire[0]["call_id"], "reused");
        assert_eq!(wire[1]["output"], "saved");
        assert_eq!(wire[2]["call_id"], "reused");
        assert_eq!(wire[3]["output"], "unknown");
    }

    #[test]
    fn replays_reasoning_function_call_and_function_output_items() {
        let reasoning = json!({
            "id": "rs_1",
            "type": "reasoning",
            "encrypted_content": "encrypted",
            "content": [],
            "vendor_extension": {"token": "fixture"},
            "summary": []
        });
        let function_call = json!({
            "id": "fc_1",
            "type": "function_call",
            "status": "completed",
            "call_id": "call_1",
            "name": "get_weather",
            "namespace": "custom",
            "arguments": "{\"city\":\"Hangzhou\"}"
        });
        let extra = json!({
            (PROVIDER_ITEM_OWNER): {
                "function_call": function_call.clone()
            }
        });
        let messages = vec![
            Message::new(
                Role::Assistant,
                vec![
                    ContentBlock::ProviderItem {
                        provider: PROVIDER_ITEM_OWNER.to_string(),
                        item: reasoning.clone(),
                    },
                    ContentBlock::ToolUse {
                        id: "call_1".to_string(),
                        name: "get_weather".to_string(),
                        input: json!({"city": "Hangzhou"}),
                        extra: Some(extra),
                    },
                ],
            ),
            Message::new(
                Role::User,
                vec![ContentBlock::ToolResult {
                    tool_use_id: "call_1".to_string(),
                    content: "sunny".to_string(),
                    is_error: false,
                }],
            ),
        ];

        let body =
            OpenAiResponsesProjector::project(&request(messages, vec![tool()]), &ProviderCompat::openai_defaults())
                .expect("Responses body should project");

        assert_eq!(body["input"][0], reasoning);
        assert_eq!(body["input"][1], function_call);
        assert_eq!(
            body["input"][2],
            json!({"type": "function_call_output", "call_id": "call_1", "output": "sunny"})
        );
    }

    #[test]
    fn ignores_opaque_items_owned_by_other_providers() {
        let messages = vec![Message::new(
            Role::Assistant,
            vec![ContentBlock::ProviderItem {
                provider: "other".to_string(),
                item: json!({"type": "reasoning", "id": "rs_other"}),
            }],
        )];

        let body =
            OpenAiResponsesProjector::project(&request(messages, Vec::new()), &ProviderCompat::openai_defaults())
                .expect("Responses body should project");

        assert_eq!(body["input"], json!([]));
    }

    #[test]
    fn projects_native_audio_inside_its_user_message() {
        let audio = json!({
            "type": "input_audio",
            "audio_url": "data:audio/wav;base64,UklGRg=="
        });
        let messages = vec![Message::new(
            Role::User,
            vec![
                ContentBlock::Text {
                    text: "Summarize this recording".to_string(),
                },
                ContentBlock::ProviderItem {
                    provider: PROVIDER_ITEM_OWNER.to_string(),
                    item: audio.clone(),
                },
            ],
        )];

        let body =
            OpenAiResponsesProjector::project(&request(messages, Vec::new()), &ProviderCompat::openai_defaults())
                .expect("Responses body should project");

        assert_eq!(body["input"].as_array().unwrap().len(), 1);
        assert_eq!(body["input"][0]["role"], "user");
        assert_eq!(body["input"][0]["content"][0]["type"], "input_text");
        assert_eq!(body["input"][0]["content"][1], audio);
    }

    #[test]
    fn replays_native_video_reference_calls_and_outputs_in_order() {
        let video_reference = json!({
            "type": "input_video_reference",
            "execution": "client",
            "video_id": "clip-1"
        });
        let metadata_call = json!({
            "type": "video_metadata_call",
            "call_id": "call_meta",
            "video_id": "clip-1"
        });
        let metadata_output = json!({
            "type": "video_metadata_call_output",
            "execution": "client",
            "call_id": "call_meta",
            "output": {
                "duration_seconds": 2,
                "width": 640,
                "height": 360,
                "source_fps": 24,
                "has_audio": false
            }
        });
        let read_call = json!({
            "type": "video_read_call",
            "id": "vrc_1",
            "call_id": "call_read",
            "execution": "client",
            "status": "completed",
            "video_id": "clip-1",
            "start_seconds": 0,
            "end_seconds": 1,
            "modalities": ["frames"],
            "frames": {"fps": 1, "size": {"width": 320, "height": 180}},
            "compression": 0.05
        });
        let read_output = json!({
            "type": "video_read_call_output",
            "execution": "client",
            "call_id": "call_read",
            "status": "completed",
            "output": {"frames": [{"timestamp_seconds": 0, "image_url": "data:image/jpeg;base64,AA=="}]}
        });
        let video_tool = ToolDef {
            name: "video_read".to_string(),
            description: "Read selected video frames".to_string(),
            input_schema: json!({"type": "object"}),
            deferred: false,
        };
        let messages = vec![
            Message::new(
                Role::User,
                vec![
                    ContentBlock::Text {
                        text: "Describe this clip".to_string(),
                    },
                    ContentBlock::ProviderItem {
                        provider: PROVIDER_ITEM_OWNER.to_string(),
                        item: video_reference.clone(),
                    },
                ],
            ),
            Message::new(
                Role::Assistant,
                vec![
                    ContentBlock::ProviderItem {
                        provider: PROVIDER_ITEM_OWNER.to_string(),
                        item: metadata_call.clone(),
                    },
                    ContentBlock::ProviderItem {
                        provider: PROVIDER_ITEM_OWNER.to_string(),
                        item: metadata_output.clone(),
                    },
                    ContentBlock::ProviderItem {
                        provider: PROVIDER_ITEM_OWNER.to_string(),
                        item: read_call.clone(),
                    },
                    ContentBlock::ProviderItem {
                        provider: PROVIDER_ITEM_OWNER.to_string(),
                        item: read_output.clone(),
                    },
                ],
            ),
        ];

        let mut compat = ProviderCompat::openai_defaults();
        compat.transport.openai_api_mode = Some(aion_config::compat::OpenAiApiMode::Responses);
        let (body, _) = crate::projector::project_managed(&request(messages, vec![video_tool]), &compat)
            .expect("managed Responses body should project");

        assert_eq!(body["tools"], json!([{"type": "video_read", "execution": "client"}]));
        assert_eq!(
            body["input"],
            json!([
                {
                    "role": "user",
                    "content": [
                        {"type": "input_text", "text": "Describe this clip"},
                        video_reference
                    ]
                },
                metadata_call,
                metadata_output,
                read_call,
                read_output
            ])
        );
    }

    #[test]
    fn byok_video_read_tool_keeps_its_function_schema() {
        let mut video_read = tool();
        video_read.name = "video_read".into();

        let body = OpenAiResponsesProjector::project(
            &request(Vec::new(), vec![video_read]),
            &ProviderCompat::openai_defaults(),
        )
        .expect("BYOK Responses body should project");

        assert_eq!(body["tools"][0]["type"], "function");
        assert_eq!(body["tools"][0]["name"], "video_read");
    }
}
