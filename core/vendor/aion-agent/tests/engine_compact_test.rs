//! Black-box integration tests for engine compaction integration (TC-2.6-*).
//!
//! These tests exercise the full `AgentEngine::run()` loop and verify
//! that the compaction pipeline (microcompact → autocompact → emergency)
//! is correctly wired into the agentic loop.

mod common;

use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use tokio::sync::mpsc;

use aion_agent::engine::AgentEngine;
use aion_agent::error::AgentError;
use aion_agent::output::OutputSink;
use aion_agent::output::terminal::TerminalSink;
use aion_agent::session::SessionManager;
use aion_config::compact::CompactConfig;
use aion_providers::{LlmProvider, ProviderError};
use aion_tools::registry::ToolRegistry;
use aion_types::llm::{LlmEvent, LlmRequest};
use aion_types::message::{StopReason, TokenUsage};
use tempfile::tempdir;

use common::test_config;

// Managed acceptance exercises the real tool loop, session writer and both
// request validators. A call ID can be reused in a later batch.
mod managed_active_task {
    use super::*;
    use aion_config::compat::OpenAiApiMode;
    use aion_types::message::{ContentBlock, Message, Role};
    use serde_json::json;

    struct Managed {
        provider: CompactMockProvider,
        sent: Mutex<Vec<LlmRequest>>,
        block_checkpoint: Mutex<Option<std::path::PathBuf>>,
    }

    #[async_trait]
    impl LlmProvider for Managed {
        fn is_managed(&self) -> bool {
            true
        }

        async fn stream(&self, request: &LlmRequest) -> Result<mpsc::Receiver<LlmEvent>, ProviderError> {
            for mode in [OpenAiApiMode::Responses, OpenAiApiMode::ChatCompletions] {
                aion_providers::validate_managed_history(&request.messages, mode)?;
            }
            if request.tools.is_empty()
                && let Some(path) = self.block_checkpoint.lock().unwrap().take()
            {
                std::fs::create_dir(path).unwrap();
            }
            self.sent.lock().unwrap().push(request.clone());
            self.provider.stream(request).await
        }
    }

    fn batch(step: &str, input_tokens: u64) -> Vec<LlmEvent> {
        let mut events = Vec::from(["left", "right"].map(|id| LlmEvent::ToolUse {
            id: id.into(),
            name: "Read".into(),
            input: json!({"file_path":format!("{step}-{id}.rs")}),
            extra: None,
        }));
        events.push(LlmEvent::Done {
            stop_reason: StopReason::ToolUse,
            usage: TokenUsage {
                input_tokens,
                output_tokens: 100,
                ..Default::default()
            },
        });
        events
    }

    fn task_config(dir: &std::path::Path) -> aion_config::config::Config {
        let mut config = test_config();
        config.session.enabled = true;
        config.session.directory = dir.display().to_string();
        config.compact.context_window = 4_000;
        config.compact.autocompact_threshold_pct = Some(75);
        config.compact.emergency_buffer = 150;
        config.compact.micro_keep_recent = 1;
        config
    }

    fn engine(dir: &std::path::Path, turns: Vec<Vec<LlmEvent>>) -> (AgentEngine, Arc<Managed>) {
        let provider = Arc::new(Managed {
            provider: CompactMockProvider::new(turns),
            sent: Default::default(),
            block_checkpoint: Default::default(),
        });
        let config = task_config(dir);
        let mut registry = ToolRegistry::new();
        registry.register(Box::new(common::MockTool::new("Read", "build complete", false)));
        let mut engine =
            AgentEngine::new_with_provider(provider.clone(), config, registry, silent_output(), dir.into());
        engine
            .init_session("openai", &dir.display().to_string(), Some("task"))
            .unwrap();
        engine.set_next_turn_id(Some("live".into()));
        (engine, provider)
    }

    #[tokio::test]
    async fn short_task_keeps_all_results_with_no_extra_request() {
        let dir = tempdir().unwrap();
        let (mut engine, provider) = engine(
            dir.path(),
            vec![batch("first", 100), batch("second", 200), text_turn("done", 300)],
        );
        engine.run("Inspect", "msg").await.unwrap();
        let sent = provider.sent.lock().unwrap();
        assert_eq!(sent.len(), 3);
        assert_eq!(
            serde_json::to_string(&sent[2].messages)
                .unwrap()
                .matches("build complete")
                .count(),
            4
        );
        assert_eq!(engine.context_status().compact_count, 0);
    }

