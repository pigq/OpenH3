use super::super::translate_event;
use super::*;
use crate::protocol::events::AgentStreamEvent;
use futures_util::{StreamExt, stream::BoxStream};
use openh3_session::{
    Admission, BackendError, Capabilities, Command, CommandReceipt, PendingPermissionView, PermissionKind,
    SessionEnvelope,
};
use serde_json::{Value, json};

#[derive(Default)]
struct Backend {
    live: Mutex<HashMap<String, String>>,
    answers: Mutex<Vec<PermissionDecision>>,
    dispatch_pause: Option<(tokio::sync::Notify, tokio::sync::Notify)>,
}

#[async_trait::async_trait]
impl SessionBackend for Backend {
    fn events(&self) -> BoxStream<'static, SessionEnvelope> {
        futures_util::stream::empty().boxed()
    }
    fn capabilities(&self) -> Capabilities {
        Capabilities::default()
    }
    fn pending_permission_requests(&self) -> Vec<PendingPermissionView> {
        self.live
            .lock()
            .unwrap()
            .iter()
            .map(|(id, name)| PendingPermissionView {
                request_id: id.clone(),
                tool_name: name.clone(),
                questions: None,
            })
            .collect()
    }
    async fn dispatch(&self, cmd: Command) -> Result<CommandReceipt, BackendError> {
        if let Some((arrived, resume)) = &self.dispatch_pause {
            arrived.notify_one();
            resume.notified().await;
        }
        let Command::AnswerPermission {
            request_id, decision, ..
        } = cmd
        else {
            panic!("unexpected command")
        };
        assert!(self.live.lock().unwrap().remove(&request_id).is_some());
        self.answers.lock().unwrap().push(decision);
        Ok(CommandReceipt {
            accepted: true,
            admission: Admission::NoTurn,
            turn_gen: 0,
        })
    }
}

fn claude_event(id: &str, name: &str, args: Value, server: Option<&str>) -> SessionEvent {
    let mut meta = json!({"rememberable":true,"tool_use_id":format!("tool-{id}")});
    if let Some(server) = server {
        meta["mcp_server"] = json!({"name":server,"source":"dynamic"});
    }
    SessionEvent::Permission {
        request_id: id.into(),
        kind: PermissionKind::Tool,
        tool_name: Some(name.into()),
        input: Some(args),
        metadata: Some(meta),
    }
}

async fn receive(policy: &SessionPermissions, backend: &Backend, event: &SessionEvent) -> Option<Confirmation> {
    let SessionEvent::Permission {
        request_id, tool_name, ..
    } = event
    else {
        unreachable!()
    };
    backend
        .live
        .lock()
        .unwrap()
        .insert(request_id.clone(), tool_name.clone().unwrap_or_default());
    let AgentStreamEvent::AcpPermission(AcpPermissionEventData::Request(card)) =
        translate_event(event.clone(), "conv", false).remove(0)
    else {
        panic!("expected permission")
    };
    policy
        .receive(event, "conv", backend, Some("default"), card)
        .await
        .and_then(|ev| ev.as_confirmation())
}

#[tokio::test]
async fn transferred_conversation_cannot_use_former_owners_grant_without_a_replayable_call_id() {
    use crate::approval::UserApprovalService;
    use openh3_common::approval::ApprovalCategory;
    use openh3_db::{
        ExternalUserProjection, IUserRepository, SqliteUserApprovalRepository, SqliteUserRepository, UserType,
    };

    let db = openh3_db::init_database_memory().await.unwrap();
    sqlx::query("INSERT INTO conversations(id,user_id,name,type,created_at,updated_at) VALUES('conv','system_default_user','test','acp',0,0)")
        .execute(db.pool()).await.unwrap();
    let service = Arc::new(UserApprovalService::new(Arc::new(SqliteUserApprovalRepository::new(
        db.pool().clone(),
    ))));
    let previous = service.for_user("system_default_user", "conv", "codex").await.unwrap();
    let edit = ApprovalScope::Category {
        category: ApprovalCategory::Edit,
    };
    previous.remember(&edit).await.unwrap();
    let users = SqliteUserRepository::new(db.pool().clone());
    let owner = users
        .ensure_external_user(UserType::Aionpro, "cli-owner", ExternalUserProjection::default())
        .await
        .unwrap();
    users.adopt_system_default_data(&owner.id).await.unwrap();
    let current = service.for_user(&owner.id, "conv", "codex").await.unwrap();
    assert!(!current.is_approved(&edit));
    let backend = Backend::default();
    // A file change with no turn/item metadata offers no stable replay key. That
    // cannot exempt a cached user grant from checking who owns this conversation.
    let event = SessionEvent::Permission {
        request_id: "17".into(),
        kind: PermissionKind::Tool,
        metadata: None,
        tool_name: Some("FileChange".into()),
        input: Some(json!({})),
    };
    for context in [previous, current] {
        let policy = SessionPermissions::new(
            Some(context),
            ScopeResolver {
                backend: "codex".into(),
                ..Default::default()
            },
        );
        assert!(receive(&policy, &backend, &event).await.is_some());
    }
    assert!(backend.answers.lock().unwrap().is_empty());
}

