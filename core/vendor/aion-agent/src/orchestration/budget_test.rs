use super::*;
use crate::session::SessionManager;
use crate::tool_policy::ToolPolicy;
use aion_compact::CompactLevel;
use aion_tools::Tool;
use aion_types::message::{Message, Role};
use serde_json::{Value, json};
use std::sync::atomic::{AtomicUsize, Ordering};

fn fit(budget: &RoundBudget, text: String) -> String {
    budget.fit("Example", text, 50_000, &[], CompactLevel::Safe, true)
}

fn reference(text: &str) -> &str {
    let (_, rest) = text.split_once("ReadToolOutput id=").expect("missing reference");
    &rest[..32]
}

#[test]
fn receipt_installation_previews_keep_both_ids_and_scope_stop_to_the_operation() {
    let job = "84affd2e-83e5-4676-95e8-8f6fbda54f77";
    let operation = "58c46c84-7449-4c63-a8df-d71730986e9f";
    for key in ["cloudVideoJobId", "jobId"] {
        let raw = json!({"creationOperationId":operation, "state":"submitted", (key):job,
            "stopPolling":true, "automaticRetryAllowed":false,
            "nextAction":{"type":"monitor-same-job", "jobId":job, "waitMs":30000}})
        .to_string();
        for limit in [128, 160, 192] {
            let text = preview::excerpt(
                "openh3_h3_generate_video",
                &raw,
                limit,
                Some("0123456789abcdef0123456789abcdef"),
            );
            assert!(text.len() <= limit, "{text}");
            let value: Value = serde_json::from_str(&text).unwrap();
            assert_eq!(value["creationOperationId"], operation, "{text}");
            assert_eq!(value[key], job, "{text}");
            assert!(value["stopPolling"].is_null() && !text.contains('…'), "{text}");
            if limit == 192 {
                assert_eq!(value["operationStopPolling"], true, "{text}");
                assert_eq!(value["operationAutomaticRetryAllowed"], false, "{text}");
            }
        }
    }
}

#[test]
fn receipt_direct_h3_preview_prioritizes_the_full_job_id_over_the_spec() {
    let id = "84affd2e-83e5-4676-95e8-8f6fbda54f77";
    let raw = json!({"id":id,"spec":{"prompt":"x".repeat(20000),"mode":"auto","references":[]},
        "resolvedMode":"t2v","status":"queued","artifacts":[],"progress":0,"terminal":false,
        "stopPolling":false,"automaticRetryAllowed":false,"nextAction":"MONITOR_SAME_JOB_UNTIL_TERMINAL"})
    .to_string();
    let text = preview::excerpt(
        "openh3_h3_generate_video",
        &raw,
        128,
        Some("0123456789abcdef0123456789abcdef"),
    );
    assert!(text.len() <= 128);
    let value: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(value["jobId"], id, "{text}");
    assert_eq!(value["stopPolling"], false);
    assert_eq!(value["automaticRetryAllowed"], false);
}

#[test]
fn receipt_with_media_adjustments_remains_json_when_toon_is_enabled() {
    let adjustments = json!([
        {"field":"seconds","requested":7,"used":6},
        {"field":"size","requested":"1920x1080","used":"1280x720"},
        {"field":"ratio","requested":"4:3","used":"16:9"}
    ]);
    let id = "84affd2e-83e5-4676-95e8-8f6fbda54f77";
    let receipt = json!({"cloudVideoJobId":id, "job":{"id":id, "status":"running", "mediaAdjustments":adjustments},
        "stopPolling":false, "automaticRetryAllowed":false, "adjustments":adjustments});
    let round = ToolOutputs::default().round(&ToolRegistry::new(), &ToolPolicy::Unrestricted, 100_000, 1);
    let output = round.fit(
        "openh3_cloud_video_generate",
        receipt.to_string(),
        50_000,
        &[],
        CompactLevel::Safe,
        true,
    );
    assert!(Receipt::parse(&output).is_some(), "{output}");
    assert_eq!(serde_json::from_str::<Value>(&output).unwrap(), receipt);
}