    #[tokio::test]
    async fn resumed_task_exceeds_the_actual_window_without_reported_usage() {
        let dir = tempdir().unwrap();
        let (_, provider) = engine(
            dir.path(),
            vec![
                summary_turn("<summary>Verified the earlier result. Still check the latest report.</summary>"),
                text_turn("done", 300),
            ],
        );
        let sessions = SessionManager::new(dir.path().into(), 5);
        let mut saved = sessions.load("task").unwrap();
        let call = |name: &str| {
            Message::new(
                Role::Assistant,
                vec![ContentBlock::ToolUse {
                    id: "id".into(),
                    name: name.into(),
                    input: json!({}),
                    extra: None,
                }],
            )
        };
        let result = |content| {
            Message::new(
                Role::User,
                vec![ContentBlock::ToolResult {
                    tool_use_id: "id".into(),
                    content,
                    is_error: false,
                }],
            )
        };
        let user = |text: &str| Message::new(Role::User, vec![ContentBlock::Text { text: text.into() }]);
        saved.messages = vec![
            user("Do not publish"),
            call("Read"),
            result("A".repeat(10_000)),
            call("AskUser"),
            result("Awaiting answer".into()),
            user("Check the existing build"),
            call("Read"),
            result("B".repeat(7_000)),
        ];
        for message in &mut saved.messages {
            message.turn_id = Some("live".into());
        }
        saved.context_state = Default::default();
        let tail = serde_json::to_value(&saved.messages[3..]).unwrap();
        sessions.save(&saved).unwrap();
        let mut engine = AgentEngine::resume_with_provider(
            provider.clone(),
            task_config(dir.path()),
            ToolRegistry::new(),
            silent_output(),
            sessions.load("task").unwrap(),
            dir.path().into(),
        );
        engine.set_next_turn_id(Some("live".into()));
        assert!(engine.context_status().context_usage > 4_000);
        engine.run("Keep going", "msg").await.unwrap();
        let sent = provider.sent.lock().unwrap();
        assert_eq!(sent.len(), 2);
        assert_eq!(sent[0].messages.len(), 3);
        let compact = serde_json::to_string(&sent[0].messages).unwrap();
        assert!(compact.contains(&"A".repeat(10_000)) && !compact.contains("AskUser"));
        assert!(sent[0].max_tokens.is_some_and(|output| output > 0 && output < 1_500));
        let main = &sent[1].messages;
        assert!(matches!(&main[0].content[0], ContentBlock::Text {text} if text == "Do not publish"));
        assert!(aion_agent::compact::auto::is_compact_boundary(&main[1]));
        assert_eq!(serde_json::to_value(&main[2..7]).unwrap(), tail);
        assert!(matches!(&main[7].content[0], ContentBlock::Text {text} if text == "Keep going"));
    }

    #[tokio::test]
    async fn folds_whole_batches_and_keeps_the_latest_call_and_result_verbatim() {
        let dir = tempdir().unwrap();
        let (mut engine, provider) = engine(
            dir.path(),
            vec![
                batch("first", 100),
                batch("second", 3_800),
                summary_turn("<summary>Tests passed. Remaining action: check warnings.</summary>"),
                batch("third", 3_800),
                summary_turn("<summary>Verified build. Check warnings next.</summary>"),
                text_turn("done", 100),
            ],
        );
        let result = engine.run("Check the project. Never publish.", "msg").await.unwrap();
        assert_eq!(result.turns, 4);
        assert_eq!(result.text, "done");
        // Four main requests and two summaries. Only the last main request
        // determines the saved context occupancy.
        assert_eq!((result.usage.input_tokens, result.usage.output_tokens), (17_800, 4_400));
        let sent = provider.sent.lock().unwrap();
        assert_eq!(sent.len(), 6);
        for (i, old, recent) in [(2, "first", "second"), (4, "second", "third")] {
            let compact = &sent[i];
            assert!(compact.tools.is_empty());
            let input = serde_json::to_string(&compact.messages).unwrap();
            assert!(input.contains(&format!("{old}-left.rs")) && input.contains(&format!("{old}-right.rs")));
            assert!(input.contains("build complete"));
            assert!(!input.contains(&format!("{recent}-left.rs")));
            let main = &sent[i + 1];
            assert!(!main.tools.is_empty());
            assert_eq!(main.system, sent[0].system);
            assert_eq!(main.messages.len(), 4);
            assert_eq!(
                serde_json::to_value(&main.messages[0]).unwrap(),
                serde_json::to_value(&sent[0].messages[0]).unwrap()
            );
            assert!(main.messages.iter().all(|m| m.turn_id.as_deref() == Some("live")));
            assert_eq!(main.messages[1].role, Role::Assistant);
            assert!(aion_agent::compact::auto::is_compact_boundary(&main.messages[1]));
            let checkpoint = serde_json::to_string(&main.messages[1]).unwrap();
            // Neither mock summary repeated the paths. They must survive both
            // compactions without being rewritten or replayed as tool calls.
            assert!(checkpoint.contains("first-left.rs") && checkpoint.contains("first-right.rs"));
            assert!(checkpoint.contains(&format!("{old}-left.rs")));
            assert!(matches!(&main.messages[2].content[..], [
                ContentBlock::ToolUse { input: left, .. }, ContentBlock::ToolUse { input: right, .. }
            ] if left["file_path"] == format!("{recent}-left.rs") && right["file_path"] == format!("{recent}-right.rs")));
            assert!(matches!(&main.messages[3].content[..], [
                ContentBlock::ToolResult { content: left, .. }, ContentBlock::ToolResult { content: right, .. }
            ] if left == "build complete" && right == "build complete"));
        }
        assert!(
            serde_json::to_string(&sent[4].messages)
                .unwrap()
                .contains("Tests passed")
        );
        let saved = SessionManager::new(dir.path().into(), 5).load("task").unwrap();
        assert_eq!(saved.context_state.compact_count, 2);
        assert_eq!(saved.context_state.microcompact_count, 0);
        assert_eq!(saved.context_state.context_usage, 200);
        assert_eq!(
            (saved.total_usage.input_tokens, saved.total_usage.output_tokens),
            (17_800, 4_400)
        );
        assert!(
            serde_json::to_string(&saved.messages)
                .unwrap()
                .contains("Check warnings next.")
        );
    }

