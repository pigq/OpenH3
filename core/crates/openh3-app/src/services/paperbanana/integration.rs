//! Real conversation storage, account service and loopback fixture. Optional venv
//! test drives the shipped worker through the same pipes used by the native tool.
use super::*;
use openh3_api_types::CloudAccountLoginRequest;
use openh3_db::{
    SqliteCloudAccountRepository, SqliteConversationRepository, UpsertConversationAssistantSnapshotParams,
    init_database_memory,
};
use openh3_system::provider::cloud_account::CloudAccountConfig;
use wiremock::{
    Mock, MockServer, ResponseTemplate,
    matchers::{body_partial_json, method, path},
};

async fn setup(root: &Path) -> (Desktop, MockServer) {
    let server = MockServer::start().await;
    let db = init_database_memory().await.unwrap();
    let account = Arc::new(
        CloudAccountService::new(
            Arc::new(SqliteCloudAccountRepository::new(db.pool().clone())),
            [7; 32],
            CloudAccountConfig {
                enabled: true,
                endpoint: Some(server.uri()),
                allow_insecure_loopback: true,
            },
        )
        .unwrap(),
    );
    let repo = Arc::new(SqliteConversationRepository::new(db.pool().clone()));
    sqlx::query("INSERT INTO conversations (id,user_id,name,type,extra,source,created_at,updated_at) VALUES ('paper',?,'test','aionrs','{}','openh3',1,1)")
        .bind(OWNER).execute(db.pool()).await.unwrap();
    let desktop = Desktop {
        root: root.into(),
        approval: Arc::new(approval::Approval::Fixture(false)),
        account,
        conversations: repo.clone(),
        limiter: Arc::new(RateLimiter::authenticated_action()),
    };
    assert!(desktop.bind(OWNER, "paper", root).await.is_none());
    sqlx::query("INSERT INTO assistant_definitions (id, assistant_id, source, owner_type, source_ref, name, agent_id, rule_resource_type, default_model_mode, default_permission_mode, default_skills_mode, default_mcps_mode, created_at, updated_at) VALUES ('fixture','paper-figures','builtin','system','paper-figures','Paper Figures','aionrs','builtin_asset','auto','auto','fixed','auto',1,1)")
        .execute(db.pool()).await.unwrap();
    repo.upsert_assistant_snapshot(
        OWNER,
        &UpsertConversationAssistantSnapshotParams {
            conversation_id: "paper",
            assistant_definition_id: "fixture",
            assistant_id: "paper-figures",
            assistant_source: "builtin",
            agent_id: "aionrs",
            rules_content: "",
            default_model_mode: "auto",
            resolved_model_id: None,
            default_permission_mode: "auto",
            resolved_permission_value: None,
            default_thought_level_mode: "auto",
            resolved_thought_level_value: None,
            default_skills_mode: "fixed",
            resolved_skill_ids: r#"["paperbanana"]"#,
            resolved_disabled_builtin_skill_ids: "[]",
            default_mcps_mode: "auto",
            resolved_mcp_ids: "[]",
        },
    )
    .await
    .unwrap()
    .unwrap();
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs();
    for (route, data) in [
        (
            "capabilities",
            json!({"register":true,"login":true,"password_reset":true,"email_verification_required":false,"turnstile_required":false,"turnstile_supported":false,"passkey_supported":false,"mfa_methods":["totp"],"password_min_length":8,"password_max_length":128,"password_encryption_required":false,"password_encryption_key_id":"","password_encryption_public_key":"","password_encryption_formats":["v2"]}),
        ),
        (
            "login",
            json!({"state":"pending","account":{"id":"actor","username":"fixture","display_name":"Fixture","email":"fixture@example.test"},"credentials":{"access_token":"synthetic-access","refresh_token":"synthetic-refresh","access_expires_at":now+900,"session_expires_at":now+99999,"device_id":"device"}}),
        ),
        (
            "activate",
            json!({"inference_key":"synthetic-billed","device_id":"device","session_expires_at":now+99999}),
        ),
        (
            "models",
            json!({"status":"available","quote_semantics":"observed_rules_not_frozen_final_charge","models":[{"model_id":TEXT,"display_name":"Text","provider":"Loopback","purpose":"text","protocol":"ChatCompletions","input_capabilities":["text"],"supports_tools":true,"context_limit":32768,"max_output_tokens":4096,"compatibility_version":"fixture-v1","evidence":"private-evidence","quotes":[{"group":"default","kind":"request","unit":"USD_per_request","group_ratio":"1","cache_write_mode":"none","version":"v1","quota_per_usd":"500000","per_request":"0.01"}]}]}),
        ),
        (
            "media-models/v2",
            json!({"version":2,"models":[{"model_id":IMAGE,"display_name":"Image","kind":"image","modes":["text_to_image","image_edit"],"sizes":["1024x1024"],"image_input":{"max_count":4,"mime_types":["image/jpeg"],"max_bytes":4194304,"max_total_bytes":16777216,"roles":["reference"]},"price":{"unit":"image","usd":0.08}}]}),
        ),
        ("revoke", json!({"state":"revoked"})),
    ] {
        Mock::given(path(format!("/api/openh3/{route}")))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(json!({"success":true,"code":"ok","message":"ok","data":data})),
            )
            .mount(&server)
            .await;
    }
    (desktop, server)
}

async fn login(desktop: &Desktop) {
    desktop
        .account
        .login(
            OWNER,
            CloudAccountLoginRequest {
                username: "fixture".into(),
                password: "synthetic-password".into(),
            },
        )
        .await
        .unwrap();
}

