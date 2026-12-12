use super::*;
use openh3_common::approval::{ApprovalCategory, ApprovalScope};

#[tokio::test]
async fn unavailable_mcp_metadata_does_not_hide_or_block_removal_of_saved_grants() {
    use openh3_db::{SqliteMcpServerRepository, SqliteUserApprovalRepository};
    let db = openh3_db::init_database_memory().await.unwrap();
    let service = Arc::new(
        UserApprovalService::new(Arc::new(SqliteUserApprovalRepository::new(db.pool().clone())))
            .with_mcp_server_repo(Arc::new(SqliteMcpServerRepository::new(db.pool().clone()))),
    );
    let user = "system_default_user";
    let scope = ApprovalScope::McpServer {
        server_id: "a".repeat(64),
        server_name: "docs".into(),
    };
    let context = service.for_user(user, "c", "native").await.unwrap();
    context.remember(&scope).await.unwrap();
    // Keep durable grants usable when only the optional configuration query fails.
    sqlx::query("ALTER TABLE mcp_servers RENAME TO unavailable_mcp_servers")
        .execute(db.pool())
        .await
        .unwrap();
    let rows = service
        .list_for_settings(user)
        .await
        .expect("metadata failure must not hide saved grants");
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].current_config_matches, None);
    assert_eq!(rows[0].scope, scope);
    let restarted = Arc::new(
        UserApprovalService::new(Arc::new(SqliteUserApprovalRepository::new(db.pool().clone())))
            .with_mcp_server_repo(Arc::new(SqliteMcpServerRepository::new(db.pool().clone()))),
    );
    assert!(
        restarted
            .for_user(user, "another", "native")
            .await
            .unwrap()
            .is_approved(&scope)
    );
    assert!(service.revoke(user, &rows[0].id).await.unwrap());
    assert!(!context.is_approved(&scope));
}

#[test]
fn mcp_identity_is_stable_across_serialization_but_bound_to_launch_configuration() {
    let mut row: McpServerRow = serde_json::from_value(serde_json::json!({
        "id":"stable-db-id","user_id":"owner","name":"docs","description":null,"enabled":true,
        "transport_type":"http","transport_config":"{\"url\":\"https://example.test\",\"headers\":{\"Auth\":\"fixture-secret\"}}",
        "tools":null,"last_test_status":"connected","last_connected":null,"original_json":null,
        "builtin":false,"deleted_at":null,"created_at":0,"updated_at":0
    })).unwrap();
    let original = mcp_server_identity(&row).unwrap();
    assert_eq!(original.len(), 64);
    assert!(!original.contains("fixture-secret"));
    row.transport_config = r#"{"headers":{"Auth":"fixture-secret"},"url":"https://example.test"}"#.into();
    assert_eq!(mcp_server_identity(&row).unwrap(), original);
    row.transport_config = r#"{"headers":{"Auth":"changed"},"url":"https://example.test"}"#.into();
    assert_ne!(mcp_server_identity(&row).unwrap(), original);
    row.transport_config = "invalid json".into();
    assert_eq!(mcp_server_identity(&row), None);
}

