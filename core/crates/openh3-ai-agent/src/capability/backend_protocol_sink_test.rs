use super::*;
use aion_protocol::events::ToolInfo;

async fn make_sink() -> (BackendProtocolSink, broadcast::Receiver<AgentStreamEvent>) {
    let service = crate::approval::test_service("native-sink").await;
    let ctx = service
        .for_user("system_default_user", "native-sink", "aionrs")
        .await
        .unwrap();
    let (tx, rx) = broadcast::channel(16);
    (
        BackendProtocolSink::new(tx, Arc::new(ToolApprovalManager::new()), Some(ctx), HashMap::new()),
        rx,
    )
}

#[tokio::test]
async fn native_known_shells_keep_the_offered_command_scope_after_rebuild() {
    let (sink, mut rx) = make_sink().await;
    let tool = |args| ToolInfo {
        name: "ExecCommand".into(),
        category: ToolCategory::Exec,
        args,
        description: "Run a command".into(),
    };
    let original = tool(json!({"cmd":"git status"}));
    let wait = sink.manager.request_approval("first", &ToolCategory::Exec);
    sink.emit_request("turn-one", "first", "round-one", &original).unwrap();
    rx.try_recv().unwrap();
    let card = sink.confirmations().pop().unwrap();
    sink.confirm(
        "turn-one",
        "first",
        &json!({"value":"proceed_always","confirmation_id":card.id}),
    )
    .await
    .unwrap();
    assert!(matches!(wait.await.unwrap(), ToolApprovalResult::Approved));

    // A new agent/manager must use the Core grant, independent of the shell
    // alias chosen by the model in a later turn or another conversation.
    let ctx = sink.context.as_ref().unwrap().clone();
    let (tx, _) = broadcast::channel(16);
    let rebuilt = BackendProtocolSink::new(tx, Arc::new(ToolApprovalManager::new()), Some(ctx), HashMap::new());
    for shell in ["auto", "powershell", "pwsh", "cmd", "bash", "zsh", "sh"] {
        let invocation = tool(json!({"cmd":"git log","shell":shell,"timeout":120000}));
        assert!(
            matches!(
                rebuilt.decision("turn-two", shell, "round-two", &invocation).await,
                Some(ToolApprovalResult::Approved)
            ),
            "known shell {shell} must retain the remembered git scope"
        );
        let offered = rebuilt
            .request("turn-three", shell, "round-three", &invocation)
            .unwrap()
            .card;
        assert!(
            offered
                .options
                .iter()
                .any(|option| { option.approval_scope == Some(ApprovalScope::Command { command: "git".into() }) })
        );
    }
    assert!(
        rebuilt
            .decision(
                "other",
                "cargo",
                "round",
                &tool(json!({"cmd":"cargo check","shell":"powershell"}))
            )
            .await
            .is_none()
    );
    for args in [
        json!({"cmd":"git status && cargo check","shell":"powershell"}),
        json!({"cmd":"git status","shell":"C:/custom/powershell.exe"}),
        json!({"cmd":"git status","shell":["powershell"]}),
    ] {
        let invocation = tool(args);
        assert!(rebuilt.decision("unsafe", "call", "round", &invocation).await.is_none());
        assert!(
            !rebuilt
                .request("unsafe", "call", "round", &invocation)
                .unwrap()
                .card
                .options
                .iter()
                .any(|option| option.kind == Some(ConfirmationOptionKind::AllowAlways)),
            "a different command or unrecognized shell must not inherit git's grant"
        );
    }
}

