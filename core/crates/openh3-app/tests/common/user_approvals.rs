//! Management never accepts an approval creation or a caller-supplied owner.
use super::common::{
    body_json, build_app, delete_with_token, get_request, get_with_token, json_with_token, setup_and_login,
};
use axum::{
    body::Body,
    http::{Request, StatusCode},
};
use openh3_common::approval::{ApprovalCategory, ApprovalScope};
use tower::ServiceExt;

#[tokio::test]
async fn local_helper_channel_cannot_confirm_or_manage_grants() {
    let config = openh3_app::AppConfig {
        identity_mode: openh3_app::IdentityMode::Local,
        ..Default::default()
    };
    let db = openh3_db::init_database_memory().await.unwrap();
    let services = openh3_app::AppServices::from_config(db, &config).await.unwrap();
    let app = openh3_app::create_router(&services).await.unwrap();
    for (method, path) in [
        ("DELETE", "/api/approvals"),
        ("POST", "/api/conversations/c/confirmations/call/confirm"),
    ] {
        for header in [None, Some("Bearer ignored-by-local-mode")] {
            let mut request = Request::builder()
                .method(method)
                .uri(path)
                .header(openh3_auth::LEGACY_RUNTIME_TOKEN_HEADER, "helper-only");
            if let Some(header) = header {
                request = request.header("authorization", header);
            }
            assert_eq!(
                app.clone()
                    .oneshot(request.body(Body::empty()).unwrap())
                    .await
                    .unwrap()
                    .status(),
                StatusCode::FORBIDDEN
            );
        }
    }
}

#[tokio::test]
async fn approvals_are_owner_scoped_revocable_and_csrf_protected() {
    let (mut app, services) = build_app().await;
    let (owner, csrf) = setup_and_login(&mut app, &services, "admin", "StrongP@ss1").await;
    let (other, other_csrf) = setup_and_login(&mut app, &services, "another", "StrongP@ss2").await;
    let user = services.user_repo.find_by_username("admin").await.unwrap().unwrap();
    let live = services.approvals.for_user(&user.id, "conv", "native").await.unwrap();
    let scope = ApprovalScope::Category {
        category: ApprovalCategory::Read,
    };
    let (out, mut owner_events) = tokio::sync::mpsc::channel(16);
    services
        .ws_manager
        .add_client_for_user(user.id.clone(), "owner".into(), out);
    let (out, mut other_events) = tokio::sync::mpsc::channel(16);
    services
        .ws_manager
        .add_client_for_user("another-principal".into(), "other".into(), out);
    live.remember(&scope).await.unwrap();
    let event = tokio::time::timeout(std::time::Duration::from_secs(2), owner_events.recv())
        .await
        .unwrap()
        .unwrap();
    let openh3_realtime::WsOutbound::Text(event) = event else {
        panic!("expected approval event")
    };
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&event).unwrap(),
        serde_json::json!({"name":"approval.changed","data":{"user_id":user.id}})
    );
    assert!(other_events.try_recv().is_err());
    let path = "/api/approvals";
    let response = app.clone().oneshot(get_request(path)).await.unwrap();
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    let response = app.clone().oneshot(get_with_token(path, &owner)).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let body = body_json(response).await;
    let rows = body["data"]["items"].as_array().unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(
        rows[0]["scope"],
        serde_json::json!({"kind":"category","category":"read"})
    );
    assert_eq!(rows[0]["label"], scope.label());
    assert!(rows[0].get("principal_id").is_none());
    let item_path = format!("{path}/{}", rows[0]["id"].as_str().unwrap());
    let other_list = body_json(
        app.clone()
            .oneshot(get_with_token(&format!("{path}?user_id={}", user.id), &other))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(other_list["data"]["items"], serde_json::json!([]));
    let forged = app
        .clone()
        .oneshot(json_with_token(
            "POST",
            path,
            serde_json::json!({"scope":scope}),
            &owner,
            &csrf,
        ))
        .await
        .unwrap();
    assert_eq!(forged.status(), StatusCode::METHOD_NOT_ALLOWED);
    let miss = app
        .clone()
        .oneshot(delete_with_token(&item_path, &other, &other_csrf))
        .await
        .unwrap();
    assert_eq!(miss.status(), StatusCode::NOT_FOUND);
    for uri in [path, &item_path] {
        let missing_csrf = Request::builder()
            .method("DELETE")
            .uri(uri)
            .header("authorization", format!("Bearer {owner}"))
            .body(Body::empty())
            .unwrap();
        assert_eq!(
            app.clone().oneshot(missing_csrf).await.unwrap().status(),
            StatusCode::FORBIDDEN
        );
    }
    let mixed_headers = Request::builder()
        .method("DELETE")
        .uri(path)
        .header("authorization", format!("Bearer {owner}"))
        .header(openh3_auth::RUNTIME_TOKEN_HEADER, "untrusted")
        .body(Body::empty())
        .unwrap();
    assert_eq!(
        app.clone().oneshot(mixed_headers).await.unwrap().status(),
        StatusCode::FORBIDDEN
    );
    let issue = services.runtime_token_service.issue(
        &user.id,
        "conv",
        openh3_ai_agent::TEAM_RUNTIME_TOKEN_SESSION_GENERATION,
        [openh3_ai_agent::RuntimeTokenScope::ConversationHelper],
    );
    for (method, uri, expected) in [
        ("DELETE", path, StatusCode::UNAUTHORIZED),
        (
            "POST",
            "/api/conversations/conv/confirmations/call/confirm",
            StatusCode::FORBIDDEN,
        ),
    ] {
        let helper = Request::builder()
            .method(method)
            .uri(uri)
            .header(openh3_auth::RUNTIME_TOKEN_HEADER, &issue.token)
            .header(openh3_auth::RUNTIME_USER_ID_HEADER, &user.id)
            .header(openh3_auth::RUNTIME_CONVERSATION_ID_HEADER, "conv")
            .body(Body::empty())
            .unwrap();
        assert_eq!(app.clone().oneshot(helper).await.unwrap().status(), expected);
    }
    let cleared_other = app
        .clone()
        .oneshot(delete_with_token(path, &other, &other_csrf))
        .await
        .unwrap();
    assert_eq!(cleared_other.status(), StatusCode::OK);
    assert!(live.is_approved(&scope));
    assert_eq!(
        app.clone()
            .oneshot(delete_with_token(&item_path, &owner, &csrf))
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    assert!(!live.is_approved(&scope));
    live.remember(&scope).await.unwrap();
    assert_eq!(
        app.clone()
            .oneshot(delete_with_token(path, &owner, &csrf))
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    assert!(!live.is_approved(&scope));
}