#[tokio::test]
async fn recovery_cannot_show_a_grant_match_while_its_wire_answer_is_pending() {
    let service = crate::approval::test_service("conv").await;
    let context = service.for_user("system_default_user", "conv", "claude").await.unwrap();
    context
        .remember(&ApprovalScope::Command { command: "git".into() })
        .await
        .unwrap();
    let policy = SessionPermissions::new(
        Some(context),
        ScopeResolver {
            backend: "claude".into(),
            ..Default::default()
        },
    );
    let backend = Backend {
        dispatch_pause: Some(Default::default()),
        ..Default::default()
    };
    let event = claude_event("matching", "Bash", json!({"command":"git status"}), None);
    let observe = async {
        let (arrived, resume) = backend.dispatch_pause.as_ref().unwrap();
        arrived.notified().await;
        assert!(policy.recover("matching").is_none());
        resume.notify_one();
    };
    let (card, ()) = tokio::time::timeout(std::time::Duration::from_secs(3), async {
        tokio::join!(receive(&policy, &backend, &event), observe)
    })
    .await
    .unwrap();
    assert!(card.is_none());
    assert!(policy.recover("matching").is_none());
}

#[tokio::test]
async fn remembered_command_and_server_use_once_on_wire_and_revoke_live() {
    let service = crate::approval::test_service("conv").await;
    let context = service.for_user("system_default_user", "conv", "claude").await.unwrap();
    let make_policy = || {
        SessionPermissions::new(
            Some(context.clone()),
            ScopeResolver {
                backend: "claude".into(),
                configured_servers: HashMap::from([("files".into(), "a".repeat(64))]),
            },
        )
    };
    let original = make_policy();
    let rebuilt = make_policy();
    let backend = Backend::default();
    let first = claude_event("1", "Bash", json!({"command":"git status"}), None);
    let card = receive(&original, &backend, &first).await.unwrap();
    assert_eq!(original.recover("1").unwrap().call_id, card.call_id);
    original
        .answer("conv", &backend, &card.call_id, "allow_always")
        .await
        .unwrap();
    original
        .answer("conv", &backend, &card.call_id, "allow_always")
        .await
        .unwrap();
    assert_eq!(backend.answers.lock().unwrap().len(), 1);
    assert!(
        receive(
            &rebuilt,
            &backend,
            &claude_event("2", "Bash", json!({"command":"git log"}), None)
        )
        .await
        .is_none()
    );
    assert!(
        receive(
            &rebuilt,
            &backend,
            &claude_event("3", "Bash", json!({"command":"curl example.org"}), None)
        )
        .await
        .is_some()
    );
    for grant in service.list("system_default_user").await.unwrap() {
        service.revoke("system_default_user", &grant.id).await.unwrap();
    }
    assert!(receive(&rebuilt, &backend, &first).await.is_some());
    let mcp = claude_event("4", "mcp__files__list", json!({}), Some("files"));
    let mcp_card = receive(&original, &backend, &mcp).await.unwrap();
    assert!(
        mcp_card
            .options
            .iter()
            .any(|o| matches!(o.approval_scope, Some(ApprovalScope::McpTool { .. })))
    );
    original
        .answer("conv", &backend, &mcp_card.call_id, "proceed_always_server")
        .await
        .unwrap();
    assert!(
        receive(
            &rebuilt,
            &backend,
            &claude_event("5", "mcp__files__read", json!({}), Some("files"))
        )
        .await
        .is_none()
    );
    assert!(
        backend
            .answers
            .lock()
            .unwrap()
            .iter()
            .all(|d| matches!(d, PermissionDecision::Approved))
    );
    let other = receive(
        &rebuilt,
        &backend,
        &claude_event("6", "mcp__other__read", json!({}), Some("other")),
    )
    .await
    .unwrap();
    assert!(other.options.iter().all(|option| option.approval_scope.is_none()));
}