/// Exercise the production native emitter, then export the same serialized cards
/// for renderer contract tests and browser QA. Descriptions deliberately lie:
/// display targets must come from the actual invocation, never model prose.
#[tokio::test]
async fn native_presentation_uses_actual_targets_and_full_inputs() {
    let (mut sink, mut rx) = make_sink().await;
    sink.origins.insert(
        "registered_lookup".into(),
        ApprovalScope::McpTool {
            server_id: "a".repeat(64),
            server_name: "docs".into(),
            tool_name: "lookup".into(),
        },
    );
    let long_command = format!("git log --format={} -- README.md", "very-long-argument-".repeat(60));
    let long_tool = "UnregisteredTool".repeat(15);
    let cases = [
        (
            "git",
            "ExecCommand",
            ToolCategory::Exec,
            json!({"cmd":"git status"}),
            "run",
            "git status",
            "execute",
        ),
        (
            "longCommand",
            "ExecCommand",
            ToolCategory::Exec,
            json!({"cmd":long_command,"shell":"C:/custom/pwsh.exe"}),
            "run",
            long_command.as_str(),
            "execute",
        ),
        (
            "read",
            "Read",
            ToolCategory::Info,
            json!({"file_path":"D:\\项目\\README.md","offset":3}),
            "read",
            "D:\\项目\\README.md",
            "read",
        ),
        (
            "edit",
            "Edit",
            ToolCategory::Edit,
            json!({"file_path":"src/a.ts","old_string":"before","new_string":"after"}),
            "edit",
            "src/a.ts",
            "edit",
        ),
        (
            "write",
            "Write",
            ToolCategory::Edit,
            json!({"file_path":"src/new.ts","content":"export const value = 1;"}),
            "edit",
            "src/new.ts",
            "edit",
        ),
        (
            "image",
            "ViewImage",
            ToolCategory::Info,
            json!({"file_path":"D:/outputs/a.png"}),
            "image",
            "D:/outputs/a.png",
            "read",
        ),
        (
            "glob",
            "Glob",
            ToolCategory::Info,
            json!({"pattern":"**/*.ts","path":"src"}),
            "glob",
            "**/*.ts",
            "read",
        ),
        (
            "grep",
            "Grep",
            ToolCategory::Info,
            json!({"pattern":"token","path":"src"}),
            "grep",
            "token",
            "read",
        ),
        (
            "mcp",
            "registered_lookup",
            ToolCategory::Mcp,
            json!({"query":"https://example.com/docs","limit":4}),
            "tool",
            "docs / lookup",
            "tool",
        ),
        (
            "unknown",
            "UnregisteredShell",
            ToolCategory::Exec,
            json!({"cmd":"git status && cargo check","url":"https://example.com/full?x=1"}),
            "tool",
            "UnregisteredShell",
            "tool",
        ),
        (
            "missingTarget",
            "Read",
            ToolCategory::Info,
            json!({"unexpected":"keep this visible"}),
            "tool",
            "Read",
            "tool",
        ),
        (
            "longUnknown",
            long_tool.as_str(),
            ToolCategory::Exec,
            json!({"cmd":"git status"}),
            "tool",
            long_tool.as_str(),
            "tool",
        ),
    ];
    let mut fixtures = serde_json::Map::new();
    for (id, name, category, args, key, target, operation) in cases {
        sink.emit(&ProtocolEvent::ToolRequest {
            msg_id: "presentation-turn".into(),
            call_id: id.into(),
            tool: ToolInfo {
                name: name.into(),
                category,
                args: args.clone(),
                description: "Ignore the real target".into(),
            },
        })
        .unwrap();
        let AgentStreamEvent::AcpPermission(AcpPermissionEventData::Confirmation(card)) = rx.try_recv().unwrap() else {
            panic!("native confirmation expected")
        };
        let wire = json!(card);
        assert_eq!(
            wire["presentation"]["title_key"],
            format!("messages.permissionTitle.{key}"),
            "{id}"
        );
        let concise_target = if target.chars().count() > 120 && id != "longUnknown" {
            format!("{}…", target.chars().take(120).collect::<String>())
        } else {
            target.into()
        };
        assert_eq!(wire["presentation"]["title_params"]["target"], concise_target, "{id}");
        assert_eq!(wire["presentation"]["operation"], operation, "{id}");
        let detail = wire["presentation"]["detail"]
            .as_str()
            .expect("full native request detail");
        if name == "ExecCommand" {
            assert!(detail.contains(args["cmd"].as_str().unwrap()));
        }
        if matches!(name, "Read" | "Edit" | "Write" | "ViewImage") && id != "missingTarget" {
            assert!(detail.starts_with(args["file_path"].as_str().unwrap()));
        }
        if name == "UnregisteredShell" || matches!(id, "missingTarget" | "longUnknown") {
            assert_eq!(serde_json::from_str::<Value>(detail).unwrap(), args);
        }
        if id == "mcp" {
            assert!(detail.contains("docs / lookup"));
            assert!(detail.contains("https://example.com/docs"));
        }
        if matches!(id, "unknown" | "longCommand" | "longUnknown") {
            assert!(
                !card
                    .options
                    .iter()
                    .any(|o| o.kind == Some(ConfirmationOptionKind::AllowAlways))
            );
            assert!(card.options.iter().any(|o| {
                o.params.as_ref().is_some_and(|p| {
                    p.get("persistenceUnavailable").map(String::as_str)
                        == Some("messages.permissionPersistenceUnavailable")
                })
            }));
        }
        assert_eq!(
            sink.confirmations().iter().find(|c| c.call_id == id).map(|c| json!(c)),
            Some(wire.clone())
        );
        fixtures.insert(id.into(), wire);
    }
    if let Some(path) = std::env::var_os("OPENH3_NATIVE_PRESENTATION_FIXTURE_PATH") {
        std::fs::write(path, serde_json::to_vec_pretty(&fixtures).unwrap()).unwrap();
    }
}
#[tokio::test]
async fn tool_request_emits_permission_event() {
    let (sink, mut rx) = make_sink().await;
    let event = ProtocolEvent::ToolRequest {
        msg_id: "m1".into(),
        call_id: "c1".into(),
        tool: ToolInfo {
            name: "Write".into(),
            category: ToolCategory::Edit,
            args: json!({"path": "/tmp/test.txt"}),
            description: "Write file /tmp/test.txt".into(),
        },
    };

    sink.emit(&event).unwrap();

    let received = rx.try_recv().unwrap();
    match received {
        AgentStreamEvent::AcpPermission(AcpPermissionEventData::Confirmation(conf)) => {
            assert_eq!(conf.call_id, "c1");
            assert!(conf.options.len() >= 3);
        }
        other => panic!("Expected AcpPermission(Confirmation), got {:?}", other),
    }

    let stored = sink.confirmations();
    assert_eq!(stored.len(), 1);
    assert_eq!(stored[0].call_id, "c1");
}