    #[tokio::test]
    async fn capped_summary_counts_once_without_replacing_context_or_replaying_a_request() {
        // A second tool batch triggers an active checkpoint. A completed
        // reply instead lets the next command or user turn trigger one.
        for (second, follow_up, expected_context) in [
            (batch("second", 3_000), None, 3_106),
            (text_turn("done", 3_000), Some("/compact"), 3_100),
            (text_turn("done", 3_000), Some("Next"), 3_101),
        ] {
            let dir = tempdir().unwrap();
            let cap = vec![LlmEvent::Done {
                stop_reason: StopReason::MaxTokens,
                usage: TokenUsage {
                    input_tokens: 71,
                    output_tokens: 11,
                    ..Default::default()
                },
            }];
            let (mut engine, provider) = engine(dir.path(), vec![batch("first", 100), second, cap]);
            let first = engine.run("Inspect", "first").await;
            let error = if let Some(input) = follow_up {
                first.unwrap();
                engine.run(input, "second").await.unwrap_err()
            } else {
                first.unwrap_err()
            };
            assert!(
                matches!(error, AgentError::ApiError(s) if s == aion_providers::error::ManagedStreamFailure::output_limit())
            );
            assert_eq!(provider.provider.call_count(), 3);
            let saved = SessionManager::new(dir.path().into(), 5).load("task").unwrap();
            assert_eq!(
                (saved.total_usage.input_tokens, saved.total_usage.output_tokens),
                (3_171, 211)
            );
            assert_eq!(saved.context_state.compact_count, 0);
            assert_eq!(saved.context_state.context_usage, expected_context);
        }
    }

    #[tokio::test]
    async fn failed_checkpoint_write_preserves_last_durable_tool_round() {
        let dir = tempdir().unwrap();
        let (mut engine, provider) = engine(
            dir.path(),
            vec![
                batch("first", 100),
                batch("second", 3_800),
                summary_turn("<summary>Complete</summary>"),
                text_turn("must not run", 0),
            ],
        );
        *provider.block_checkpoint.lock().unwrap() = Some(dir.path().join("sessions/task/state.json.tmp"));
        let error = engine.run("Check the project", "msg").await.unwrap_err();
        assert!(matches!(error, AgentError::ApiError(ref message) if message == "Could not save task checkpoint"));
        assert_eq!(provider.provider.call_count(), 3);
        let saved = SessionManager::new(dir.path().into(), 5).load("task").unwrap();
        assert_eq!(engine.context_status().compact_count, 0);
        assert_eq!(saved.context_state.compact_count, 0);
        assert_eq!(saved.messages.len(), 5);
        assert_eq!(
            serde_json::to_value(&saved.messages).unwrap(),
            serde_json::to_value(engine.turn_history().unwrap()).unwrap()
        );
    }

    #[tokio::test]
    async fn failed_summary_never_edits_the_checkpoint_or_replays_work() {
        for (events, oversize) in [
            (vec![LlmEvent::TextDelta("partial".into())], false),
            (summary_turn("<summary> </summary>"), false),
            (batch("never-execute", 100), false),
            (summary_turn(&"x".repeat(16_000)), true),
        ] {
            let dir = tempdir().unwrap();
            let (mut engine, provider) = engine(
                dir.path(),
                vec![
                    batch("first", 100),
                    batch("second", 3_800),
                    events,
                    text_turn("must not run", 0),
                ],
            );
            let error = engine.run("Check the project", "msg").await.unwrap_err();
            if oversize {
                assert!(matches!(error, AgentError::ContextTooLong { .. }));
            } else {
                assert!(
                    matches!(error, AgentError::ApiError(ref s) if s == "Managed provider response incomplete or empty")
                );
            }
            assert_eq!(provider.provider.call_count(), 3);
            let saved = SessionManager::new(dir.path().into(), 5).load("task").unwrap();
            assert_eq!(saved.context_state.compact_count, 0);
            assert_eq!(saved.messages.len(), 5);
            assert_eq!(
                serde_json::to_value(&saved.messages).unwrap(),
                serde_json::to_value(engine.turn_history().unwrap()).unwrap()
            );
            let transcript = serde_json::to_string(&saved.messages).unwrap();
            assert_eq!(transcript.matches("build complete").count(), 4);
            assert!(!transcript.contains("never-execute"));
        }
    }
}

