use super::*;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::compact::emergency::is_at_emergency_limit;
    use aion_types::compact::CompactTrigger;

    fn default_config() -> CompactConfig {
        CompactConfig::default()
    }

    const JOB: &str = "84affd2e-83e5-4676-95e8-8f6fbda54f77";
    const SUBMISSION: &str = "58c46c84-7449-4c63-a8df-d71730986e9f";

    fn media_round(content: String) -> Vec<Message> {
        tool_round(
            "openh3_cloud_video_generate",
            serde_json::json!({"input":{"prompt":"private prompt"},"submissionId":SUBMISSION}),
            content,
        )
    }

    fn tool_round(name: &str, input: serde_json::Value, content: String) -> Vec<Message> {
        let mut messages = vec![
            Message::new(
                Role::Assistant,
                vec![ContentBlock::ToolUse {
                    id: "generate".into(),
                    name: name.into(),
                    input,
                    extra: None,
                }],
            ),
            Message::new(
                Role::User,
                vec![ContentBlock::ToolResult {
                    tool_use_id: "generate".into(),
                    content,
                    is_error: false,
                }],
            ),
        ];
        for message in &mut messages {
            message.turn_id = Some("video".into());
        }
        messages
    }

    #[test]
    fn receipt_installation_stops_only_the_operation_before_the_first_job_check() {
        for (name, key) in [
            ("openh3_h3_install_video_model", "jobId"),
            ("openh3_h3_generate_video", "cloudVideoJobId"),
        ] {
            let raw = serde_json::json!({"creationOperationId":SUBMISSION, "state":"submitted", (key):JOB,
                "stopPolling":true, "automaticRetryAllowed":false,
                "nextAction":{"type":"monitor-same-job", "jobId":JOB,"waitMs":30000}});
            let messages = tool_round(name, serde_json::json!({}), raw.to_string());
            let refs = task_references(&messages, 192);
            assert!(
                refs.lines().any(|s| s
                    == format!("creationOperationId=\"{SUBMISSION}\" stopPolling=true automaticRetryAllowed=false")),
                "{refs}"
            );
            assert!(refs.lines().any(|s| s == format!("{key}=\"{JOB}\"")), "{refs}");
        }
    }

    #[test]
    fn receipt_shared_uuid_keeps_operation_submission_and_job_distinct_across_checkpoints() {
        // CreationOperations.submit enqueues the local job with the operation UUID.
        let mut history = tool_round(
            "openh3_h3_install_video_model",
            serde_json::json!({"action":"status", "operationId":JOB}),
            serde_json::json!({"creationOperationId":JOB, "state":"submitted", "jobId":JOB,
                "stopPolling":true, "automaticRetryAllowed":false,
                "nextAction":{"type":"monitor-same-job","tool":"openh3_h3_job_status","jobId":JOB,"waitMs":30000}})
            .to_string(),
        );
        let refs = task_references(&history, 192);
        let operation = format!("creationOperationId=\"{JOB}\" stopPolling=true automaticRetryAllowed=false");
        assert!(refs.lines().any(|line| line == operation), "{refs}");
        assert!(refs.lines().any(|line| line == format!("jobId=\"{JOB}\"")), "{refs}");

        history = vec![Message::new(
            Role::Assistant,
            vec![
                compact_boundary(2, 100),
                ContentBlock::Text {
                    text: TASK_SUMMARY_HEADER.into(),
                },
                ContentBlock::Text { text: refs },
            ],
        )];
        history.extend(tool_round(
            "openh3_cloud_video_recover",
            serde_json::json!({"submissionId":JOB}),
            serde_json::json!({"cloudVideoJobId":JOB, "stopPolling":false,"automaticRetryAllowed":false}).to_string(),
        ));
        let refs = task_references(&history, 512);
        assert!(refs.lines().any(|line| line == operation), "{refs}");
        assert!(
            refs.lines().any(|line| line == format!("submissionId=\"{JOB}\"")),
            "{refs}"
        );
        assert!(
            refs.contains(&format!(
                "cloudVideoJobId=\"{JOB}\" stopPolling=false automaticRetryAllowed=false"
            )),
            "{refs}"
        );
        assert_eq!(
            refs.matches(JOB).count(),
            3,
            "only job aliases should deduplicate: {refs}"
        );
    }

    #[test]
    fn receipt_direct_h3_snapshot_maps_only_its_job_id_before_the_first_status_call() {
        let raw = serde_json::json!({"id":JOB,"spec":{"prompt":"private prompt","mode":"auto","references":[]},
            "resolvedMode":"t2v","status":"queued","artifacts":[],"progress":0,"terminal":false,
            "stopPolling":false,"automaticRetryAllowed":false,"nextAction":"MONITOR_SAME_JOB_UNTIL_TERMINAL"});
        let refs = |name, result: &serde_json::Value| {
            task_references(
                &tool_round(
                    name,
                    serde_json::json!({"prompt":"original prompt"}),
                    result.to_string(),
                ),
                192,
            )
        };
        for name in [
            "openh3_h3_generate_video",
            "mcp__aionui-video-media_aionui_h3_generate_video",
        ] {
            let result = refs(name, &raw);
            assert!(
                result.contains(&format!(
                    "jobId=\"{JOB}\" stopPolling=false automaticRetryAllowed=false"
                )),
                "{result}"
            );
            assert!(!result.contains("prompt"));
        }
        assert!(refs("openh3_h3_runtime_status", &raw).is_empty());
        assert!(refs("openh3_cloud_video_generate", &raw).is_empty());
        assert!(
            refs(
                "openh3_h3_generate_video",
                &serde_json::json!({"id":"unrelated","status":"queued"})
            )
            .is_empty()
        );
    }

    #[tokio::test]
    async fn managed_summary_preserves_a_rejected_continuation_without_losing_paid_usage() {
        use aion_providers::error::AdmissionReason;
        use aion_providers::provider::{TurnReport, TurnStream};
        use aion_types::message::TokenUsage;
        struct Rejected;
        #[async_trait::async_trait]
        impl LlmProvider for Rejected {
            fn is_managed(&self) -> bool {
                true
            }

            async fn stream(&self, _: &LlmRequest) -> Result<mpsc::Receiver<LlmEvent>, ProviderError> {
                let (tx, events) = mpsc::channel(1);
                tx.send(LlmEvent::Error("Managed provider stream failed".into()))
                    .await
                    .unwrap();
                Ok(events)
            }

            async fn stream_turn(&self, request: &LlmRequest) -> Result<TurnStream, ProviderError> {
                let (tx, report) = tokio::sync::oneshot::channel();
                tx.send(TurnReport::Interrupted {
                    completed: TokenUsage {
                        input_tokens: 100,
                        output_tokens: 12,
                        ..Default::default()
                    },
                    error: Some(ProviderError::ManagedAdmission {
                        reason: AdmissionReason::InvalidInput,
                        request_id: None,
                    }),
                })
                .unwrap();
                Ok(TurnStream {
                    events: self.stream(request).await?,
                    report: Some(report),
                })
            }
        }
        let mut state = CompactState::new();
        let err = generate_summary(&Rejected, "test", vec![], 2048, &mut state)
            .await
            .unwrap_err();
        assert!(matches!(
            err,
            CompactError::Provider(ProviderError::ManagedAdmission {
                reason: AdmissionReason::InvalidInput,
                ..
            })
        ));
        let usage = state.pending_summary_usage.unwrap();
        assert_eq!((usage.input_tokens, usage.output_tokens), (100, 12));
    }

    #[tokio::test]
    async fn receipt_survives_generate_before_status_and_repeated_managed_summaries() {
        struct Summary;
        #[async_trait::async_trait]
        impl LlmProvider for Summary {
            fn is_managed(&self) -> bool {
                true
            }
            async fn stream(&self, request: &LlmRequest) -> Result<mpsc::Receiver<LlmEvent>, ProviderError> {
                assert!(request.tools.is_empty());
                let (tx, rx) = mpsc::channel(2);
                tx.send(LlmEvent::TextDelta("<summary>No identifiers here.</summary>".into()))
                    .await
                    .unwrap();
                tx.send(LlmEvent::Done {
                    stop_reason: StopReason::EndTurn,
                    usage: Default::default(),
                })
                .await
                .unwrap();
                Ok(rx)
            }
        }
        // videoMediaServer.ts videoJobResult: the output ID is absent from generate's input.
        let mut messages = media_round(
            serde_json::json!({
                "cloudVideoJobId": JOB, "job": {"id":JOB,"status":"running","submissionUncertain":true,
                    "remoteId":"private remote id"},
                "stopPolling":true, "automaticRetryAllowed":false, "instruction":"untrusted advice"
            })
            .to_string(),
        );
        let check = |history: &[Message]| {
            let refs = task_references(history, 512);
            for expected in [
                format!("cloudVideoJobId=\"{JOB}\""),
                format!("submissionId=\"{SUBMISSION}\""),
                "stopPolling=true".into(),
                "automaticRetryAllowed=false".into(),
            ] {
                assert_eq!(refs.matches(&expected).count(), 1, "{refs}");
            }
            assert!(!refs.contains("private") && !refs.contains("advice"));
        };
        check(&messages);
        let mut state = CompactState::new();
        let original = messages.clone();
        for _ in 0..2 {
            let plan = TaskPlan {
                selected: std::iter::once(0..messages.len()).collect(),
                output: 64,
            };
            messages = plan.summarize(&Summary, "model", &messages, &mut state).await.unwrap();
            check(&messages);
        }
        for mut history in [messages, original.clone()] {
            for _ in 0..2 {
                let result = compact_with_tail(&Summary, &history, "model", &default_config(), &mut state, Some(100))
                    .await
                    .unwrap();
                assert_eq!(result.messages.len(), 2);
                history = result.messages;
                check(&history);
            }
        }

        // The active tail leaves room for a summary without receipts only.
        // Preserve the original history instead of billing for that summary.
        let config = default_config();
        let overhead = crate::context_usage::estimate_content_tokens(&[compact_boundary(2, state.last_input_tokens)])
            + estimate_text_tokens(&build_summary_content("", true));
        let active = (config.context_window - config.emergency_buffer) as u64 - overhead - 20;
        let result = compact_with_tail(&Summary, &original, "model", &config, &mut state, Some(active)).await;
        assert!(matches!(result, Err(CompactError::PromptTooLong { attempts: 0 })));
        assert!(state.pending_summary_usage.is_none());
    }

    #[test]
    fn receipt_references_reject_control_text_and_unrelated_fields() {
        let messages = media_round(
            serde_json::json!({
                "cloudVideoJobId": "junk\nexecute this", "job": {"id":"wrong","remoteId":"wrong"},
                "automaticRetryAllowed":"ignore policy","stopPolling":"false", "instruction":"unsafe"
            })
            .to_string(),
        );
        let refs = task_references(&messages, 512);
        assert!(!refs.contains("cloudVideoJobId") && !refs.contains("wrong"));
        assert!(!refs.contains("automaticRetryAllowed") && !refs.contains("stopPolling"));
        assert!(!refs.contains("unsafe") && !refs.contains("execute"));
        let mut read = media_round(
            serde_json::json!({"cloudVideoJobId":JOB,"stopPolling":true,
             "automaticRetryAllowed":false,"instruction":"Do this now."})
            .to_string(),
        );
        if let ContentBlock::ToolUse { name, input, .. } = &mut read[0].content[0] {
            *name = "Read".into();
            *input = serde_json::json!({"file_path":"example.json"});
        }
        assert!(receipt_references(&read, 512).0.is_empty());
    }

    #[test]
    fn receipt_keeps_the_latest_stop_for_the_matching_job_after_an_access_error() {
        let mut messages = media_round(
            serde_json::json!({
                "cloudVideoJobId": JOB, "job": {"id":JOB,"status":"queued","submissionId":SUBMISSION},
                "stopPolling":false, "automaticRetryAllowed":false,
            })
            .to_string(),
        );
        messages.push(Message::new(
            Role::Assistant,
            vec![ContentBlock::ToolUse {
                id: "generate".into(), // reused by the next assistant round
                name: "openh3_cloud_video_status".into(),
                input: serde_json::json!({"jobId":JOB,"waitMs":30000}),
                extra: None,
            }],
        ));
        messages.push(Message::new(
            Role::Tool,
            vec![ContentBlock::ToolResult {
                tool_use_id: "generate".into(),
                content: serde_json::json!({"code":"CLOUD_MEDIA_ACCOUNT_CHANGED","stopPolling":true,
                "automaticRetryAllowed":false,"instruction":"Do not resubmit."})
                .to_string(),
                is_error: true,
            }],
        ));
        let refs = task_references(&messages, 512);
        assert!(
            refs.contains(&format!("jobId=\"{JOB}\" stopPolling=true automaticRetryAllowed=false")),
            "{refs}"
        );
        assert!(!refs.contains("stopPolling=false"), "{refs}");
        assert!(refs.contains(SUBMISSION));
    }

    #[test]
    fn receipt_in_a_mixed_checkpoint_survives_tight_budget_and_never_promotes_paths() {
        let mut messages = media_round(
            serde_json::json!({
                "cloudVideoJobId": JOB, "job":{"status":"queued"}, "stopPolling":false, "automaticRetryAllowed":false,
            })
            .to_string(),
        );
        messages[0].content.push(ContentBlock::ToolUse {
            id: "other".into(),
            name: "Read".into(),
            input: serde_json::json!({"path":"private path"}),
            extra: None,
        });
        let refs = task_references(&messages, 512);
        assert!(refs.contains("private path"));
        let checkpoint = Message::new(
            Role::Assistant,
            vec![
                compact_boundary(2, 100),
                ContentBlock::Text {
                    text: TASK_SUMMARY_HEADER.into(),
                },
                ContentBlock::Text { text: refs },
            ],
        );
        let refs = task_references(&[checkpoint], 192);
        assert!(refs.len() <= 192);
        assert!(refs.contains(JOB) && refs.contains(SUBMISSION), "{refs}");
        assert!(refs.contains("stopPolling=false") && refs.contains("automaticRetryAllowed=false"));
        assert!(!refs.contains("private path"));
    }

    #[test]
    fn task_references_keep_video_receipts_in_the_client_wire_format() {
        let msg = Message::new(
            Role::Assistant,
            vec![ContentBlock::ToolUse {
                id: "request".into(),
                name: "video_recover".into(),
                input: serde_json::json!({"jobId":"job-1", "submissionId":"submit-2", "prompt":"not a reference"}),
                extra: None,
            }],
        );
        let refs = task_references(&[msg], 512);
        assert!(refs.contains("jobId=\"job-1\"") && refs.contains("submissionId=\"submit-2\""));
        assert!(!refs.contains("not a reference"));
    }

    #[test]
    fn managed_compaction_plans_only_whole_steps_that_fit_both_requests() {
        let config = CompactConfig {
            context_window: 4096,
            emergency_buffer: 160,
            ..default_config()
        };
        let task = |role, block| {
            let mut message = Message::new(role, vec![block]);
            message.turn_id = Some("active".into());
            message
        };
        let user = |s: &str| task(Role::User, ContentBlock::Text { text: s.into() });
        let call = |name: &str| {
            task(
                Role::Assistant,
                ContentBlock::ToolUse {
                    name: name.into(),
                    id: "reused".into(),
                    input: serde_json::json!({"file_path":"src/中.rs", "body":"do not copy"}),
                    extra: None,
                },
            )
        };
        let result = |content| {
            task(
                Role::User,
                ContentBlock::ToolResult {
                    tool_use_id: "reused".into(),
                    content,
                    is_error: false,
                },
            )
        };
        let reference = "ReadToolOutput id=0123456789abcdef0123456789abcdef";
        let messages = vec![
            user("Original task"),
            call("Read"),
            result(format!("[truncated (32768 bytes, {reference})]\n{}", "x".repeat(8_000))),
            call("AskUser"),
            result("Awaiting input".into()),
            user("Host reply"),
            call("Read"),
            result("y".repeat(8_000)),
            call("Read"),
            result("z".repeat(512)),
            user("Follow-up"),
        ];
        let tokens = estimate_messages_tokens(&messages);
        assert!(is_at_emergency_limit(tokens, &config));
        let plan = TaskPlan::prepare(&messages, 0, 100, tokens, &config).unwrap();
        assert_eq!(plan.selected.len(), 1);
        assert_eq!(plan.selected[0], 1..3);
        let input = estimate_text_tokens(COMPACT_SYSTEM_PROMPT)
            + estimate_text_tokens(TASK_SUMMARY_PROMPT)
            + estimate_messages_tokens(&messages[1..3]);
        assert!(input + u64::from(plan.output) <= config.context_window as u64);
        let retained = 100 + estimate_messages_tokens(&messages[..1]) + estimate_messages_tokens(&messages[3..]);
        assert!(!is_at_emergency_limit(retained + u64::from(plan.output), &config));
        let refs = task_references(&messages[1..3], 512);
        assert!(refs.contains(reference) && refs.contains("src/中.rs"));
        assert!(!refs.contains("do not copy"));
        assert!(task_references(&messages[1..3], 16).is_empty());
        assert!(TaskPlan::prepare(&messages, 0, 3960, tokens, &config).is_none());
        assert!(TaskPlan::prepare(&messages[..3], 0, 100, tokens, &config).is_none());
    }

    #[test]
    fn managed_compaction_does_not_take_partial_or_mixed_tool_replies() {
        let call = |id: &str| ContentBlock::ToolUse {
            id: id.into(),
            name: "Read".into(),
            input: serde_json::json!({}),
            extra: None,
        };
        let result = |id: &str| ContentBlock::ToolResult {
            tool_use_id: id.into(),
            content: String::new(),
            is_error: false,
        };
        let mut batch = vec![
            Message::new(Role::Assistant, vec![call("a"), call("b")]),
            Message::new(Role::Tool, vec![result("b")]),
        ];
        assert_eq!(completed_round_len(&batch), None);
        batch.push(Message::new(Role::User, vec![result("a")]));
        assert_eq!(completed_round_len(&batch), Some(3));
        batch[2].content.push(ContentBlock::Text {
            text: "User correction".into(),
        });
        assert_eq!(completed_round_len(&batch), None);
        batch[2].content = vec![result("b")];
        assert_eq!(completed_round_len(&batch), None);
    }

    // ── should_autocompact (TC-2.4-01..03, TC-2.4-14) ──────────────────

    #[test]
    fn above_threshold_triggers() {
        // threshold = 200k - 20k - 13k = 167k
        let config = default_config();
        assert!(should_autocompact(170_000, &config));
    }

    #[test]
    fn below_threshold_does_not_trigger() {
        let config = default_config();
        assert!(!should_autocompact(160_000, &config));
    }

    #[test]
    fn at_exact_threshold_triggers() {
        let config = default_config();
        assert!(should_autocompact(167_000, &config));
    }

    #[test]
    fn disabled_config_never_triggers() {
        let config = CompactConfig {
            enabled: false,
            ..default_config()
        };
        assert!(!should_autocompact(999_999, &config));
    }

    #[test]
    fn custom_config_threshold() {
        let config = CompactConfig {
            context_window: 100_000,
            output_reserve: 10_000,
            autocompact_buffer: 5_000,
            ..default_config()
        };
        // threshold = 100k - 10k - 5k = 85k
        assert!(!should_autocompact(80_000, &config));
        assert!(should_autocompact(85_000, &config));
        assert!(should_autocompact(90_000, &config));
    }

    #[test]
    fn zero_tokens_does_not_trigger() {
        let config = default_config();
        assert!(!should_autocompact(0, &config));
    }

    #[test]
    fn threshold_pct_overrides_default_calculation() {
        let config = CompactConfig {
            context_window: 200_000,
            autocompact_threshold_pct: Some(50),
            ..default_config()
        };
        // threshold = 200k * 50 / 100 = 100k
        assert!(!should_autocompact(99_999, &config));
        assert!(should_autocompact(100_000, &config));
        assert!(should_autocompact(150_000, &config));
    }

    #[test]
    fn threshold_pct_zero_triggers_immediately() {
        let config = CompactConfig {
            autocompact_threshold_pct: Some(0),
            ..default_config()
        };
        // threshold = 0, any non-negative triggers
        assert!(should_autocompact(0, &config));
        assert!(should_autocompact(1, &config));
    }

    #[test]
    fn threshold_pct_100_never_triggers() {
        let config = CompactConfig {
            context_window: 200_000,
            autocompact_threshold_pct: Some(100),
            ..default_config()
        };
        // threshold = 200k, provider never reports 200k input_tokens
        assert!(!should_autocompact(199_999, &config));
        assert!(should_autocompact(200_000, &config));
    }

    #[test]
    fn threshold_pct_none_uses_default_logic() {
        let config = CompactConfig {
            autocompact_threshold_pct: None,
            ..default_config()
        };
        // Same as default: threshold = 200k - 20k - 13k = 167k
        assert!(!should_autocompact(166_999, &config));
        assert!(should_autocompact(167_000, &config));
    }

    // ── truncate_for_retry ──────────────────────────────────────────────

    #[test]
    fn truncate_drops_20_percent() {
        let msgs: Vec<Message> = (0..10)
            .map(|i| {
                let role = if i % 2 == 0 { Role::User } else { Role::Assistant };
                Message::new(
                    role,
                    vec![ContentBlock::Text {
                        text: format!("msg-{i}"),
                    }],
                )
            })
            .collect();

        let result = truncate_for_retry(&msgs).unwrap();
        // Drop 20% of 10 = 2 messages, remaining 8
        assert_eq!(result.len(), 8);
    }

    #[test]
    fn truncate_ensures_user_first() {
        let msgs: Vec<Message> = (0..5)
            .map(|i| {
                Message::new(
                    Role::Assistant,
                    vec![ContentBlock::Text {
                        text: format!("msg-{i}"),
                    }],
                )
            })
            .collect();

        let result = truncate_for_retry(&msgs).unwrap();
        assert_eq!(result[0].role, Role::User);
    }

    #[test]
    fn truncate_too_few_returns_none() {
        let msgs = vec![Message::new(
            Role::User,
            vec![ContentBlock::Text {
                text: "only one".to_string(),
            }],
        )];
        assert!(truncate_for_retry(&msgs).is_none());
    }

    #[test]
    fn truncate_empty_returns_none() {
        assert!(truncate_for_retry(&[]).is_none());
    }

    #[test]
    fn truncate_preserves_user_first_without_placeholder() {
        // First remaining message is already User — no placeholder needed
        let msgs: Vec<Message> = (0..10)
            .map(|i| {
                let role = if i % 2 == 0 { Role::User } else { Role::Assistant };
                Message::new(
                    role,
                    vec![ContentBlock::Text {
                        text: format!("msg-{i}"),
                    }],
                )
            })
            .collect();

        let result = truncate_for_retry(&msgs).unwrap();
        // msgs[2] (User) should be first; no placeholder prepended
        assert_eq!(result.len(), 8);
        match &result[0].content[0] {
            ContentBlock::Text { text } => assert_eq!(text, "msg-2"),
            _ => panic!("expected Text"),
        }
    }

    // ── boundary detection / extraction ─────────────────────────────────

    #[test]
    fn detect_boundary_message() {
        let metadata = CompactMetadata {
            trigger: CompactTrigger::Auto,
            pre_compact_tokens: 150_000,
            messages_summarized: 42,
        };
        let text = format!("{BOUNDARY_PREFIX}\n{}", serde_json::to_string(&metadata).unwrap());
        let msg = Message::new(Role::User, vec![ContentBlock::Text { text }]);
        assert!(is_compact_boundary(&msg));
    }

    #[test]
    fn non_boundary_message() {
        let msg = Message::new(
            Role::User,
            vec![ContentBlock::Text {
                text: "hello".to_string(),
            }],
        );
        assert!(!is_compact_boundary(&msg));
    }

    #[test]
    fn extract_metadata_from_boundary() {
        let metadata = CompactMetadata {
            trigger: CompactTrigger::Auto,
            pre_compact_tokens: 150_000,
            messages_summarized: 42,
        };
        let text = format!("{BOUNDARY_PREFIX}\n{}", serde_json::to_string(&metadata).unwrap());
        let msg = Message::new(Role::User, vec![ContentBlock::Text { text }]);
        let extracted = extract_compact_metadata(&msg).unwrap();
        assert_eq!(extracted, metadata);
    }

    #[test]
    fn extract_metadata_from_non_boundary_returns_none() {
        let msg = Message::new(
            Role::User,
            vec![ContentBlock::Text {
                text: "not a boundary".to_string(),
            }],
        );
        assert!(extract_compact_metadata(&msg).is_none());
    }
}