#[test]
fn receipt_preview_keeps_a_complete_id_and_flags_at_the_round_floor() {
    let mut outputs = ToolOutputs::default();
    let tools = ToolRegistry::new();
    let job_id = "84affd2e-83e5-4676-95e8-8f6fbda54f77";
    // videoMediaServer.ts videoJobResult: the job precedes both flags on the wire.
    for (size, stopped) in [(20_000, false), (600_000, true)] {
        let raw = format!(
            r#"{{"cloudVideoJobId":"{job_id}","job":{{"id":"{job_id}","status":"running","error":"{}"}},"stopPolling":{stopped},"automaticRetryAllowed":false,"instruction":"check the saved task"}}"#,
            "x".repeat(size)
        );
        for limit in [128, 256, 12 * 1024] {
            let round = outputs.round(&tools, &ToolPolicy::Unrestricted, limit as u64 / 2, 1);
            let preview = round.fit(
                "openh3_cloud_video_generate",
                raw.clone(),
                50_000,
                &[],
                CompactLevel::Safe,
                true,
            );
            assert!(preview.len() <= limit);
            let parsed: Value = serde_json::from_str(&preview).unwrap();
            assert_eq!(parsed["cloudVideoJobId"], job_id, "{preview}");
            assert_eq!(parsed["stopPolling"], stopped);
            assert_eq!(parsed["automaticRetryAllowed"], false);
            assert!(!parsed["_truncated"].is_null());
            if limit >= 256 {
                assert_eq!(reference(&preview).len(), 32);
            }
        }
    }
}

#[test]
fn receipt_preview_does_not_cache_unreachable_data() {
    let mut outputs = ToolOutputs::default();
    let mut tools = ToolRegistry::new();
    let id = "84affd2e-83e5-4676-95e8-8f6fbda54f77";
    let raw = json!({"comfyJobId":id, "job":{"id":id,"status":"failed","error":"bad".repeat(10_000)},
        "terminal":true, "stopPolling":true, "automaticRetryAllowed":false,
        "nextAction":{"jobId":id,"instruction":"diagnose"}})
    .to_string();
    let floor = outputs.round(&tools, &ToolPolicy::Unrestricted, 0, 1);
    let preview = floor.fit("openh3_comfy_generate", raw, 50_000, &[], CompactLevel::Safe, true);
    assert!(preview.len() <= 128);
    let parsed: Value = serde_json::from_str(&preview).unwrap();
    assert_eq!(parsed["comfyJobId"], id);
    assert_eq!(parsed["stopPolling"], true);
    assert_eq!(parsed["automaticRetryAllowed"], false);
    assert!(!outputs.register(&mut tools));
}

#[test]
fn repeated_large_reads_keep_the_same_reference_until_the_omitted_bytes_change() {
    let mut outputs = ToolOutputs::default();
    let tools = ToolRegistry::new();
    let mut read = |hidden| {
        let budget = outputs.round(&tools, &ToolPolicy::Unrestricted, 100_000, 1);
        let text = format!("{}{}{}", "prefix\n".repeat(3000), hidden, "suffix\n".repeat(3000));
        budget.fit("Read", text, 50_000, &[], CompactLevel::Off, false)
    };
    let first = read("alpha");
    assert!(!first.contains("alpha"));
    assert_eq!(read("alpha"), first);
    assert_ne!(reference(&read("bravo")), reference(&first));
}

#[test]
fn managed_budget_keeps_errors_and_complete_table_rows() {
    let mut outputs = ToolOutputs::default();
    let tools = ToolRegistry::new();
    let round = outputs.round(&tools, &ToolPolicy::Unrestricted, 2560, 4);
    let log = format!(
        "Exit code: 1\nSTDOUT:\n{}ERROR: 列名错误 🦀\n{}STDERR:\nlast",
        "regular\n".repeat(5000),
        "more\n".repeat(5000)
    );
    let table = format!("column,units\n{}", "订单,12\n".repeat(10000));
    let data = json!({"status":"ok","columns":["title","date"],"rows":vec![json!(["标题",2026]); 4000]}).to_string();
    let log = fit(&round, log);
    let table = fit(&round, table);
    let data = fit(&round, data);
    let tail = fit(&round, "x".repeat(100_000));
    assert!(log.starts_with("Exit code: 1") && log.ends_with("last"));
    assert!(log.contains("ERROR: 列名错误 🦀"));
    assert!(table.starts_with("column,units\n订单,12\n"));
    assert!(table.split_once("\n[truncated").unwrap().0.ends_with("订单,12\n"));
    assert!(log.len() + table.len() + data.len() + tail.len() <= 5120);
    let parsed: Value = serde_json::from_str(&data).unwrap();
    assert_eq!(parsed["status"], "ok");
    assert_eq!(parsed["columns"], json!(["title", "date"]));
    assert_eq!(parsed["rows"][0], json!(["标题", 2026]));
    assert!(!reference(&data).is_empty());
}

