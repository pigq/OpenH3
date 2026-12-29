use super::*;

const REQUEST_ID: &str = "20261214093354123000000aabbccddAb12Cd34";

#[tokio::test]
async fn managed_output_budget_is_explicit_and_protocol_specific() {
    for (mode, field) in [
        (OpenAiApiMode::Responses, "max_output_tokens"),
        (OpenAiApiMode::ChatCompletions, "max_completion_tokens"),
        (OpenAiApiMode::ChatCompletions, "max_tokens"),
    ] {
        let server = server(successful_stream(mode)).await;
        let mut compat = ProviderCompat::openai_defaults();
        compat.transport.default_max_tokens = Some(8192);
        compat.transport.max_tokens_field = Some(field.into());
        let client = OpenAIProvider::new_managed("synthetic-credential", &server.uri(), mode, compat).unwrap();
        let mut req = request();
        for budget in [None, Some(0), Some(512)] {
            req.max_tokens = budget;
            let mut stream = client.stream(&req).await.unwrap();
            while stream.recv().await.is_some() {}
        }
        let requests = server.received_requests().await.unwrap();
        assert_eq!(requests.len(), 3);
        for (index, post) in requests.iter().enumerate() {
            let body = post.body_json::<Value>().unwrap();
            for key in ["max_tokens", "max_completion_tokens", "max_output_tokens"] {
                assert_eq!(body.get(key), (index == 2 && key == field).then_some(&json!(512)));
            }
        }
    }
}

#[tokio::test]
async fn managed_context_limit_is_terminal_before_and_during_streaming() {
    let error = json!({"code":"context_length_exceeded","message":SENTINEL});
    for (mode, status, first, last) in [
        (
            OpenAiApiMode::ChatCompletions,
            400,
            json!({"choices":[{"delta":{"content":"partial"}}]}),
            json!({"error":error}),
        ),
        (
            OpenAiApiMode::Responses,
            200,
            json!({"type":"response.output_text.delta","delta":"partial"}),
            json!({"type":"response.failed","response":{"error":error}}),
        ),
    ] {
        let server = server(
            ResponseTemplate::new(status)
                .insert_header("x-oneapi-request-id", REQUEST_ID)
                .set_body_json(json!({"error":error})),
        )
        .await;
        let rejected = collect(&provider(&server.uri(), mode)).await.unwrap_err();
        assert!(matches!(rejected, ProviderError::PromptTooLong(_)));
        assert_eq!(rejected.managed_request_id(), Some(REQUEST_ID));
        assert_safe(&format!("{rejected:?}"));
        assert_one(&server).await;
        let events = from_stream(mode, sse(&[first, last])).await;
        failure(&events, "streaming", "context_limit");
        assert_eq!(visible_text(&events), "partial");
    }
}

fn assert_output_limit(events: &[LlmEvent], expected: &str) {
    let Some((LlmEvent::Done { stop_reason, usage }, deltas)) = events.split_last() else {
        panic!("missing output limit: {events:?}");
    };
    assert_eq!(*stop_reason, StopReason::MaxTokens);
    assert_eq!(
        (usage.input_tokens, usage.output_tokens, usage.cache_read_tokens),
        (24, 16, 5)
    );
    assert!(deltas.iter().all(|e| matches!(e, LlmEvent::TextDelta(_))), "{events:?}");
    assert_eq!(visible_text(deltas), expected);
}

