use super::*;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::compact::emergency::is_at_emergency_limit;
    use aion_types::compact::CompactTrigger;

    fn default_config() -> CompactConfig {
        CompactConfig::default()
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