#[test]
fn managed_table_preview_keeps_full_rows_at_large_sizes() {
    let data = format!("[{}[\"last\",22]]", "[\"title\",23],".repeat(60_000));
    let preview: Value = serde_json::from_str(&preview::excerpt("Example", &data, 2048, None)).unwrap();
    let rows = preview["rows"].as_array().unwrap();
    assert!(rows.len() > 1);
    assert!(rows.iter().all(|r| r == &json!(["title", 23])));
    let markdown = format!("|Name|Count|\n|---|---|\n{}", "|A|1|\n".repeat(20_000));
    let preview = preview::excerpt("Example", &markdown, 512, None);
    assert!(preview.starts_with("|Name|Count|\n|---|---|\n|A|1|\n"));
    assert!(preview.contains("|A|1|\n\n[truncated"));
    let logs = format!(
        "{}TypeError: mismatch\n{}",
        "2026-12-23\tinfo\n".repeat(5000),
        "done\n".repeat(5000)
    );
    let preview = preview::excerpt("Example", &logs, 1024, None);
    assert!(preview.contains("TypeError: mismatch"));
}

#[test]
fn managed_budget_handles_tight_limits_and_large_utf8_payloads() {
    for limit in [0, 1, 8, 20, 96, 128, 512, 2048, 12288] {
        for text in [
            "你好🌦️".repeat(5000),
            json!({"nested":{"columns":["a","b"],"rows":"\\\n🦀".repeat(12000)}}).to_string(),
            format!("[{}]", "12345,".repeat(100_000)),
            "ERR\nerror \nERROR\nfailure\n".repeat(1300),
        ] {
            let out = preview::excerpt("Example", &text, limit, Some("0123456789abcdef0123456789abcdef"));
            assert!(out.len() <= limit);
            if limit >= 128 {
                assert_eq!(reference(&out), "0123456789abcdef0123456789abcdef");
            }
        }
    }
}

#[tokio::test]
async fn managed_reader_paginates_exact_utf8_and_rejects_invalid_or_expired_references() {
    let mut outputs = ToolOutputs::default();
    let mut tools = ToolRegistry::new();
    let round = outputs.round(&tools, &ToolPolicy::Unrestricted, 90_000, 1);
    outputs.register(&mut tools);
    assert!(tools.get(READ_OUTPUT).is_none());
    let raw = "👋\n测试\"[]\t\\\r\n".repeat(5000);
    let result = fit(&round, raw.clone());
    let id = reference(&result);
    outputs.register(&mut tools);
    let reader = tools.get(READ_OUTPUT).unwrap();
    let mut restored = String::new();
    loop {
        let page = reader.execute(json!({"id":id,"offset":restored.len()})).await;
        assert!(!page.is_error);
        assert!(page.content.len() <= 8192);
        let page: Value = serde_json::from_str(&page.content).unwrap();
        assert_eq!(page["offset"], restored.len());
        restored.push_str(page["text"].as_str().unwrap());
        if page["next_offset"].is_null() {
            break;
        }
        assert_eq!(page["next_offset"], restored.len());
    }
    assert_eq!(restored, raw);
    for (input, reason) in [
        (json!({"id":id,"offset":raw.len()+1}), "Offset outside"),
        (json!({"id":id,"find":"xyz"}), "No matching text"),
        (json!({"id":id,"limit":0}), "page limit"),
        (json!({"id":id,"path":"../file"}), "Expected id"),
        (json!({"id":"../../file"}), "Invalid output id"),
    ] {
        let page = reader.execute(input).await;
        assert!(page.is_error && page.content.contains(reason));
    }

    let mut other = ToolOutputs::default();
    let mut other_tools = ToolRegistry::new();
    let other_round = other.round(&other_tools, &ToolPolicy::Unrestricted, 1000, 1);
    fit(&other_round, "different".repeat(2000));
    other.register(&mut other_tools);
    let other_page = other_tools.get(READ_OUTPUT).unwrap().execute(json!({"id":id})).await;
    assert!(other_page.is_error && other_page.content.contains("expired"));
    outputs.clear();
    assert!(!outputs.advertise(READ_OUTPUT));
    let expired = reader.execute(json!({"id":id})).await;
    assert!(expired.is_error && expired.content.contains("expired"));
}

