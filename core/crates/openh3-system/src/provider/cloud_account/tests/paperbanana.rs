use super::{
    billing_tests::{catalog, connected, model},
    *,
};
use wiremock::matchers::{body_json, header};

#[tokio::test]
async fn paper_text_is_bound_single_shot_and_protocol_specific() {
    let (server, _, service, owner) = connected().await;
    Mock::given(path("/api/openh3/models"))
        .respond_with(ok(catalog(vec![
            model("chat", "ChatCompletions"),
            model("resp", "Responses"),
        ])))
        .mount(&server)
        .await;
    let models = service.models(&owner).await.unwrap().models;
    let binding = service.media_session(&owner).await.unwrap().binding;
    for (index, route, body, reply) in [
        (
            0,
            "/v1/chat/completions",
            json!({"model":"chat","stream":false,"max_completion_tokens":1024,"messages":[{"role":"system","content":"rules"},{"role":"user","content":"method"}]}),
            json!({"choices":[{"message":{"content":"plan"},"finish_reason":"stop"}]}),
        ),
        (
            1,
            "/v1/responses",
            json!({"model":"resp","stream":false,"store":false,"max_output_tokens":1024,"instructions":"rules","input":"method"}),
            json!({"status":"completed","output":[{"type":"reasoning"},{"type":"message","role":"assistant","content":[{"type":"output_text","text":"plan"}]}]}),
        ),
    ] {
        let _scope = Mock::given(method("POST"))
            .and(path(route))
            .and(header("authorization", "Bearer raw-inference-secret"))
            .and(body_json(body))
            .respond_with(ResponseTemplate::new(200).set_body_json(reply))
            .expect(1)
            .mount_as_scoped(&server)
            .await;
        assert_eq!(
            service
                .paper_text(&owner, &binding, &models[index], "rules", "method")
                .await
                .unwrap(),
            "plan"
        );
        assert_eq!(
            service
                .paper_text(&owner, "stale", &models[index], "rules", "method")
                .await,
            Err(CloudAccountError::Conflict)
        );
    }
    let mut withdrawn = models[0].clone();
    withdrawn.model_id = "not-admitted".into();
    assert_eq!(
        service
            .paper_text(&owner, &binding, &withdrawn, "rules", "method")
            .await,
        Err(CloudAccountError::Policy)
    );
    assert_eq!(
        service.paper_text(&owner, &binding, &models[0], "rules", "").await,
        Err(CloudAccountError::Input)
    );
}

#[tokio::test]
async fn paper_text_never_replays_or_exposes_bodies() {
    let (server, _, service, owner) = connected().await;
    Mock::given(path("/api/openh3/models"))
        .respond_with(ok(catalog(vec![model("chat", "ChatCompletions")])))
        .mount(&server)
        .await;
    let text = service.models(&owner).await.unwrap().models.remove(0);
    let binding = service.media_session(&owner).await.unwrap().binding;
    for (status, response, expected) in [
        (503, json!({"error":"private upstream"}), CloudAccountError::Transport),
        (
            402,
            json!({"error":{"code":"native_insufficient_balance"}}),
            CloudAccountError::MediaQuota,
        ),
        (
            200,
            json!({"choices":[{"message":{"content":"partial"},"finish_reason":"length"}]}),
            CloudAccountError::Protocol,
        ),
        (
            200,
            json!({"choices":[{"message":{"content":"raw-inference-secret"},"finish_reason":"stop"}]}),
            CloudAccountError::Protocol,
        ),
    ] {
        let _scope = Mock::given(path("/v1/chat/completions"))
            .respond_with(ResponseTemplate::new(status).set_body_json(response))
            .expect(1)
            .mount_as_scoped(&server)
            .await;
        assert_eq!(
            service.paper_text(&owner, &binding, &text, "rules", "method").await,
            Err(expected)
        );
    }
}