#[tokio::test]
async fn responses_output_limit_keeps_only_unseen_text_and_usage_even_with_cut_tools() {
    let cut = json!({"type":"function_call","id":"fc_2","status":"incomplete","arguments":"{"});
    let message = json!({"type":"message","role":"assistant","content":[{"type":"output_text","text":"partial"}]});
    let video = json!({"type":"video_metadata_call","id":"i1","call_id":"m","video_id":"v"});
    let terminal = |output: Value| {
        json!({"type":"response.incomplete","response":{
            "status":"incomplete", "incomplete_details":{"reason":"max_output_tokens"}, "output":output,
            "usage":{"input_tokens":24,"output_tokens":16,"input_tokens_details":{"cached_tokens":5}}
        }})
    };
    let text = json!({"type":"response.output_text.delta","delta":"par"});
    let call = json!({"type":"response.function_call_arguments.delta","output_index":1,"delta":"{"});
    let finished = json!({"type":"response.output_item.done","output_index":2,"item":video});
    let unfinished = json!({"type":"response.output_item.done","output_index":1,"item":cut});
    for (frames, expected) in [
        (vec![terminal(json!([message]))], "partial"),
        (vec![call.clone(), terminal(json!([message]))], "partial"),
        (vec![terminal(json!([cut, message, video]))], "partial"),
        (vec![text.clone(), call.clone(), terminal(json!([]))], "par"),
        (
            vec![text, call, unfinished, finished, terminal(json!([message, cut, video]))],
            "partial",
        ),
        (vec![terminal(json!([cut]))], ""),
        (vec![terminal(json!([]))], ""),
    ] {
        let events = from_stream(OpenAiApiMode::Responses, sse(&frames)).await;
        assert_output_limit(&events, expected);
    }
}

#[tokio::test]
async fn chat_output_limit_keeps_last_delta_and_trailing_usage_without_any_parallel_tools() {
    let first = json!({"choices":[{"delta":{"content":"par","tool_calls":[
        {"index":0,"id":"call_1","function":{"name":"read","arguments":"{}"}},
        {"index":1,"id":"call_2","function":{"name":"read","arguments":"{"}}
    ]}}]});
    let last = json!({"choices":[{"delta":{"content":"tial","tool_calls":[
        {"index":1,"function":{"arguments":"\"path\":"}}
    ]},"finish_reason":"length"}]});
    let cut = json!({"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{"}}]},"finish_reason":"length"}]});
    let empty = json!({"choices":[{"delta":{},"finish_reason":"length"}]});
    let usage = json!({"choices":[],"usage":{"prompt_tokens":24,"completion_tokens":16,"prompt_tokens_details":{"cached_tokens":5}}});
    for (frames, expected) in [
        (vec![first, last, usage.clone()], "partial"),
        (vec![cut, usage.clone()], ""),
        (vec![empty, usage], ""),
    ] {
        for end in ["", "data: [DONE]\n\n"] {
            let events = from_stream(OpenAiApiMode::ChatCompletions, sse(&frames) + end).await;
            assert_output_limit(&events, expected);
        }
    }
}

#[tokio::test]
async fn malformed_or_failed_terminals_do_not_become_output_limits() {
    let cut = json!({"type":"response.output_item.done","output_index":0,"item":{"type":"function_call","status":"incomplete"}});
    for end in [
        json!({"type":"response.completed","response":{"output":[{"type":"function_call","call_id":"c","name":"read","arguments":"{}"}]}}),
        json!({"type":"response.incomplete","response":{"incomplete_details":{"reason":"content_filter"}}}),
    ] {
        let events = from_stream(OpenAiApiMode::Responses, sse(&[cut.clone(), end])).await;
        failure(&events, "streaming", "interrupted");
    }
    let last = json!({"choices":[{"delta":{"content":"partial"},"finish_reason":"length"}]});
    for (end, kind) in [
        (last.clone(), "invalid"),
        (json!({"error":{"code":503,"message":SENTINEL}}), "gateway"),
    ] {
        let events = from_stream(OpenAiApiMode::ChatCompletions, sse(&[last.clone(), end])).await;
        failure(&events, "streaming", kind);
        assert_eq!(visible_text(&events), "partial");
    }
}