#[tokio::test]
async fn managed_reader_bounds_memory_and_respects_policy() {
    let mut outputs = ToolOutputs::default();
    let mut tools = ToolRegistry::new();
    let denied = outputs.round(&tools, &ToolPolicy::allow_only(["Example"]), 1000, 1);
    let truncated = fit(&denied, "a".repeat(20000));
    assert!(truncated.contains("not cached") && !truncated.contains(READ_OUTPUT));
    outputs.register(&mut tools);
    assert!(tools.get(READ_OUTPUT).is_none());
    let round = outputs.round(&tools, &ToolPolicy::Unrestricted, 10_000, 1);
    let first = fit(&round, "a".repeat(5 * 1024 * 1024));
    let second = fit(&round, "b".repeat(5 * 1024 * 1024));
    let huge = fit(&round, "c".repeat(8 * 1024 * 1024 + 1));
    assert!(huge.contains("not cached"));
    outputs.register(&mut tools);
    let reader = tools.get(READ_OUTPUT).unwrap();
    let expired = reader.execute(json!({"id":reference(&first)})).await;
    assert!(expired.is_error && expired.content.contains("expired"));
    assert!(!reader.execute(json!({"id":reference(&second)})).await.is_error);
    outputs.retain(|_| outputs.advertise(READ_OUTPUT));
    assert!(outputs.advertise(READ_OUTPUT));
    outputs.retain(|name| name != "Example");
    assert!(!outputs.advertise(READ_OUTPUT));
}

struct LogTool(Arc<AtomicUsize>);

#[async_trait::async_trait]
impl Tool for LogTool {
    fn name(&self) -> &str {
        "Example"
    }
    fn category(&self) -> ToolCategory {
        ToolCategory::Exec
    }
    fn description(&self) -> &str {
        "Test output"
    }
    fn input_schema(&self) -> Value {
        json!({})
    }
    fn is_concurrency_safe(&self, _: &Value) -> bool {
        true
    }
    async fn execute(&self, _: Value) -> ToolResult {
        self.0.fetch_add(1, Ordering::SeqCst);
        ToolResult {
            content: format!(
                "start\n{}middle-needle-123\n{}end",
                "a\n".repeat(40_000),
                "b\n".repeat(40_000)
            ),
            is_error: true,
        }
    }
}

struct Capture(Arc<Mutex<Vec<String>>>);
impl ProtocolEmitter for Capture {
    fn emit(&self, event: &ProtocolEvent) -> std::io::Result<()> {
        if let ProtocolEvent::ToolResult { output, .. } = event {
            self.0.lock().unwrap().push(output.clone());
        }
        Ok(())
    }
}

#[tokio::test]
async fn managed_concurrent_round_compared_with_byok() {
    let mut registry = ToolRegistry::new();
    registry.register(Box::new(LogTool(Default::default())));
    let calls: Vec<_> = (0..4)
        .map(|i| ContentBlock::ToolUse {
            id: i.to_string(),
            name: "Example".into(),
            input: json!({}),
            extra: None,
        })
        .collect();
    let confirmer = Arc::new(Mutex::new(ToolConfirmer::new(true, vec![])));
    let before = execute_tool_calls(&registry, &calls, &confirmer, None, CompactLevel::Off, false)
        .await
        .unwrap();
    let mut outputs = ToolOutputs::default();
    let budget = outputs.round(&registry, &ToolPolicy::Unrestricted, 100_000, calls.len());
    let after = execute_authorized_calls(
        &registry,
        &calls,
        &confirmer,
        None,
        CompactLevel::Off,
        false,
        None,
        Some(&budget),
    )
    .await
    .unwrap();
    let bytes = |blocks: &[ContentBlock], managed| {
        assert_eq!(blocks.len(), 4);
        blocks
            .iter()
            .enumerate()
            .map(|(i, block)| {
                let ContentBlock::ToolResult {
                    content,
                    tool_use_id,
                    is_error: true,
                } = block
                else {
                    panic!()
                };
                assert_eq!(tool_use_id, &i.to_string());
                assert_eq!(content.contains(READ_OUTPUT), managed);
                content.len()
            })
            .sum::<usize>()
    };
    let before = bytes(&before.results, false);
    let after = bytes(&after.results, true);
    eprintln!("four concurrent tool outputs: {before} bytes before, {after} after");
    assert_eq!(before, 200_000);
    assert!(after <= 24 * 1024);
}

#[test]
fn small_results_release_capacity_and_image_followups_are_charged() {
    let mut outputs = ToolOutputs::default();
    let mut registry = ToolRegistry::new();
    let round = outputs.round(&registry, &ToolPolicy::Unrestricted, 1500, 2);
    assert_eq!(fit(&round, "ok".into()), "ok");
    outputs.register(&mut registry);
    assert!(registry.get(READ_OUTPUT).is_none());
    let other = "x".repeat(2900);
    assert_eq!(fit(&round, other.clone()), other);
    let round = outputs.round(&registry, &ToolPolicy::Unrestricted, 1500, 1);
    let images = [ContentBlock::Image {
        image_url: aion_types::message::ImageUrl {
            url: "data:image/png;base64,AA==".into(),
        },
    }];
    let shortened = round.fit("Example", other, 50_000, &images, CompactLevel::Off, false);
    assert!(shortened.len() <= 3000 - 2 * 85 && shortened.contains(READ_OUTPUT));
}