#[tokio::test]
async fn disk_reopen_preserves_exact_scopes_and_decisions_and_never_adopts_consent() {
    use openh3_db::{
        ExternalUserProjection, IUserRepository, SqliteUserApprovalRepository, SqliteUserRepository, UserType,
        init_database,
    };
    const USER: &str = "system_default_user";
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("approvals.db");
    let digest = fingerprint(&"trusted-config-a").unwrap();
    let changed_config = fingerprint(&"trusted-config-b").unwrap();
    let tool = |id: &str, name: &str| ApprovalScope::McpTool {
        server_id: id.to_owned(),
        server_name: "docs".into(),
        tool_name: name.to_owned(),
    };
    let git = openh3_common::approval::command_scope("git status", None).unwrap();
    let request = fingerprint(&("tool", serde_json::json!({"input":"document"}))).unwrap();
    {
        let db = init_database(&path).await.unwrap();
        sqlx::query(
            "INSERT INTO conversations(id,user_id,name,type,created_at,updated_at) VALUES('c',?,'test','acp',0,0)",
        )
        .bind(USER)
        .execute(db.pool())
        .await
        .unwrap();
        let service = Arc::new(UserApprovalService::new(Arc::new(SqliteUserApprovalRepository::new(
            db.pool().clone(),
        ))));
        let ctx = service.for_user(USER, "c", "native").await.unwrap();
        ctx.remember(&tool(&digest, "lookup")).await.unwrap();
        ctx.record_decision("permanent", &request, true, Some(&git))
            .await
            .unwrap();
        ctx.record_decision("once", &request, true, None).await.unwrap();
        ctx.record_decision("deny", &request, false, None).await.unwrap();
        db.close().await;
    }
    let db = init_database(&path).await.unwrap();
    let service = Arc::new(UserApprovalService::new(Arc::new(SqliteUserApprovalRepository::new(
        db.pool().clone(),
    ))));
    let ctx = service.for_user(USER, "c", "native").await.unwrap();
    assert!(ctx.is_approved(&openh3_common::approval::command_scope("git diff", None).unwrap()));
    assert!(!ctx.is_approved(&openh3_common::approval::command_scope("custom-build diff", None).unwrap()));
    assert!(ctx.is_approved(&tool(&digest, "lookup")));
    assert!(!ctx.is_approved(&tool(&digest, "delete")));
    assert!(!ctx.is_approved(&tool(&changed_config, "lookup")));
    ctx.remember(&ApprovalScope::McpServer {
        server_id: digest.clone(),
        server_name: "docs".into(),
    })
    .await
    .unwrap();
    assert!(ctx.is_approved(&tool(&digest, "delete")));
    assert!(!ctx.is_approved(&tool(&changed_config, "delete")));
    assert_eq!(ctx.prior_decision("once", &request).await.unwrap(), Some(true));
    assert_eq!(ctx.prior_decision("deny", &request).await.unwrap(), Some(false));
    assert_eq!(ctx.prior_decision("permanent", &request).await.unwrap(), Some(true));

    let users = SqliteUserRepository::new(db.pool().clone());
    let external = users
        .ensure_external_user(UserType::Aionpro, "external", ExternalUserProjection::default())
        .await
        .unwrap();
    users.adopt_system_default_data(&external.id).await.unwrap();
    let adopted = service.for_user(&external.id, "c", "native").await.unwrap();
    assert_eq!(adopted.prior_decision("once", &request).await.unwrap(), None);
    // A still-live manager for the former owner must not treat a transfer as
    // a missing receipt and then fall back to that owner's remembered command.
    for call in ["once", "permanent", "brand-new-call"] {
        assert!(matches!(
            ctx.prior_decision(call, &request).await,
            Err(ApprovalError::Storage(DbError::NotFound(_)))
        ));
    }
    // A separate conversation created by the local account after adoption still
    // has access to that account's grants, without inheriting another call receipt.
    sqlx::query("INSERT INTO conversations(id,user_id,name,type,created_at,updated_at) VALUES('still-local',?,'test','acp',1,1)")
        .bind(USER).execute(db.pool()).await.unwrap();
    let still_local = service.for_user(USER, "still-local", "native").await.unwrap();
    assert_eq!(still_local.prior_decision("permanent", &request).await.unwrap(), None);
    assert!(still_local.is_approved(&git));
    assert!(service.list(&external.id).await.unwrap().is_empty());
    assert!(!adopted.is_approved(&git));
    assert_eq!(service.list(USER).await.unwrap().len(), 3);
    sqlx::query("DELETE FROM conversations WHERE id='c'")
        .execute(db.pool())
        .await
        .unwrap();
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM approval_decisions")
            .fetch_one(db.pool())
            .await
            .unwrap(),
        0
    );
    service.clear(USER).await.unwrap();
    assert!(!ctx.is_approved(&git));
    assert!(!ctx.is_approved(&tool(&digest, "lookup")));
    db.close().await;
}

#[tokio::test]
async fn dropped_http_waiter_does_not_separate_the_commit_from_the_live_policy() {
    let service = test_service("c").await;
    let user = "system_default_user";
    let ctx = service.for_user(user, "c", "native").await.unwrap();
    let scope = ApprovalScope::Category {
        category: ApprovalCategory::Edit,
    };
    let digest = fingerprint(&"input").unwrap();
    let mut submit = Box::pin(ctx.record_decision("call", &digest, true, Some(&scope)));
    assert!(futures_util::poll!(&mut submit).is_pending());
    drop(submit);
    // Wait behind the write accepted before the caller disconnected.
    drop(ctx.policy.mutation.lock().await);
    assert!(ctx.is_approved(&scope));
    assert_eq!(ctx.prior_decision("call", &digest).await.unwrap(), Some(true));
    let grants = service.list(user).await.unwrap();
    let mut revoke = Box::pin(service.revoke(user, &grants[0].id));
    assert!(futures_util::poll!(&mut revoke).is_pending());
    drop(revoke);
    drop(ctx.policy.mutation.lock().await);
    assert!(!ctx.is_approved(&scope));
    assert_eq!(ctx.prior_decision("call", &digest).await.unwrap(), None);
}