#[tokio::test]
async fn only_validated_gateway_headers_correlate_http_and_stream_failures() {
    for (header, expected) in [(REQUEST_ID, Some(REQUEST_ID)), (SENTINEL, None)] {
        for status in [401, 403, 429, 503] {
            let server = server(
                ResponseTemplate::new(status)
                    .insert_header("x-oneapi-request-id", header)
                    .insert_header("retry-after", "180")
                    .set_body_json(json!({"error":{"message": format!("Managed provider request failed, request ID {REQUEST_ID}")}})),
            )
            .await;
            let failure = collect(&provider(&server.uri(), OpenAiApiMode::Responses))
                .await
                .unwrap_err();
            assert_eq!(failure.managed_request_id(), expected);
            assert_safe(&format!("{failure:?} {failure}"));
            assert_one(&server).await;
        }
        let server = server(
            ResponseTemplate::new(200)
                .insert_header("x-oneapi-request-id", header)
                .insert_header("x-request-id", SENTINEL)
                .set_body_raw(format!(": ping\n\nevent: error\ndata: {{\"message\":\"{SENTINEL}\",\"request_id\":\"{REQUEST_ID}\"}}\n\n"), "text/event-stream"),
        )
        .await;
        let events = collect(&provider(&server.uri(), OpenAiApiMode::Responses))
            .await
            .unwrap();
        let [LlmEvent::Error(detail)] = events.as_slice() else {
            panic!("{events:?}")
        };
        let diagnostic = aion_providers::error::ManagedStreamFailure::parse(detail).unwrap();
        assert_eq!(diagnostic.request_id.as_deref(), expected);
        assert_eq!((diagnostic.stage, diagnostic.kind), ("awaiting_output", "gateway"));
        assert_safe(detail);
        assert_one(&server).await;
    }
}

#[tokio::test]
async fn chat_interleaved_tool_ids_survive_once_and_conflicting_calls_are_never_exposed() {
    let start = json!({"choices":[{"delta":{"tool_calls":[
        {"index":0,"id":"call_a","function":{"name":"read","arguments":"{\"path\":"}},
        {"index":1,"id":"call_b","function":{"name":"read","arguments":"{\"path\":"}}
    ]}}]});
    let end = json!({"choices":[{"delta":{"tool_calls":[
        {"index":1,"function":{"arguments":"\"b\"}"}},
        {"index":0,"function":{"arguments":"\"a\"}"}}
    ]},"finish_reason":"tool_calls"}]});
    let body = sse(&[start.clone(), end.clone()]);
    let events = from_stream(OpenAiApiMode::ChatCompletions, body).await;
    assert!(
        matches!(events.as_slice(), [LlmEvent::ToolUse {id:a,input:first,..},LlmEvent::ToolUse {id:b,input:second,..},LlmEvent::Done {stop_reason: StopReason::ToolUse,..}]
        if a=="call_a" && b=="call_b" && first["path"]=="a" && second["path"]=="b")
    );
    for (key, value) in [("id", json!("call_a")), ("index", json!(u64::MAX))] {
        let mut invalid = start.clone();
        invalid["choices"][0]["delta"]["tool_calls"][1][key] = value;
        let events = from_stream(OpenAiApiMode::ChatCompletions, sse(&[invalid, end.clone()])).await;
        failure(&events, "streaming", "invalid");
    }
}

#[tokio::test]
async fn responses_completed_snapshot_text_is_preserved_once_without_private_reasoning() {
    let completed = json!({"type":"response.completed","response":{"status":"completed","output":[
        {"type":"message","role":"assistant","content":[{"type":"output_text","text":"中文"}]}
    ]}});
    for streamed in [false, true] {
        let mut body =
            ": ping\r\nevent: response.created\r\ndata: {\"response\":\r\ndata:{\"status\":\"in_progress\"}}\r\n\r\n"
                .to_owned();
        if streamed {
            body.push_str("event: response.output_text.delta\r\ndata:{\"delta\":\"中文\"}\r\n\r\n");
        }
        body.push_str(&sse(&[completed.clone()]));
        let events = from_stream(OpenAiApiMode::Responses, body).await;
        assert!(matches!(events.as_slice(), [LlmEvent::TextDelta(delta),LlmEvent::Done { .. }] if delta=="中文"));
    }
}