// ── Helpers ────────────────────────────────────────────────────────────────

fn silent_output() -> Arc<dyn OutputSink> {
    Arc::new(TerminalSink::new(true))
}

/// A mock provider that returns configurable per-turn events.
/// Tracks the number of stream() calls for order verification.
struct CompactMockProvider {
    turns: Mutex<VecDeque<Vec<LlmEvent>>>,
    call_count: Mutex<usize>,
}

impl CompactMockProvider {
    fn new(turns: Vec<Vec<LlmEvent>>) -> Self {
        Self {
            turns: Mutex::new(VecDeque::from(turns)),
            call_count: Mutex::new(0),
        }
    }

    fn call_count(&self) -> usize {
        *self.call_count.lock().unwrap()
    }
}

#[async_trait]
impl LlmProvider for CompactMockProvider {
    async fn stream(&self, _request: &LlmRequest) -> Result<mpsc::Receiver<LlmEvent>, ProviderError> {
        *self.call_count.lock().unwrap() += 1;
        let events = self.turns.lock().unwrap().pop_front().unwrap_or_else(|| {
            vec![LlmEvent::Done {
                stop_reason: StopReason::EndTurn,
                usage: TokenUsage::default(),
            }]
        });

        let (tx, rx) = mpsc::channel(64);
        tokio::spawn(async move {
            for event in events {
                let _ = tx.send(event).await;
            }
        });
        Ok(rx)
    }
}

/// Build events for a simple text response with configurable input_tokens.
fn text_turn(text: &str, input_tokens: u64) -> Vec<LlmEvent> {
    vec![
        LlmEvent::TextDelta(text.to_string()),
        LlmEvent::Done {
            stop_reason: StopReason::EndTurn,
            usage: TokenUsage {
                input_tokens,
                output_tokens: 100,
                ..Default::default()
            },
        },
    ]
}

/// Build events for a summary LLM call (used by autocompact internally).
fn summary_turn(summary_text: &str) -> Vec<LlmEvent> {
    vec![
        LlmEvent::TextDelta(summary_text.to_string()),
        LlmEvent::Done {
            stop_reason: StopReason::EndTurn,
            usage: TokenUsage {
                input_tokens: 5_000,
                output_tokens: 2_000,
                ..Default::default()
            },
        },
    ]
}

// ── TC-2.6-01: First turn does not trigger compaction ──────────────────────

#[tokio::test]
async fn tc_2_6_01_first_turn_no_compaction() {
    // On the first turn context_tokens is 0, so neither autocompact
    // nor emergency should fire.
    let provider = Arc::new(CompactMockProvider::new(vec![text_turn("Hello", 50_000)]));

    let config = test_config();
    let registry = ToolRegistry::new();
    let output = silent_output();

    let mut engine = AgentEngine::new_with_provider(provider.clone(), config, registry, output, std::env::temp_dir());
    let result = engine.run("Hi", "msg-1").await.expect("should succeed");

    assert_eq!(result.text, "Hello");
    assert_eq!(result.turns, 1);
    // Only one call to stream() — no compaction call
    assert_eq!(provider.call_count(), 1);
}

// ── TC-2.6-03: Emergency truncation returns error ──────────────────────────

#[tokio::test]
async fn tc_2_6_03_emergency_returns_error() {
    // Emergency is the last safety net — it fires when autocompact is
    // disabled or circuit-broken.  We disable compact so only emergency
    // is active, then push the provider turn total above the emergency limit.
    //
    // Turn 1: tool use, returns a turn total above the emergency threshold
    // Turn 2: emergency fires before the API call → ContextTooLong
    let turn1 = vec![
        LlmEvent::ToolUse {
            id: "t1".to_string(),
            name: "mock_tool".to_string(),
            input: serde_json::json!({}),
            extra: None,
        },
        LlmEvent::Done {
            stop_reason: StopReason::ToolUse,
            usage: TokenUsage {
                input_tokens: 198_000, // above emergency limit (197k)
                output_tokens: 100,
                ..Default::default()
            },
        },
    ];
    // Turn 2 events are queued but should never be consumed
    let turn2 = text_turn("Should not reach", 50_000);

    let provider = Arc::new(CompactMockProvider::new(vec![turn1, turn2]));
    let mut config = test_config();
    config.compact.enabled = false; // disable auto/micro so emergency is the only gate
    config.compact.context_window = 200_000;
    config.compact.emergency_buffer = 3_000;

    let mut registry = ToolRegistry::new();
    registry.register(Box::new(common::MockTool::new("mock_tool", "result", false)));
    let output = silent_output();

    let mut engine = AgentEngine::new_with_provider(provider.clone(), config, registry, output, std::env::temp_dir());
    let err = engine.run("Do something", "msg-1").await.unwrap_err();

    match err {
        AgentError::ContextTooLong { input_tokens, limit } => {
            // 198_000 input + 100 output + one token estimated from "result".
            assert_eq!(input_tokens, 198_101);
            assert_eq!(limit, 197_000);
        }
        other => panic!("expected ContextTooLong, got: {:?}", other),
    }

    // Only one call to stream() — second call blocked by emergency
    assert_eq!(provider.call_count(), 1);
}