#[tokio::test]
async fn assistant_scope_login_account_replacement_and_one_shot_quotes() {
    let temp = tempfile::tempdir().unwrap();
    let (desktop, server) = setup(temp.path()).await;
    assert!(desktop.bind("another-user", "paper", temp.path()).await.is_none());
    let session = desktop.bind(OWNER, "paper", temp.path()).await.unwrap();
    let quote = json!({"action":"quote"});
    assert_eq!(session.invoke(quote.clone()).await, Err(LOGIN));
    login(&desktop).await;
    let missing = session
        .invoke(json!({"action":"quote","image_model":"nano-banana-3"}))
        .await
        .unwrap();
    assert!(missing.get("quote_id").is_none());
    assert_eq!(missing["error"], "PAPERBANANA_MODEL_UNAVAILABLE");
    let plot = session.invoke(json!({"action":"quote","task":"plot"})).await.unwrap();
    assert!(plot["image"].is_null());
    assert_eq!(plot["max_image_calls"], 0);
    let view = session.invoke(quote).await.unwrap();
    assert_eq!(view["text"]["id"], TEXT);
    assert_eq!(view["image"]["price"]["usd"], 0.08);
    assert_eq!(view["max_style_references"], 4);
    for field in ["synthetic-", "private-evidence", "binding", "account_id", "device_id"] {
        assert!(!view.to_string().contains(field));
    }
    let run = json!({"action":"run","quote_id":view["quote_id"],"content_file":"c","caption_file":"t"});
    desktop.account.logout(OWNER).await.unwrap();
    login(&desktop).await;
    assert_eq!(session.invoke(run.clone()).await, Err("CLOUD_MEDIA_ACCOUNT_CHANGED"));
    assert_eq!(session.invoke(run).await, Err(REQUOTE));
    assert!(
        server
            .received_requests()
            .await
            .unwrap()
            .iter()
            .all(|r| !r.url.path().starts_with("/v1/"))
    );
    desktop.conversations.delete(OWNER, "paper").await.unwrap();
    assert_eq!(session.invoke(json!({"action":"quote"})).await, Err(SCOPE));
}

#[tokio::test]
async fn model_arguments_cannot_approve_billing_or_local_code() {
    let temp = tempfile::tempdir().unwrap();
    let (desktop, server) = setup(temp.path()).await;
    login(&desktop).await;
    let session = desktop.bind(OWNER, "paper", temp.path()).await.unwrap();
    std::fs::write(temp.path().join("input"), "sample").unwrap();
    for task in ["plot", "diagram"] {
        let view = session.invoke(json!({"action":"quote","task":task})).await.unwrap();
        let run = json!({"action":"run","quote_id":view["quote_id"],"allow_plot_code":true,
            "content_file":"input","caption_file":"input"});
        assert_eq!(session.invoke(run.clone()).await, Err("PAPERBANANA_NOT_APPROVED"));
        assert_eq!(session.invoke(run).await, Err(REQUOTE));
    }
    assert!(
        server
            .received_requests()
            .await
            .unwrap()
            .iter()
            .all(|r| !r.url.path().starts_with("/v1/"))
    );
}

#[tokio::test]
#[ignore = "set PAPERBANANA_TEST_ROOT to a disposable prepared engine + venv"]
async fn run_real_worker_against_synthetic_account() {
    let root = PathBuf::from(std::env::var_os("PAPERBANANA_TEST_ROOT").unwrap());
    let workspace = tempfile::tempdir().unwrap();
    let (mut desktop, server) = setup(&root).await;
    desktop.approval = Arc::new(approval::Approval::Fixture(true));
    login(&desktop).await;
    let session = desktop.bind(OWNER, "paper", workspace.path()).await.unwrap();
    let view = session.invoke(json!({"action":"quote"})).await.unwrap();
    let replies = [
        r#"{"top10_diagrams":["ref_1"]}"#,
        "plan",
        "style",
        r#"{"critic_suggestions":"No changes needed."}"#,
    ];
    for content in replies {
        Mock::given(method("POST"))
            .and(path("/v1/chat/completions"))
            .and(body_partial_json(json!({"model":TEXT,"stream":false})))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(json!({"choices":[{"finish_reason":"stop","message":{"content":content}}]})),
            )
            .up_to_n_times(1)
            .expect(1)
            .mount(&server)
            .await;
    }
    let png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
    Mock::given(method("POST"))
        .and(path("/v1/images/edits"))
        .and(body_partial_json(
            json!({"model":IMAGE,"mode":"image_edit","n":1,"size":"1024x1024"}),
        ))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"data":[{"b64_json":png}]})))
        .expect(1)
        .mount(&server)
        .await;
    std::fs::write(workspace.path().join("c.txt"), "方法 ABC").unwrap();
    std::fs::write(workspace.path().join("t.txt"), "数据通路").unwrap();
    let run = json!({"action":"run","quote_id":view["quote_id"],"content_file":"c.txt","caption_file":"t.txt"});
    let result = session.invoke(run.clone()).await.unwrap();
    assert_eq!(result["image_calls"], 1);
    assert_eq!(result["text_calls"], 4);
    assert_eq!(result["paths"].as_array().unwrap().len(), 1);
    assert_eq!(session.invoke(run).await, Err(REQUOTE));
    for request in server
        .received_requests()
        .await
        .unwrap()
        .iter()
        .filter(|r| r.url.path().starts_with("/v1/"))
    {
        assert!(!String::from_utf8_lossy(&request.body).contains("synthetic-"));
    }
}