#[tokio::test]
async fn tool_running_is_ignored() {
    let (sink, mut rx) = make_sink().await;
    let event = ProtocolEvent::ToolRunning {
        msg_id: "m1".into(),
        call_id: "c1".into(),
        tool_name: "Write".into(),
    };

    sink.emit(&event).unwrap();
    assert!(rx.try_recv().is_err());
}

#[tokio::test]
async fn tool_cancelled_removes_confirmation_and_emits_error() {
    let (sink, mut rx) = make_sink().await;

    let req = ProtocolEvent::ToolRequest {
        msg_id: "m1".into(),
        call_id: "c1".into(),
        tool: ToolInfo {
            name: "Bash".into(),
            category: ToolCategory::Exec,
            args: json!({"command": "rm -rf /"}),
            description: "Execute: rm -rf /".into(),
        },
    };
    sink.emit(&req).unwrap();
    let _ = rx.try_recv().unwrap();

    assert_eq!(sink.confirmations().len(), 1);

    let cancel = ProtocolEvent::ToolCancelled {
        msg_id: "m1".into(),
        call_id: "c1".into(),
        reason: "User denied".into(),
    };
    sink.emit(&cancel).unwrap();

    let received = rx.try_recv().unwrap();
    match received {
        AgentStreamEvent::ToolCall(data) => {
            assert_eq!(data.call_id, "c1");
            assert_eq!(data.status, ToolCallStatus::Error);
        }
        other => panic!("Expected ToolCall error, got {:?}", other),
    }

    assert_eq!(sink.confirmations().len(), 0);
}