#[tokio::test]
async fn responses_snapshot_appends_only_the_unseen_suffix_across_messages_and_parts() {
    let frames = sse(&[
        json!({"type":"response.output_text.delta","item_id":"msg1","output_index":0,"content_index":0,"delta":"a"}),
        json!({"type":"response.output_text.delta","item_id":"msg1","output_index":0,"content_index":0,"delta":"bc"}),
        json!({"type":"response.completed","response":{"status":"completed","output":[
            {"type":"message","role":"assistant","id":"msg1","content":[
                {"type":"output_text","text":"abcdef"},
                {"type":"output_text","text":"中文"}
            ]},
            {"type":"message","role":"assistant","id":"msg2","content":[
                {"type":"refusal","refusal":"拒绝"}
            ]}
        ]}}),
    ]);
    let events = from_stream(OpenAiApiMode::Responses, frames).await;
    assert!(
        matches!(events.as_slice(), [LlmEvent::TextDelta(first),LlmEvent::TextDelta(second),..,LlmEvent::Done {..}]
        if first == "a" && second == "bc")
    );
    assert_eq!(visible_text(&events), "abcdef中文拒绝");
}

#[tokio::test]
async fn responses_snapshot_never_repeats_whitespace_or_swallows_a_second_message() {
    for prefix in [" \n\t", "答复", "👍"] {
        let frames = sse(&[
            json!({"type":"response.output_text.delta","delta":prefix}),
            json!({"type":"response.completed","response":{"output":[
                {"type":"message","content":[{"type":"output_text","text":prefix}]},
                {"type":"message","content":[{"type":"output_text","text":"第二条"}]}
            ]}}),
        ]);
        let events = from_stream(OpenAiApiMode::Responses, frames).await;
        assert!(matches!(events.last(), Some(LlmEvent::Done { .. })));
        assert_eq!(visible_text(&events), format!("{prefix}第二条"));
    }
}

#[tokio::test]
async fn responses_snapshot_reconciles_refusal_deltas_and_omits_non_assistant_items() {
    let frames = sse(&[
        json!({"type":"response.refusal.delta","delta":"拒"}),
        json!({"type":"response.completed","response":{"output":[
            {"type":"message","role":"user","content":[{"type":"output_text","text":SENTINEL}]},
            {"type":"message","role":"assistant","content":[{"type":"refusal","refusal":"拒绝"}]}
        ]}}),
    ]);
    let events = from_stream(OpenAiApiMode::Responses, frames).await;
    assert_eq!(visible_text(&events), "拒绝");
    assert!(matches!(events.last(), Some(LlmEvent::Done { .. })));
}

#[tokio::test]
async fn responses_snapshot_must_not_overwrite_already_visible_text_or_release_tools_on_conflict() {
    for conflicting in ["a", "altered"] {
        let frames = sse(&[
            json!({"type":"response.output_text.delta","delta":"abc"}),
            json!({"type":"response.completed","response":{"output":[
                {"type":"message","role":"assistant","content":[{"type":"output_text","text":conflicting}]},
                {"type":"function_call","id":"fc_1","call_id":"call_1","name":"read","arguments":"{}"}
            ]}}),
        ]);
        let events = from_stream(OpenAiApiMode::Responses, frames).await;
        failure(&events, "streaming", "invalid");
        assert_eq!(visible_text(&events), "abc");
    }
}

fn visible_text(events: &[LlmEvent]) -> String {
    events
        .iter()
        .filter_map(|event| match event {
            LlmEvent::TextDelta(delta) => Some(delta.as_str()),
            _ => None,
        })
        .collect()
}

#[tokio::test]
async fn unfinished_tool_streams_and_partial_text_end_with_interruption() {
    for (mode, partial, call) in [
        (
            OpenAiApiMode::ChatCompletions,
            json!({"choices":[{"delta":{"content":"partial"}}]}),
            json!({"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"read","arguments":"{}"}}]}}]}),
        ),
        (
            OpenAiApiMode::Responses,
            json!({"type":"response.output_text.delta","delta":"partial"}),
            json!({"type":"response.output_item.done","item":{"type":"function_call","id":"fc_1","call_id":"call_1","name":"read","arguments":"{}"}}),
        ),
    ] {
        let events = from_stream(mode, sse(&[partial, call])).await;
        failure(&events, "streaming", "interrupted");
        assert!(matches!(&events[0], LlmEvent::TextDelta(delta) if delta == "partial"));
    }
}

async fn from_stream(mode: OpenAiApiMode, body: String) -> Vec<LlmEvent> {
    let server = server(
        ResponseTemplate::new(200)
            .insert_header("x-oneapi-request-id", REQUEST_ID)
            .insert_header("x-request-id", SENTINEL)
            .set_body_raw(body, "text/event-stream"),
    )
    .await;
    let events = timeout(DEADLINE, collect(&provider(&server.uri(), mode)))
        .await
        .unwrap()
        .unwrap();
    let requests = server.received_requests().await.unwrap();
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0].method.as_str(), "POST");
    assert_eq!(
        requests[0].url.path(),
        match mode {
            OpenAiApiMode::ChatCompletions => "/v1/chat/completions",
            OpenAiApiMode::Responses => "/v1/responses",
        }
    );
    assert_eq!(requests[0].body_json::<Value>().unwrap()["stream"], true);
    assert_safe(&format!("{events:?}"));
    events
}