// ── TC-2.6-04: Autocompact then continue ───────────────────────────────────

#[tokio::test]
async fn tc_2_6_04_autocompact_then_continue() {
    // Turn 1: tool use, returns input_tokens=170k (above autocompact threshold 167k)
    // Before turn 2: autocompact fires → LLM summary call → messages replaced
    // Turn 2 (after compact): text response with low input_tokens
    let turn1 = vec![
        LlmEvent::ToolUse {
            id: "t1".to_string(),
            name: "mock_tool".to_string(),
            input: serde_json::json!({}),
            extra: None,
        },
        LlmEvent::Done {
            stop_reason: StopReason::ToolUse,
            usage: TokenUsage {
                input_tokens: 170_000,
                output_tokens: 100,
                ..Default::default()
            },
        },
    ];
    let compact_summary = summary_turn("<summary>Conversation summary</summary>");
    let turn2_after_compact = text_turn("Continuing after compact", 10_000);

    let provider = Arc::new(CompactMockProvider::new(vec![
        turn1,
        compact_summary,
        turn2_after_compact,
    ]));

    let mut config = test_config();
    config.compact = CompactConfig::default();

    let mut registry = ToolRegistry::new();
    registry.register(Box::new(common::MockTool::new("mock_tool", "result", false)));
    let output = silent_output();

    let mut engine = AgentEngine::new_with_provider(provider.clone(), config, registry, output, std::env::temp_dir());
    let result = engine
        .run("Start work", "msg-1")
        .await
        .expect("should succeed after compact");

    assert_eq!(result.text, "Continuing after compact");
    assert_eq!(result.turns, 2);
    // BYOK retains its existing main-request accounting.
    assert_eq!((result.usage.input_tokens, result.usage.output_tokens), (180_000, 200));
    // 3 calls: turn1 + compact summary + turn2
    assert_eq!(provider.call_count(), 3);
}

// ── TC-2.6-05: Session save includes compacted messages ────────────────────

#[tokio::test]
async fn tc_2_6_05_session_save_after_compact() {
    let dir = tempdir().expect("tempdir");

    let turn1 = vec![
        LlmEvent::ToolUse {
            id: "t1".to_string(),
            name: "mock_tool".to_string(),
            input: serde_json::json!({}),
            extra: None,
        },
        LlmEvent::Done {
            stop_reason: StopReason::ToolUse,
            usage: TokenUsage {
                input_tokens: 170_000,
                output_tokens: 100,
                ..Default::default()
            },
        },
    ];
    let compact_summary = summary_turn("<summary>Session summary</summary>");
    let turn2 = text_turn("After compact", 10_000);

    let provider = Arc::new(CompactMockProvider::new(vec![turn1, compact_summary, turn2]));

    let mut config = test_config();
    config.compact = CompactConfig::default();
    config.session.enabled = true;
    config.session.directory = dir.path().to_string_lossy().into_owned();

    let mut registry = ToolRegistry::new();
    registry.register(Box::new(common::MockTool::new("mock_tool", "result", false)));
    let output = silent_output();

    let mut engine = AgentEngine::new_with_provider(provider, config, registry, output, std::env::temp_dir());
    engine.init_session("test", "/tmp", None).expect("init session");

    engine.run("Start", "msg-1").await.expect("should succeed");

    // Load the saved session
    let mgr = SessionManager::new(dir.path().to_path_buf(), 10);
    let session = mgr.load("latest").expect("load session");

    // After compaction + turn2, messages should include the compact boundary,
    // summary, and the post-compact assistant/user messages.
    // The exact count depends on implementation, but should be small (not
    // the full pre-compact count).
    assert!(
        session.messages.len() < 10,
        "session should have compacted messages, got {}",
        session.messages.len()
    );

    // Verify at least one message contains compact boundary marker
    let has_boundary = session.messages.iter().any(|m| {
        m.content.iter().any(|b| {
            matches!(b, aion_types::message::ContentBlock::Text { text } if text.contains("[Conversation compacted]"))
        })
    });
    assert!(has_boundary, "session should contain compact boundary marker");
}

// ── TC-2.6-06: Disabled skips all except emergency ─────────────────────────

#[tokio::test]
async fn tc_2_6_06_disabled_skips_micro_auto() {
    // With compact disabled, a text response that reports high usage
    // should not trigger autocompact (only emergency if at limit).
    let provider = Arc::new(CompactMockProvider::new(vec![
        // Returns high but not emergency-level tokens
        text_turn("Normal response", 170_000),
    ]));

    let mut config = test_config();
    config.compact.enabled = false;

    let registry = ToolRegistry::new();
    let output = silent_output();

    let mut engine = AgentEngine::new_with_provider(provider.clone(), config, registry, output, std::env::temp_dir());
    let result = engine.run("Hi", "msg-1").await.expect("should succeed");

    assert_eq!(result.text, "Normal response");
    // Only 1 call — no compact summary call
    assert_eq!(provider.call_count(), 1);
}