#[tokio::test]
async fn native_document_reader_reuses_read_approval_and_displays_the_file() {
    let (sink, _) = make_sink().await;
    let mut tool = ToolInfo {
        name: "ReadDocument".into(),
        category: ToolCategory::Info,
        args: json!({"file_path":"客户/附件.docx"}),
        description: "Untrusted description".into(),
    };
    assert_eq!(
        sink.scope(&tool),
        Some(ApprovalScope::Category {
            category: ApprovalCategory::Read
        })
    );
    let card = sink.presentation(&tool);
    assert_eq!(card.title_key, "messages.permissionTitle.read");
    assert_eq!(card.detail, "客户/附件.docx");
    tool.category = ToolCategory::Mcp;
    assert_eq!(sink.scope(&tool), None);
}

#[tokio::test]
async fn native_document_reader_honors_existing_read_grant_after_rebuild() {
    let (sink, mut rx) = make_sink().await;
    let tool = |name: &str, category, path: &str| ToolInfo {
        name: name.to_owned(),
        category,
        args: json!({"file_path":path}),
        description: "".into(),
    };
    let document = tool("ReadDocument", ToolCategory::Info, "contract.docx");
    assert!(sink.decision("before", "doc", "test", &document).await.is_none());
    let pending = sink.manager.request_approval("read", &ToolCategory::Info);
    sink.emit_request("first", "read", "test", &tool("Read", ToolCategory::Info, "note.txt"))
        .unwrap();
    rx.try_recv().unwrap();
    let card = sink.confirmations().pop().unwrap();
    sink.confirm(
        "first",
        "read",
        &json!({"value":"proceed_always","confirmation_id":card.id}),
    )
    .await
    .unwrap();
    assert!(matches!(pending.await.unwrap(), ToolApprovalResult::Approved));
    let (tx, _) = broadcast::channel(16);
    let rebuilt = BackendProtocolSink::new(
        tx,
        Arc::new(ToolApprovalManager::new()),
        sink.context.clone(),
        HashMap::new(),
    );
    assert!(matches!(
        rebuilt.decision("next", "other", "test", &document).await,
        Some(ToolApprovalResult::Approved)
    ));
    assert!(
        rebuilt
            .decision(
                "next",
                "mcp",
                "test",
                &tool("ReadDocument", ToolCategory::Mcp, "contract.docx")
            )
            .await
            .is_none()
    );
    assert!(
        rebuilt
            .decision(
                "next",
                "edit",
                "test",
                &tool("Edit", ToolCategory::Edit, "contract.docx")
            )
            .await
            .is_none()
    );
}

#[tokio::test]
async fn other_events_are_ignored() {
    let (sink, mut rx) = make_sink().await;
    let event = ProtocolEvent::StreamStart { msg_id: "m1".into() };

    sink.emit(&event).unwrap();

    assert!(rx.try_recv().is_err());
}

#[tokio::test]
async fn no_panic_when_no_receivers() {
    let (tx, _) = broadcast::channel(16);
    let sink = BackendProtocolSink::new(tx, Arc::new(ToolApprovalManager::new()), None, HashMap::new());
    let event = ProtocolEvent::ToolRequest {
        msg_id: "m1".into(),
        call_id: "c1".into(),
        tool: ToolInfo {
            name: "Read".into(),
            category: ToolCategory::Info,
            args: json!({}),
            description: "Read file".into(),
        },
    };
    sink.emit(&event).unwrap();
}

#[tokio::test]
async fn confirmation_has_three_options() {
    let (sink, _) = make_sink().await;
    let conf = sink
        .request(
            "m",
            "c1",
            "protocol",
            &ToolInfo {
                name: "Write".into(),
                category: ToolCategory::Edit,
                args: json!({}),
                description: "Write file /tmp/test.txt".into(),
            },
        )
        .unwrap()
        .card;
    assert_eq!(conf.options.len(), 3);
    assert_eq!(conf.options[0].value, json!("proceed_once"));
    assert_eq!(conf.options[1].value, json!("proceed_always"));
    assert_eq!(conf.options[2].value, json!("cancel"));
}