fn failure(events: &[LlmEvent], stage: &str, kind: &str) {
    let Some(LlmEvent::Error(message)) = events.last() else {
        panic!("expected a terminal stream error, got {events:?}");
    };
    assert_eq!(
        message,
        &format!("SSE parse error: Managed provider stream failed stage={stage} kind={kind} request_id={REQUEST_ID}")
    );
    assert!(!events[..events.len() - 1].iter().any(|event| {
        matches!(
            event,
            LlmEvent::Error(_) | LlmEvent::Done { .. } | LlmEvent::ToolUse { .. }
        )
    }));
}

#[tokio::test]
async fn comments_do_not_count_as_output_and_errors_cancel_even_with_trailing_success() {
    for mode in [OpenAiApiMode::ChatCompletions, OpenAiApiMode::Responses] {
        let trailing = match mode {
            OpenAiApiMode::ChatCompletions => {
                sse(&[json!({"choices":[{"delta":{"content":"wrong"},"finish_reason":"stop"}]})])
            }
            OpenAiApiMode::Responses => sse(&[
                json!({"type":"response.output_text.delta","delta":"wrong"}),
                json!({"type":"response.completed"}),
            ]),
        };
        for (error, kind) in [
            (json!({"error":{"status":429,"message":SENTINEL}}), "rate_limited"),
            (json!({"status":"429","message":SENTINEL}), "rate_limited"),
            (json!({"code":504,"message":SENTINEL}), "timeout"),
            (json!({"type":"error","code":503,"message":SENTINEL}), "gateway"),
            (
                json!({"type":"response.failed","response":{"error":{"code":"server_error","message":SENTINEL}}}),
                "gateway",
            ),
            (json!({"type":"response.cancelled"}), "cancelled"),
        ] {
            let body = format!(": ping\r\n\r\ndata:{error}\r\n\r\n{trailing}data: [DONE]\n\n");
            let events = from_stream(mode, body).await;
            failure(&events, "awaiting_output", kind);
            assert_eq!(events.len(), 1);
        }
    }
}

#[tokio::test]
async fn partial_tool_calls_stay_private_until_a_valid_terminal() {
    for (mode, first, tool) in [
        (
            OpenAiApiMode::ChatCompletions,
            json!({"choices":[{"delta":{"content":"partial"}}]}),
            json!({"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"read","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}),
        ),
        (
            OpenAiApiMode::Responses,
            json!({"type":"response.output_text.delta","delta":"partial"}),
            json!({"type":"response.output_item.done","item":{"type":"function_call","id":"fc_1","call_id":"call_1","name":"read","arguments":"{}"}}),
        ),
    ] {
        let frames = sse(&[first, tool, json!({"error":{"code":503,"message":SENTINEL}})]);
        let events = from_stream(mode, frames).await;
        failure(&events, "streaming", "gateway");
        assert!(matches!(&events[0], LlmEvent::TextDelta(delta) if delta == "partial"));
        assert_eq!(events.len(), 2);
    }
}

#[tokio::test]
async fn terminal_with_no_visible_answer_fails_even_after_reasoning_or_usage() {
    for (mode, body) in [
        (
            OpenAiApiMode::ChatCompletions,
            sse(&[json!({"choices":[{"delta":{"reasoning":"thinking"},"finish_reason":"stop"}]})]),
        ),
        (
            OpenAiApiMode::Responses,
            sse(&[json!({"type":"response.completed","response":{"usage":{"output_tokens":1}}})]),
        ),
    ] {
        let events = from_stream(mode, format!(": ping\n\n{body}data: [DONE]\n\n")).await;
        failure(&events, "awaiting_output", "invalid");
    }
}