#[tokio::test]
async fn tc_2_6_06b_disabled_still_fires_emergency() {
    let turn1 = vec![
        LlmEvent::ToolUse {
            id: "t1".to_string(),
            name: "mock_tool".to_string(),
            input: serde_json::json!({}),
            extra: None,
        },
        LlmEvent::Done {
            stop_reason: StopReason::ToolUse,
            usage: TokenUsage {
                input_tokens: 198_000,
                output_tokens: 100,
                ..Default::default()
            },
        },
    ];

    let provider = Arc::new(CompactMockProvider::new(vec![turn1, text_turn("unreachable", 0)]));

    let mut config = test_config();
    config.compact.enabled = false;
    config.compact.context_window = 200_000;
    config.compact.emergency_buffer = 3_000;

    let mut registry = ToolRegistry::new();
    registry.register(Box::new(common::MockTool::new("mock_tool", "result", false)));
    let output = silent_output();

    let mut engine = AgentEngine::new_with_provider(provider, config, registry, output, std::env::temp_dir());
    let err = engine.run("Go", "msg-1").await.unwrap_err();

    assert!(
        matches!(err, AgentError::ContextTooLong { .. }),
        "emergency should fire even when disabled"
    );
}

// ── TC-2.6-07: input_tokens correctly tracked ──────────────────────────────

#[tokio::test]
async fn tc_2_6_07_input_tokens_tracked() {
    // Two turns: first returns 50k tokens, second returns 60k tokens.
    // We verify that the engine updates compact state after each turn.
    let turn1 = vec![
        LlmEvent::ToolUse {
            id: "t1".to_string(),
            name: "mock_tool".to_string(),
            input: serde_json::json!({}),
            extra: None,
        },
        LlmEvent::Done {
            stop_reason: StopReason::ToolUse,
            usage: TokenUsage {
                input_tokens: 50_000,
                output_tokens: 100,
                ..Default::default()
            },
        },
    ];
    let turn2 = text_turn("Done", 60_000);

    let provider = Arc::new(CompactMockProvider::new(vec![turn1, turn2]));

    let config = test_config();
    let mut registry = ToolRegistry::new();
    registry.register(Box::new(common::MockTool::new("mock_tool", "result", false)));
    let output = silent_output();

    let mut engine = AgentEngine::new_with_provider(provider, config, registry, output, std::env::temp_dir());
    let result = engine.run("Work", "msg-1").await.expect("should succeed");

    assert_eq!(result.turns, 2);
    // Total usage should accumulate: 50k + 60k = 110k input tokens
    assert_eq!(result.usage.input_tokens, 110_000);
}

// ── TC-2.6-02: Execution order — micro before auto ────────────────────────