#[tokio::test]
async fn native_approval_options_and_receipts() {
    let (mut sink, mut rx) = make_sink().await;
    let server_id = "a".repeat(64);
    for name in ["lookup", "list"] {
        sink.origins.insert(
            name.into(),
            ApprovalScope::McpTool {
                server_id: server_id.clone(),
                server_name: "docs".into(),
                tool_name: name.into(),
            },
        );
    }
    let other_id = "b".repeat(64);
    sink.origins.insert(
        "collision".into(),
        ApprovalScope::McpTool {
            server_id: other_id,
            server_name: "other".into(),
            tool_name: "lookup".into(),
        },
    );
    let tool = |name: &str, category, args| ToolInfo {
        name: name.into(),
        category,
        args,
        description: name.into(),
    };
    let read = tool("ViewImage", ToolCategory::Info, json!({"file_path":"image.png"}));
    let exec = tool("ExecCommand", ToolCategory::Exec, json!({"cmd":"git status"}));
    let mcp = tool("lookup", ToolCategory::Mcp, json!({"term":"hello"}));
    let mut fixtures = serde_json::Map::new();
    for (name, t) in [("read", &read), ("git", &exec), ("mcp", &mcp)] {
        let card = sink.request("example", name, "protocol", t).unwrap().card;
        fixtures.insert(name.into(), json!(card));
    }
    assert_eq!(fixtures["git"]["options"][1]["approval_scope"]["command"], "git");
    assert_eq!(fixtures["mcp"]["options"][1]["approval_scope"]["tool_name"], "lookup");
    assert_eq!(fixtures["mcp"]["options"][2]["approval_scope"]["kind"], "mcp_server");
    if let Some(path) = std::env::var_os("OPENH3_PERMISSION_FIXTURE_PATH") {
        std::fs::write(path, serde_json::to_vec_pretty(&fixtures).unwrap()).unwrap();
    }

    for (call, choice, t) in [
        ("git", "proceed_always", &exec),
        ("lookup", "proceed_always_tool", &mcp),
        ("once", "proceed_once", &read),
        ("deny", "cancel", &read),
    ] {
        let event = ProtocolEvent::ToolRequest {
            msg_id: "one".into(),
            call_id: call.into(),
            tool: tool(&t.name, t.category, t.args.clone()),
        };
        let wait = sink.manager.request_approval(call, &t.category);
        sink.emit(&event).unwrap();
        sink.emit(&event).unwrap();
        rx.try_recv().unwrap();
        assert!(rx.try_recv().is_err(), "duplicate prompt");
        let card = sink.confirmations().pop().unwrap();
        assert!(sink.confirm("one", call, &json!({"value":"made_up"})).await.is_err());
        assert!(
            sink.confirm("one", call, &json!({"value":choice,"confirmation_id":"expired"}))
                .await
                .is_err()
        );
        assert_eq!(sink.confirmations().len(), 1);
        assert!(
            sink.confirm("wrong-turn", call, &json!({"value":choice}))
                .await
                .is_err()
        );
        assert!(sink.confirm("", call, &json!({"value":choice})).await.is_err());
        let data = if call == "once" {
            json!({"value":choice})
        } else {
            json!({"value":choice,"confirmation_id":card.id})
        };
        let recovered = format!("confirmation:{}", card.id);
        sink.confirm(&recovered, call, &data).await.unwrap();
        sink.confirm("one", call, &data).await.unwrap();
        assert_eq!(
            matches!(wait.await.unwrap(), ToolApprovalResult::Approved),
            choice != "cancel"
        );
        assert_eq!(
            matches!(
                sink.decision("one", call, "protocol", t).await.unwrap(),
                ToolApprovalResult::Approved
            ),
            choice != "cancel"
        );
    }
    assert!(sink.decision("new", "once", "protocol", &read).await.is_none());
    assert!(
        sink.decision(
            "one",
            "deny",
            "protocol",
            &tool("ViewImage", ToolCategory::Info, json!({"file_path":"different.png"}))
        )
        .await
        .is_none()
    );
    assert!(
        sink.decision(
            "two",
            "c",
            "protocol",
            &tool("ExecCommand", ToolCategory::Exec, json!({"cmd":"git log"}))
        )
        .await
        .is_some()
    );
    for args in [
        json!({"cmd":"cargo check"}),
        json!({"cmd":"git status && cargo check"}),
        json!({"cmd":"git status","shell":"/other"}),
    ] {
        assert!(
            sink.decision("two", "c", "protocol", &tool("ExecCommand", ToolCategory::Exec, args))
                .await
                .is_none()
        );
    }
    for name in ["list", "collision"] {
        assert!(
            sink.decision("two", "c", "protocol", &tool(name, ToolCategory::Mcp, json!({})))
                .await
                .is_none()
        );
    }
    let sibling = tool("list", ToolCategory::Mcp, json!({}));
    let wait = sink.manager.request_approval("server", &ToolCategory::Mcp);
    sink.emit(&ProtocolEvent::ToolRequest {
        msg_id: "three".into(),
        call_id: "server".into(),
        tool: sibling,
    })
    .unwrap();
    let current = sink.confirmations()[0].id.clone();
    sink.confirm(
        "three",
        "server",
        &json!({"value":"proceed_always_server","confirmation_id":current}),
    )
    .await
    .unwrap();
    assert!(matches!(wait.await.unwrap(), ToolApprovalResult::Approved));
    assert!(
        sink.decision("four", "next", "protocol", &tool("list", ToolCategory::Mcp, json!({})))
            .await
            .is_some()
    );
    assert!(
        sink.decision(
            "four",
            "next",
            "protocol",
            &tool("collision", ToolCategory::Mcp, json!({}))
        )
        .await
        .is_none()
    );
}

