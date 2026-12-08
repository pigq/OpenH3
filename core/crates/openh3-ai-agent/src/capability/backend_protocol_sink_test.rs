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