#[tokio::test]
async fn tc_2_6_02_micro_before_auto_execution_order() {
    // Build a scenario where both microcompact and autocompact trigger
    // in the same compaction cycle.  A custom provider captures the
    // messages sent to the autocompact LLM call so we can verify that
    // microcompact already cleared old tool results before autocompact
    // was invoked.

    let captured: Arc<Mutex<Option<Vec<aion_types::message::Message>>>> = Arc::new(Mutex::new(None));
    let capture_ref = captured.clone();

    struct OrderProvider {
        regular_count: Mutex<usize>,
        captured: Arc<Mutex<Option<Vec<aion_types::message::Message>>>>,
    }

    #[async_trait]
    impl LlmProvider for OrderProvider {
        async fn stream(&self, request: &LlmRequest) -> Result<mpsc::Receiver<LlmEvent>, ProviderError> {
            let is_compact = request.tools.is_empty();

            if is_compact {
                // Capture messages that autocompact sends to the LLM
                *self.captured.lock().unwrap() = Some(request.messages.clone());

                let events = vec![
                    LlmEvent::TextDelta("<summary>Order test summary</summary>".to_string()),
                    LlmEvent::Done {
                        stop_reason: StopReason::EndTurn,
                        usage: TokenUsage {
                            input_tokens: 5_000,
                            output_tokens: 2_000,
                            ..Default::default()
                        },
                    },
                ];
                let (tx, rx) = mpsc::channel(64);
                tokio::spawn(async move {
                    for e in events {
                        let _ = tx.send(e).await;
                    }
                });
                return Ok(rx);
            }

            let count = {
                let mut c = self.regular_count.lock().unwrap();
                let v = *c;
                *c += 1;
                v
            };

            // Turns 0-6: tool use.  Turn 6 reports high input_tokens
            // so that micro and auto both trigger in the SAME cycle
            // (turn 7's run_compaction).
            // Turn 7 (after compact): text to end the run.
            //
            // micro_keep_recent = 3 → count threshold = 6.
            // After 7 tool-use turns: 7 > 6 → micro fires.
            // After turn 6: context_tokens = 170k > 167k → auto fires.
            let events = if count < 7 {
                let input_tokens = if count == 6 { 170_000 } else { 10_000 };
                vec![
                    LlmEvent::ToolUse {
                        id: format!("t{count}"),
                        name: "mock_tool".to_string(),
                        input: serde_json::json!({}),
                        extra: None,
                    },
                    LlmEvent::Done {
                        stop_reason: StopReason::ToolUse,
                        usage: TokenUsage {
                            input_tokens,
                            output_tokens: 100,
                            ..Default::default()
                        },
                    },
                ]
            } else {
                vec![
                    LlmEvent::TextDelta("Done after compact".to_string()),
                    LlmEvent::Done {
                        stop_reason: StopReason::EndTurn,
                        usage: TokenUsage {
                            input_tokens: 5_000,
                            output_tokens: 100,
                            ..Default::default()
                        },
                    },
                ]
            };

            let (tx, rx) = mpsc::channel(64);
            tokio::spawn(async move {
                for e in events {
                    let _ = tx.send(e).await;
                }
            });
            Ok(rx)
        }
    }

    let provider = Arc::new(OrderProvider {
        regular_count: Mutex::new(0),
        captured: capture_ref,
    });

    let mut config = test_config();
    config.compact = CompactConfig {
        micro_keep_recent: 3,
        compactable_tools: vec!["mock_tool".into()],
        context_window: 200_000,
        emergency_buffer: 3_000,
        ..Default::default()
    };
    config.max_turns = Some(20);

    let mut registry = ToolRegistry::new();
    registry.register(Box::new(common::MockTool::new("mock_tool", "tool output data", false)));
    let output = silent_output();

    let mut engine = AgentEngine::new_with_provider(provider, config, registry, output, std::env::temp_dir());
    let result = engine.run("Start", "msg-1").await.expect("should succeed");

    assert_eq!(result.text, "Done after compact");

    // Verify: the messages that autocompact received should contain
    // tool results cleared by microcompact (proving micro ran first
    // within the SAME compaction cycle).
    let msgs = captured.lock().unwrap();
    let msgs = msgs.as_ref().expect("autocompact should have been called");

    let cleared_count = msgs
        .iter()
        .flat_map(|m| m.content.iter())
        .filter(|b| {
            matches!(
                b,
                aion_types::message::ContentBlock::ToolResult { content, .. }
                    if content == aion_agent::compact::micro::CLEARED_TOOL_RESULT
            )
        })
        .count();

    // 7 tool results total, keep_recent=3 → 4 cleared by micro
    // before auto received the messages.
    assert_eq!(
        cleared_count, 4,
        "microcompact should have cleared 4 tool results before autocompact ran"
    );
}

// ── TC-2.6-E2E-02: Microcompact + autocompact cooperative scenario ────────

#[tokio::test]
async fn tc_2_6_e2e_02_micro_and_auto_cooperative() {
    // Verify that microcompact and autocompact cooperate in the same
    // compaction cycle.  Microcompact frees some tokens from old tool
    // results, and autocompact still fires because the context estimate
    // (which is not reduced by micro) remains above threshold.

    let compact_call_count: Arc<Mutex<usize>> = Arc::new(Mutex::new(0));
    let counter_ref = compact_call_count.clone();

    struct CoopProvider {
        regular_count: Mutex<usize>,
        compact_calls: Arc<Mutex<usize>>,
    }

    #[async_trait]
    impl LlmProvider for CoopProvider {
        async fn stream(&self, request: &LlmRequest) -> Result<mpsc::Receiver<LlmEvent>, ProviderError> {
            let is_compact = request.tools.is_empty();

            if is_compact {
                *self.compact_calls.lock().unwrap() += 1;

                let events = vec![
                    LlmEvent::TextDelta("<summary>Cooperative summary</summary>".to_string()),
                    LlmEvent::Done {
                        stop_reason: StopReason::EndTurn,
                        usage: TokenUsage {
                            input_tokens: 5_000,
                            output_tokens: 2_000,
                            ..Default::default()
                        },
                    },
                ];
                let (tx, rx) = mpsc::channel(64);
                tokio::spawn(async move {
                    for e in events {
                        let _ = tx.send(e).await;
                    }
                });
                return Ok(rx);
            }

            let count = {
                let mut c = self.regular_count.lock().unwrap();
                let v = *c;
                *c += 1;
                v
            };

            // 7 tool-use turns (count 0-6).  Turn 6 returns high tokens.
            // micro_keep_recent = 3 → count threshold = 6.
            // After 7 tool results: 7 > 6 → micro fires.
            // After turn 6: context_tokens = 170k > 167k → auto fires.
            let events = if count < 7 {
                let input_tokens = if count == 6 { 170_000 } else { 10_000 };
                vec![
                    LlmEvent::ToolUse {
                        id: format!("t{count}"),
                        name: "mock_tool".to_string(),
                        input: serde_json::json!({}),
                        extra: None,
                    },
                    LlmEvent::Done {
                        stop_reason: StopReason::ToolUse,
                        usage: TokenUsage {
                            input_tokens,
                            output_tokens: 100,
                            ..Default::default()
                        },
                    },
                ]
            } else {
                vec![
                    LlmEvent::TextDelta("After cooperative compact".to_string()),
                    LlmEvent::Done {
                        stop_reason: StopReason::EndTurn,
                        usage: TokenUsage {
                            input_tokens: 5_000,
                            output_tokens: 100,
                            ..Default::default()
                        },
                    },
                ]
            };

            let (tx, rx) = mpsc::channel(64);
            tokio::spawn(async move {
                for e in events {
                    let _ = tx.send(e).await;
                }
            });
            Ok(rx)
        }
    }

    let provider = Arc::new(CoopProvider {
        regular_count: Mutex::new(0),
        compact_calls: counter_ref,
    });

    let mut config = test_config();
    config.compact = CompactConfig {
        micro_keep_recent: 3,
        compactable_tools: vec!["mock_tool".into()],
        context_window: 200_000,
        emergency_buffer: 3_000,
        ..Default::default()
    };
    config.max_turns = Some(20);

    let mut registry = ToolRegistry::new();
    registry.register(Box::new(common::MockTool::new("mock_tool", "tool output data", false)));
    let output = silent_output();

    let mut engine = AgentEngine::new_with_provider(provider, config, registry, output, std::env::temp_dir());
    let result = engine.run("Work", "msg-1").await.expect("should succeed");

    assert_eq!(result.text, "After cooperative compact");

    // Autocompact was called exactly once (micro freed tokens but
    // did not reduce context_tokens, so auto still fired).
    let calls = *compact_call_count.lock().unwrap();
    assert_eq!(
        calls, 1,
        "autocompact should fire exactly once despite microcompact running first"
    );

    // Total turns: 7 tool-use + 1 post-compact text = 8 engine turns,
    // plus 1 internal compact LLM call = 9 provider calls.
    assert_eq!(result.turns, 8);
}