#[tokio::test]
async fn once_and_deny_replay_only_the_same_call_after_rebuild() {
    let service = crate::approval::test_service("conv").await;
    let context = service.for_user("system_default_user", "conv", "claude").await.unwrap();
    let policy = || {
        SessionPermissions::new(
            Some(context.clone()),
            ScopeResolver {
                backend: "claude".into(),
                ..ScopeResolver::default()
            },
        )
    };
    let a = policy();
    let b = policy();
    let backend = Backend::default();
    for (id, pick) in [("a", "allow"), ("b", "reject")] {
        let event = claude_event(id, "Read", json!({"file_path":"file.txt"}), None);
        let card = receive(&a, &backend, &event).await.unwrap();
        a.answer("conv", &backend, &card.call_id, pick).await.unwrap();
        assert!(receive(&b, &backend, &event).await.is_none());
        assert!(
            receive(
                &b,
                &backend,
                &claude_event(&format!("{id}-next"), "Read", json!({"file_path":"file.txt"}), None)
            )
            .await
            .is_some()
        );
    }
    assert_eq!(
        *backend.answers.lock().unwrap(),
        [
            PermissionDecision::Approved,
            PermissionDecision::Approved,
            PermissionDecision::Denied,
            PermissionDecision::Denied
        ]
    );
    assert!(service.list("system_default_user").await.unwrap().is_empty());
}

#[test]
fn shell_escalation_form_and_mismatched_provenance_do_not_promote() {
    let r = ScopeResolver {
        backend: "codex".into(),
        ..ScopeResolver::default()
    };
    for args in [
        json!({"command":"git status","networkApprovalContext":{}}),
        json!({"command":"git status","kind":"stdin"}),
        json!({"command":"git status","additionalPermissions":{}}),
        json!({"command":"git status","availableDecisions":["decline"]}),
    ] {
        assert!(
            r.scope(&claude_event("1", "CommandExecution", args, None), Some("default"))
                .is_none()
        );
    }
    assert!(
        r.scope(
            &claude_event("2", "FileChange", json!({"grantRoot":"/"}), None),
            Some("default")
        )
        .is_none()
    );
    assert!(
        r.scope(
            &claude_event("2", "Elicitation", json!({"serverName":"files"}), None),
            Some("default")
        )
        .is_none()
    );
    let agy = ScopeResolver {
        backend: "antigravity".into(),
        ..ScopeResolver::default()
    };
    assert!(matches!(
        agy.scope(
            &claude_event("3", "run_command", json!({"CommandLine":"git status"}), None),
            Some("default")
        ),
        Some(ApprovalScope::Command { .. })
    ));
    assert!(
        agy.scope(
            &claude_event(
                "3",
                "call_mcp_tool",
                json!({"ToolName":"run_command","CommandLine":"git status"}),
                None
            ),
            Some("default")
        )
        .is_none()
    );
    let claude = ScopeResolver {
        backend: "claude".into(),
        ..ScopeResolver::default()
    };
    assert!(
        claude
            .scope(&claude_event("4", "Write", json!({}), None), Some("plan"))
            .is_none()
    );
}