#[tokio::test]
async fn responses_reassembles_interleaved_arguments_and_preserves_output_order_once() {
    let frames = sse(&[
        json!({"type":"response.output_item.added","output_index":0,"item":{"type":"function_call","id":"fc_a","name":"read","call_id":"call_a","arguments":""}}),
        json!({"type":"response.output_item.added","output_index":1,"item":{"type":"function_call","id":"fc_b","name":"read","call_id":"call_b","arguments":""}}),
        json!({"type":"response.function_call_arguments.delta","item_id":"fc_a","output_index":0,"delta":"{\"path\":"}),
        json!({"type":"response.function_call_arguments.delta","item_id":"fc_b","output_index":1,"delta":"{\"path\":\"b\"}"}),
        json!({"type":"response.function_call_arguments.done","item_id":"fc_b","output_index":1,"arguments":"{\"path\":\"b\"}"}),
        json!({"type":"response.function_call_arguments.delta","item_id":"fc_a","output_index":0,"delta":"\"a\"}"}),
        json!({"type":"response.function_call_arguments.done","item_id":"fc_a","output_index":0,"arguments":"{\"path\":\"a\"}"}),
        json!({"type":"response.completed","response":{"status":"completed","output":[]}}),
    ]);
    let events = from_stream(OpenAiApiMode::Responses, frames).await;
    assert!(
        matches!(events.as_slice(),
            [LlmEvent::ToolUse {id: a, input: first, ..}, LlmEvent::ToolUse {id: b, input: second, ..},
             LlmEvent::Done { stop_reason: StopReason::ToolUse, .. }]
             if a == "call_a" && first["path"] == "a" && b == "call_b" && second["path"] == "b"
        ),
        "{events:?}"
    );
}

#[tokio::test]
async fn responses_delivers_client_video_calls_once_only_after_a_consistent_terminal() {
    let meta = json!({"type":"video_metadata_call","id":"i1","call_id":"m","video_id":"v"});
    let read = json!({"type":"video_read_call","id":"i2","call_id":"r","video_id":"v","execution":"client","status":"completed","start_seconds":0,"end_seconds":1,"modalities":["audio"]});
    let first = json!({"type":"response.output_item.done","item":meta});
    let second = json!({"type":"response.output_item.done","item":read});
    let complete = json!({"type":"response.completed","response":{"output":[meta,read],"usage":{"input_tokens":10,"output_tokens":2}}});
    for frames in [
        sse(std::slice::from_ref(&complete)),
        sse(&[first.clone(), second.clone(), complete]),
        sse(&[first.clone(), second.clone(), json!({"type":"response.completed"})]),
    ] {
        let events = from_stream(OpenAiApiMode::Responses, frames).await;
        assert!(
            matches!(events.as_slice(), [
            LlmEvent::ProviderItem { provider, item:a },
            LlmEvent::ProviderItem { item:b, .. },
            LlmEvent::Done { stop_reason: StopReason::ToolUse, .. }
        ] if provider == "openai_responses" && a == &meta && b == &read),
            "{events:?}"
        );
    }
    let mut conflict = read.clone();
    conflict["end_seconds"] = json!(2);
    let function = json!({"type":"function_call","call_id":"f","name":"read","arguments":"{}"});
    for (frames, kind) in [
        (sse(std::slice::from_ref(&first)), "interrupted"),
        (sse(&[first.clone(), json!({"type":"response.failed"})]), "gateway"),
        (
            sse(&[
                first.clone(),
                second,
                json!({"type":"response.completed","response":{"output":[meta,conflict]}}),
            ]),
            "invalid",
        ),
        (
            sse(&[
                first,
                json!({"type":"response.completed","response":{"output":[meta,function]}}),
            ]),
            "invalid",
        ),
        (
            sse(&[json!({"type":"response.output_item.done","item":{"type":"video_read_call","call_id":"r"}})]),
            "invalid",
        ),
    ] {
        let events = from_stream(OpenAiApiMode::Responses, frames).await;
        failure(&events, "streaming", kind);
        assert_eq!(events.len(), 1, "no client call can escape a rejected response");
    }
}