#[tokio::test]
async fn concurrent_grants_keep_one_id_visible_to_concurrent_hydration() {
    let service = test_service("c").await;
    let scope = ApprovalScope::Category {
        category: ApprovalCategory::Fetch,
    };
    let mut tasks = tokio::task::JoinSet::new();
    for _ in 0..12 {
        let service = service.clone();
        let scope = scope.clone();
        tasks.spawn(async move {
            let ctx = service.for_user("system_default_user", "c", "native").await.unwrap();
            ctx.remember(&scope).await.unwrap();
            ctx
        });
    }
    let mut contexts = Vec::new();
    while let Some(task) = tasks.join_next().await {
        contexts.push(task.unwrap());
    }
    let grants = service.list("system_default_user").await.unwrap();
    assert_eq!(grants.len(), 1);
    assert!(contexts.iter().all(|ctx| ctx.is_approved(&scope)));
    service.revoke("system_default_user", &grants[0].id).await.unwrap();
    assert!(contexts.iter().all(|ctx| !ctx.is_approved(&scope)));
}

#[tokio::test]
async fn receipts_follow_the_call_and_grants_follow_the_owner() {
    let service = test_service("conversation").await;
    let current = service
        .for_user("system_default_user", "conversation", "native")
        .await
        .unwrap();
    let other_backend = service
        .for_user("system_default_user", "conversation", "cli")
        .await
        .unwrap();
    let other_conversation = service
        .for_user("system_default_user", "other", "native")
        .await
        .unwrap();
    let other_user = service.for_user("another", "conversation", "native").await.unwrap();
    let scope = ApprovalScope::Category {
        category: ApprovalCategory::Read,
    };
    let request = fingerprint(&("read", "/a")).unwrap();
    let changed = fingerprint(&("read", "/b")).unwrap();
    current
        .record_decision("call", &request, true, Some(&scope))
        .await
        .unwrap();
    current
        .record_decision("call", &request, true, Some(&scope))
        .await
        .unwrap();
    let items = service.list("system_default_user").await.unwrap();
    assert_eq!(items.len(), 1);
    assert!(other_backend.is_approved(&scope));
    assert!(other_conversation.is_approved(&scope));
    assert!(!other_user.is_approved(&scope));
    assert_eq!(current.prior_decision("call", &request).await.unwrap(), Some(true));
    assert_eq!(other_backend.prior_decision("call", &request).await.unwrap(), None);
    for unowned_or_missing in [other_user, other_conversation] {
        assert!(matches!(
            unowned_or_missing.prior_decision("call", &request).await,
            Err(ApprovalError::Storage(DbError::NotFound(_)))
        ));
    }
    assert_eq!(current.prior_decision("call", &changed).await.unwrap(), None);
    assert!(matches!(
        current.record_decision("call", &request, false, None).await,
        Err(ApprovalError::Storage(DbError::Conflict(_)))
    ));
    current
        .record_decision("reused-id", &request, true, None)
        .await
        .unwrap();
    assert_eq!(current.prior_decision("reused-id", &changed).await.unwrap(), None);
    current
        .record_decision("reused-id", &changed, false, None)
        .await
        .unwrap();
    assert_eq!(
        current.prior_decision("reused-id", &changed).await.unwrap(),
        Some(false)
    );
    assert_eq!(current.prior_decision("reused-id", &request).await.unwrap(), None);

    current.record_decision("once", &request, true, None).await.unwrap();
    current.record_decision("deny", &request, false, None).await.unwrap();
    assert!(!service.revoke("another", &items[0].id).await.unwrap());
    let restarted = Arc::new(UserApprovalService::new(service.repo.clone()));
    let rebuilt = restarted
        .for_user("system_default_user", "conversation", "native")
        .await
        .unwrap();
    assert!(rebuilt.is_approved(&scope));
    assert_eq!(rebuilt.prior_decision("deny", &request).await.unwrap(), Some(false));
    assert!(service.revoke("system_default_user", &items[0].id).await.unwrap());
    assert!(!current.is_approved(&scope));
    assert_eq!(current.prior_decision("call", &request).await.unwrap(), None);
    assert_eq!(current.prior_decision("once", &request).await.unwrap(), Some(true));
    assert_eq!(current.prior_decision("deny", &request).await.unwrap(), Some(false));
}

#[tokio::test]
async fn invalid_receipts_and_unowned_conversations_cannot_publish_grants() {
    let service = test_service("conversation").await;
    let context = service
        .for_user("someone_else", "conversation", "native")
        .await
        .unwrap();
    let scope = ApprovalScope::Category {
        category: ApprovalCategory::Edit,
    };
    assert!(matches!(
        context.record_decision("call", "raw input", true, Some(&scope)).await,
        Err(ApprovalError::Invalid)
    ));
    assert!(matches!(
        context
            .record_decision("call", &fingerprint(&1).unwrap(), true, Some(&scope))
            .await,
        Err(ApprovalError::Storage(DbError::NotFound(_)))
    ));
    assert!(!context.is_approved(&scope));
    assert!(service.list("someone_else").await.unwrap().is_empty());
}