// ── TC-2.6-E2E-03: Circuit breaker after repeated failures ─────────────────

#[tokio::test]
async fn tc_2_6_e2e_03_circuit_breaker_stops_retries() {
    // Simulate: 3 turns where autocompact would trigger but fails each time.
    // After 3 failures the circuit breaker trips and autocompact stops.
    //
    // We use a provider that always fails the compact summary call with
    // a generic API error, but succeeds for regular model turns.

    struct CircuitBreakerProvider {
        call_index: Mutex<usize>,
    }

    #[async_trait]
    impl LlmProvider for CircuitBreakerProvider {
        async fn stream(&self, request: &LlmRequest) -> Result<mpsc::Receiver<LlmEvent>, ProviderError> {
            let idx = {
                let mut i = self.call_index.lock().unwrap();
                let v = *i;
                *i += 1;
                v
            };

            // Compact summary calls have no tools defined and include the
            // compact prompt in messages. We detect them by checking tools.is_empty().
            let is_compact_call = request.tools.is_empty();

            if is_compact_call {
                return Err(ProviderError::Api {
                    status: 500,
                    message: "Internal error".to_string(),
                });
            }

            // Regular model turns: tool use on odd calls, text on even
            let events = if idx % 2 == 0 {
                // Tool use turn → keeps the loop going
                vec![
                    LlmEvent::ToolUse {
                        id: format!("t{idx}"),
                        name: "mock_tool".to_string(),
                        input: serde_json::json!({}),
                        extra: None,
                    },
                    LlmEvent::Done {
                        stop_reason: StopReason::ToolUse,
                        usage: TokenUsage {
                            input_tokens: 170_000, // above autocompact threshold
                            output_tokens: 100,
                            ..Default::default()
                        },
                    },
                ]
            } else {
                // Text turn → ends the loop
                vec![
                    LlmEvent::TextDelta("Final".to_string()),
                    LlmEvent::Done {
                        stop_reason: StopReason::EndTurn,
                        usage: TokenUsage {
                            input_tokens: 170_000,
                            output_tokens: 100,
                            ..Default::default()
                        },
                    },
                ]
            };

            let (tx, rx) = mpsc::channel(64);
            tokio::spawn(async move {
                for event in events {
                    let _ = tx.send(event).await;
                }
            });
            Ok(rx)
        }
    }

    let provider = Arc::new(CircuitBreakerProvider {
        call_index: Mutex::new(0),
    });

    let mut config = test_config();
    config.compact = CompactConfig {
        max_failures: 3,
        // Set emergency very high so it doesn't interfere
        context_window: 500_000,
        emergency_buffer: 3_000,
        ..Default::default()
    };
    config.max_turns = Some(10);

    let mut registry = ToolRegistry::new();
    registry.register(Box::new(common::MockTool::new("mock_tool", "result", false)));
    let output = silent_output();

    let mut engine = AgentEngine::new_with_provider(provider, config, registry, output, std::env::temp_dir());
    let result = engine.run("Work", "msg-1").await.expect("should succeed");

    assert_eq!(result.text, "Final");
}