#[tokio::test]
async fn completed_arguments_cannot_authorize_a_failed_tool() {
    let args = json!({"type":"response.function_call_arguments.done","item_id":"fc","output_index":0,"arguments":"{}"});
    let frames = sse(&[
        json!({"type":"response.output_item.added","output_index":0,
            "item":{"type":"function_call","id":"fc","name":"read","call_id":"a","status":"failed"}}),
        args,
        json!({"type":"response.completed","response":{"output":[]}}),
    ]);
    failure(
        &from_stream(OpenAiApiMode::Responses, frames).await,
        "streaming",
        "invalid",
    );
}

#[tokio::test]
async fn responses_reject_malformed_tool_identity_before_later_snapshots_can_replace_it() {
    let item = json!({"type":"function_call","id":"fc_a","name":"read","call_id":"call_a","arguments":"{}"});
    for (key, value) in [("name", json!("")), ("call_id", Value::Null), ("id", json!(17))] {
        let mut invalid = item.clone();
        invalid[key] = value;
        let frames = sse(&[
            json!({"type":"response.output_item.done","output_index":0,"item":invalid}),
            json!({"type":"response.completed","response":{"output":[item]}}),
        ]);
        failure(
            &from_stream(OpenAiApiMode::Responses, frames).await,
            "streaming",
            "invalid",
        );
    }
}

#[tokio::test]
async fn managed_answer_does_not_persist_unusable_reasoning_into_the_next_turn() {
    let malformed = json!({"type":"reasoning","id":"rs","summary":[{"type":"summary_text","text":3}]});
    let valid = json!({"type":"reasoning","id":"rs","summary":[],"encrypted_content":"valid"});
    for final_item in [malformed.clone(), valid.clone()] {
        let frames = sse(&[
            json!({"type":"response.output_item.done","item":malformed}),
            json!({"type":"response.output_text.delta","delta":"ok"}),
            json!({"type":"response.completed","response":{"output":[final_item]}}),
        ]);
        let events = from_stream(OpenAiApiMode::Responses, frames).await;
        assert_eq!(visible_text(&events), "ok");
        let items: Vec<_> = events
            .iter()
            .filter_map(|event| match event {
                LlmEvent::ProviderItem { item, .. } => Some(item),
                _ => None,
            })
            .collect();
        assert_eq!(items, if final_item == valid { vec![&valid] } else { vec![] });
        assert!(matches!(
            events.last(),
            Some(LlmEvent::Done {
                stop_reason: StopReason::EndTurn,
                ..
            })
        ));
    }
}

#[tokio::test]
async fn responses_do_not_resurrect_a_malformed_completed_tool_call() {
    let item = json!({"type":"function_call","id":"fc_a","name":"read","call_id":"call_a","arguments":"{}"});
    for arguments in ["", "[]", "null", "{"] {
        let mut malformed = item.clone();
        malformed["arguments"] = json!(arguments);
        let frames = sse(&[
            json!({"type":"response.output_item.done","output_index":0,"item":malformed}),
            json!({"type":"response.completed","response":{"output":[item]}}),
        ]);
        failure(
            &from_stream(OpenAiApiMode::Responses, frames).await,
            "streaming",
            "invalid",
        );
    }
}

#[tokio::test]
async fn responses_rejects_conflicting_terminal_call_identity_or_arguments() {
    let item = json!({"type":"function_call","id":"fc_a","name":"read","call_id":"call_a","arguments":"{}"});
    for (key, changed) in [("call_id", "call_b"), ("arguments", "{\"path\":\"b\"}"), ("id", "fc_b")] {
        let mut other = item.clone();
        other[key] = json!(changed);
        let frames = sse(&[
            json!({"type":"response.output_item.done","output_index":0,"item":item}),
            json!({"type":"response.completed","response":{"output":[other]}}),
        ]);
        let events = from_stream(OpenAiApiMode::Responses, frames).await;
        failure(&events, "streaming", "invalid");
    }
}