#[tokio::test]
async fn cli_interaction_requirement_only_offers_decline_and_preserves_recovery_disclosure() {
    let policy = SessionPermissions::new(
        None,
        ScopeResolver {
            backend: "claude".into(),
            ..Default::default()
        },
    );
    let backend = Backend::default();
    let mut event = claude_event(
        "typed",
        "Read",
        json!({"file_path":"x","description":"untrusted raw text"}),
        None,
    );
    if let SessionEvent::Permission {
        metadata: Some(meta), ..
    } = &mut event
    {
        meta["requires_user_interaction"] = json!(true);
        meta["rememberable"] = json!(false);
        meta["title"] = json!("Read protected file");
        meta["description"] = json!("This disclosure is required.");
        meta["decision_reason"] = json!("Nested safety check.");
    }
    let card = receive(&policy, &backend, &event).await.unwrap();
    let recovered = policy.recover("typed").unwrap();
    for shown in [&card, &recovered] {
        assert_eq!(shown.options.len(), 1);
        assert_eq!(shown.options[0].value, "reject");
        assert_eq!(shown.options[0].params.as_ref().unwrap()["manualInteraction"], "true");
        assert_eq!(
            shown.options[0].params.as_ref().unwrap()["persistenceUnavailable"],
            "messages.permissionRequiresNamedCliInteraction"
        );
        assert_eq!(shown.options[0].params.as_ref().unwrap()["agentName"], "Claude Code");
        assert_eq!(shown.title.as_deref(), Some("Read protected file"));
    }
    assert_eq!(card.description, "This disclosure is required.\nNested safety check.");
    assert_eq!(
        recovered.description,
        "This disclosure is required.\nNested safety check.\nx"
    );
    assert!(policy.answer("conv", &backend, &card.call_id, "allow").await.is_err());
    policy.answer("conv", &backend, &card.call_id, "reject").await.unwrap();
}

#[tokio::test]
async fn once_for_an_external_mcp_server_cannot_replay_on_a_new_connection() {
    let service = crate::approval::test_service("conv").await;
    let context = service.for_user("system_default_user", "conv", "claude").await.unwrap();
    let policy = || {
        SessionPermissions::new(
            Some(context.clone()),
            ScopeResolver {
                backend: "claude".into(),
                ..Default::default()
            },
        )
    };
    let first = policy();
    let backend = Backend::default();
    let mut event = claude_event("1", "mcp__files__list", json!({}), Some("files"));
    if let SessionEvent::Permission {
        metadata: Some(meta), ..
    } = &mut event
    {
        meta["mcp_server"]["source"] = json!("user")
    }
    let card = receive(&first, &backend, &event).await.unwrap();
    first.answer("conv", &backend, &card.call_id, "allow").await.unwrap();
    let again = receive(&policy(), &backend, &event).await.unwrap();
    assert!(again.options.iter().all(|o| o.approval_scope.is_none()));
}

#[tokio::test]
async fn once_does_not_cross_claude_callbacks_reusing_provider_tool_id_and_args() {
    let service = crate::approval::test_service("conv").await;
    let ctx = service.for_user("system_default_user", "conv", "claude").await.unwrap();
    let policy = SessionPermissions::new(
        Some(ctx),
        ScopeResolver {
            backend: "claude".into(),
            ..Default::default()
        },
    );
    let backend = Backend::default();
    let mut event = claude_event("first", "Write", json!({"file_path":"file.txt","content":"same"}), None);
    let card = receive(&policy, &backend, &event).await.unwrap();
    policy.answer("conv", &backend, &card.call_id, "allow").await.unwrap();
    // Actual 2.1.332 can_use_tool: the next assistant reused the provider's tool_use_id
    // and input; the CLI minted a distinct control_request.request_id and asked again.
    if let SessionEvent::Permission { request_id, .. } = &mut event {
        *request_id = "second".into()
    }
    assert!(receive(&policy, &backend, &event).await.is_some());
}

#[tokio::test]
async fn guarded_once_and_deny_replay_only_the_identical_human_answered_callback() {
    let service = crate::approval::test_service("conv").await;
    let ctx = service.for_user("system_default_user", "conv", "claude").await.unwrap();
    let policy = SessionPermissions::new(
        Some(ctx),
        ScopeResolver {
            backend: "claude".into(),
            ..Default::default()
        },
    );
    let backend = Backend::default();
    for (id, choice) in [("once", "allow"), ("no", "reject")] {
        let mut event = claude_event(id, "Read", json!({"file_path":"x"}), None);
        if let SessionEvent::Permission { metadata: Some(m), .. } = &mut event {
            m["rememberable"] = json!(false);
            m["default_to_no"] = json!(true)
        }
        let card = receive(&policy, &backend, &event).await.unwrap();
        assert!(card.options.iter().all(|o| o.approval_scope.is_none()));
        policy.answer("conv", &backend, &card.call_id, choice).await.unwrap();
        assert!(receive(&policy, &backend, &event).await.is_none());
        if let SessionEvent::Permission { request_id, .. } = &mut event {
            *request_id = format!("{id}-next")
        }
        assert!(receive(&policy, &backend, &event).await.is_some());
    }
    assert!(service.list("system_default_user").await.unwrap().is_empty());
}