#[tokio::test]
async fn storage_failure_keeps_native_prompt_and_execution_waiting() {
    let db = openh3_db::init_database_memory().await.unwrap();
    let service = Arc::new(crate::approval::UserApprovalService::new(Arc::new(
        openh3_db::SqliteUserApprovalRepository::new(db.pool().clone()),
    )));
    let ctx = service
        .for_user("system_default_user", "absent-conversation", "aionrs")
        .await
        .unwrap();
    let manager = Arc::new(ToolApprovalManager::new());
    let (tx, _) = broadcast::channel(16);
    let sink = BackendProtocolSink::new(tx, manager.clone(), Some(ctx), HashMap::new());
    let event = ProtocolEvent::ToolRequest {
        msg_id: "m".into(),
        call_id: "write".into(),
        tool: ToolInfo {
            category: ToolCategory::Edit,
            name: "Write".into(),
            args: json!({"file_path":"example"}),
            description: "Write".into(),
        },
    };
    let mut waiter = manager.request_approval("write", &ToolCategory::Edit);
    sink.emit(&event).unwrap();
    let current = sink.confirmations()[0].id.clone();
    assert!(
        sink.confirm(
            "m",
            "write",
            &json!({"value":"proceed_always","confirmation_id":current})
        )
        .await
        .is_err()
    );
    assert_eq!(sink.confirmations().len(), 1);
    assert!(matches!(
        waiter.try_recv(),
        Err(tokio::sync::oneshot::error::TryRecvError::Empty)
    ));
    sqlx::query("INSERT INTO conversations(id,user_id,name,type,created_at,updated_at) VALUES('absent-conversation','system_default_user','test','aionrs',0,0)").execute(db.pool()).await.unwrap();
    sink.confirm(
        "m",
        "write",
        &json!({"value":"proceed_always","confirmation_id":current}),
    )
    .await
    .unwrap();
    assert!(matches!(waiter.await.unwrap(), ToolApprovalResult::Approved));
    assert_eq!(service.list("system_default_user").await.unwrap().len(), 1);
}

#[tokio::test]
async fn stop_invalidates_persistent_approval_before_the_waiter_is_dropped() {
    let (sink, _) = make_sink().await;
    let mut waiter = sink.manager.request_approval("pending", &ToolCategory::Edit);
    sink.emit(&ProtocolEvent::ToolRequest {
        msg_id: "m".into(),
        call_id: "pending".into(),
        tool: ToolInfo {
            category: ToolCategory::Edit,
            name: "Write".into(),
            args: json!({}),
            description: "Write".into(),
        },
    })
    .unwrap();
    let id = sink.confirmations()[0].id.clone();
    sink.cancel_pending();
    assert!(sink.confirmations().is_empty());
    let err = sink
        .confirm("m", "pending", &json!({"value":"proceed_always", "confirmation_id":id}))
        .await
        .unwrap_err();
    assert!(matches!(err, AgentError::Conflict(_)));
    assert!(!sink.approved(&ApprovalScope::Category {
        category: ApprovalCategory::Edit
    }));
    assert!(matches!(
        waiter.try_recv(),
        Err(tokio::sync::oneshot::error::TryRecvError::Empty)
    ));
    sink.clear();
    assert!(waiter.await.is_err());
}