struct Reject(Arc<ToolApprovalManager>);
impl ProtocolEmitter for Reject {
    fn emit(&self, event: &ProtocolEvent) -> std::io::Result<()> {
        if let ProtocolEvent::ToolRequest { call_id, tool, .. } = event {
            assert_eq!(tool.name, READ_OUTPUT);
            self.0.resolve(
                call_id,
                ToolApprovalResult::Denied {
                    reason: "user declined".into(),
                },
            );
        }
        Ok(())
    }
}

#[tokio::test]
async fn managed_preview_precedes_checkpoint_and_retrieval_never_reexecutes_tool() {
    let counter = Arc::new(AtomicUsize::new(0));
    let mut tools = ToolRegistry::new();
    tools.register(Box::new(LogTool(counter.clone())));
    let call = ContentBlock::ToolUse {
        id: "abc".into(),
        name: "Example".into(),
        input: json!({}),
        extra: None,
    };
    let dir = tempfile::tempdir().unwrap();
    let sessions = SessionManager::new(dir.path().into(), 5);
    let mut session = sessions.create("test", "model", ".", Some("journal")).unwrap();
    let mut assistant = Message::now(Role::Assistant, vec![call.clone()]);
    assistant.turn_id = Some("turn".into());
    session.messages.push(assistant);
    sessions.save(&session).unwrap();
    let mut progress = ToolProgress::new(vec![true]);
    sessions.begin_tools(&session, &mut progress).unwrap();

    let captured = Arc::new(Mutex::new(Vec::new()));
    let writer: Arc<dyn ProtocolEmitter> = Arc::new(Capture(captured.clone()));
    let mut outputs = ToolOutputs::default();
    let round = outputs.round(&tools, &ToolPolicy::Unrestricted, 100_000, 1);
    let batch = execute_tool_calls_with_progress(
        &tools,
        &[call],
        &Arc::new(ToolApprovalManager::new()),
        None,
        &writer,
        "msg",
        "round",
        true,
        &[],
        None,
        CompactLevel::Safe,
        true,
        &mut progress,
        None,
        Some(&round),
    )
    .await
    .unwrap();
    drop(progress);
    let ContentBlock::ToolResult {
        content,
        is_error: true,
        tool_use_id,
    } = &batch.results[0]
    else {
        panic!()
    };
    assert_eq!(tool_use_id, "abc");
    assert!(content.len() <= 12 * 1024 && !content.contains("middle-needle-123"));
    assert_eq!(captured.lock().unwrap()[0], *content);
    let saved = sessions.load("journal").unwrap();
    assert!(matches!(&saved.messages.last().unwrap().content[0],
        ContentBlock::ToolResult{is_error:true, content:checkpoint, ..} if checkpoint == content));

    outputs.register(&mut tools);
    let round = outputs.round(&tools, &ToolPolicy::Unrestricted, 100_000, 1);
    let call = ContentBlock::ToolUse {
        id: "page".into(),
        name: READ_OUTPUT.into(),
        extra: None,
        input: json!({"id":reference(content),"find":"middle-needle-123","limit":17}),
    };
    let manager = Arc::new(ToolApprovalManager::new());
    let rejected: Arc<dyn ProtocolEmitter> = Arc::new(Reject(manager.clone()));
    let denied = execute_tool_calls_with_progress(
        &tools,
        std::slice::from_ref(&call),
        &manager,
        None,
        &rejected,
        "msg",
        "decline",
        false,
        &[],
        None,
        CompactLevel::Safe,
        false,
        &mut ToolProgress::default(),
        None,
        Some(&round),
    )
    .await
    .unwrap();
    assert!(
        matches!(&denied.results[0], ContentBlock::ToolResult { content, is_error:true, .. }
        if content == "Tool denied: user declined")
    );

    let batch = execute_authorized_calls(
        &tools,
        &[call],
        &Arc::new(Mutex::new(ToolConfirmer::new(true, vec![]))),
        None,
        CompactLevel::Full,
        true,
        None,
        Some(&round),
    )
    .await
    .unwrap();
    let ContentBlock::ToolResult {
        content,
        is_error: false,
        ..
    } = &batch.results[0]
    else {
        panic!()
    };
    let page: Value = serde_json::from_str(content).unwrap();
    assert_eq!(page["text"], "middle-needle-123");
    assert_eq!(counter.load(Ordering::SeqCst), 1);
}