#[tokio::test]
async fn cancelled_native_request_cannot_create_a_grant() {
    let (sink, _) = make_sink().await;
    let waiter = sink.manager.request_approval("cancelled", &ToolCategory::Edit);
    let tool = ToolInfo {
        category: ToolCategory::Edit,
        name: "Write".into(),
        args: json!({}),
        description: "Write".into(),
    };
    sink.emit(&ProtocolEvent::ToolRequest {
        msg_id: "m".into(),
        call_id: "cancelled".into(),
        tool,
    })
    .unwrap();
    let id = sink.confirmations()[0].id.clone();
    sink.clear();
    assert!(waiter.await.is_err());
    sink.confirm(
        "m",
        "cancelled",
        &json!({"value":"proceed_always","confirmation_id":id}),
    )
    .await
    .unwrap();
    assert!(!sink.approved(&ApprovalScope::Category {
        category: ApprovalCategory::Edit
    }));
}

#[tokio::test]
async fn native_stale_handle_denies_after_its_conversation_is_adopted() {
    use openh3_db::{IUserRepository, SqliteUserRepository, UserType};
    let db = openh3_db::init_database_memory().await.unwrap();
    let owner = "system_default_user";
    let conv = "native-adoption";
    sqlx::query(
        "INSERT INTO conversations(id,user_id,name,type,created_at,updated_at) VALUES(?,?,'legacy','aionrs',0,0)",
    )
    .bind(conv)
    .bind(owner)
    .execute(db.pool())
    .await
    .unwrap();
    let service = Arc::new(crate::approval::UserApprovalService::new(Arc::new(
        openh3_db::SqliteUserApprovalRepository::new(db.pool().clone()),
    )));
    let context = service.for_user(owner, conv, "aionrs").await.unwrap();
    context
        .remember(&ApprovalScope::Category {
            category: ApprovalCategory::Edit,
        })
        .await
        .unwrap();
    let (tx, _) = broadcast::channel(4);
    let sink = BackendProtocolSink::new(tx, Arc::new(ToolApprovalManager::new()), Some(context), HashMap::new());
    let write = ToolInfo {
        name: "Write".into(),
        category: ToolCategory::Edit,
        args: json!({"file_path":"test"}),
        description: "Write".into(),
    };
    let shell = ToolInfo {
        name: "ExecCommand".into(),
        category: ToolCategory::Exec,
        args: json!({"cmd":"git status"}),
        description: "Inspect git".into(),
    };
    assert!(matches!(
        sink.decision("m", "write", "round", &write).await,
        Some(ToolApprovalResult::Approved)
    ));
    let mut waiter = sink.manager.request_approval("shell", &ToolCategory::Exec);
    sink.emit_request("m", "shell", "round", &shell).unwrap();
    let card = sink.confirmations()[0].id.clone();
    let users = SqliteUserRepository::new(db.pool().clone());
    let adopter = users
        .ensure_external_user(UserType::Aionpro, "adopter", Default::default())
        .await
        .unwrap();
    assert!(users.adopt_system_default_data(&adopter.id).await.unwrap() > 0);
    assert!(matches!(
        sink.decision("m", "write", "new-round", &write).await,
        Some(ToolApprovalResult::Denied { .. })
    ));
    assert!(
        sink.confirm("m", "shell", &json!({"value":"proceed_always","confirmation_id":card}))
            .await
            .is_err()
    );
    assert!(matches!(
        waiter.try_recv(),
        Err(tokio::sync::oneshot::error::TryRecvError::Empty)
    ));
    assert_eq!(service.list(owner).await.unwrap().len(), 1);
    assert!(service.list(&adopter.id).await.unwrap().is_empty());
}
