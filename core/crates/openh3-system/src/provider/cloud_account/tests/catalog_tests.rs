use super::{
    billing_tests::{catalog, connected, model},
    *,
};
use std::time::Duration;

async fn serve_catalog(server: &MockServer, response: ResponseTemplate) {
    Mock::given(method("GET"))
        .and(path("/api/openh3/models"))
        .respond_with(response)
        .up_to_n_times(1)
        .expect(1)
        .mount(server)
        .await;
}

#[tokio::test]
async fn catalog_negotiation_is_limited_to_the_account_model_list() {
    let (server, _, svc, owner) = connected().await;
    let mut entry = model("opaque-vision", "Responses");
    entry["input_capabilities"] = json!(["text", "image"]);
    serve_catalog(&server, ok(catalog(vec![entry]))).await;
    svc.models(&owner).await.unwrap();
    let requests = server.received_requests().await.unwrap();
    let catalogs = requests
        .iter()
        .filter(|r| r.method == "GET" && r.url.path() == "/api/openh3/models")
        .count();
    assert_eq!(catalogs, 1);
    for request in requests {
        let expected =
            (request.method == "GET" && request.url.path() == "/api/openh3/models").then_some(b"1".as_slice());
        for header in ["x-openh3-image-input", "x-openh3-media-input", "x-openh3-client-limits"] {
            assert_eq!(request.headers.get(header).map(|v| v.as_bytes()), expected);
        }
    }
}

#[tokio::test]
async fn catalog_limits_follow_the_verified_snapshot_and_recover_a_stripped_echo_once() {
    let (server, _, svc, owner) = connected().await;
    let provider = svc.read(&owner).await.unwrap().unwrap().provider_id;
    let mut legacy = model("new-model", "Responses");
    legacy["input_capabilities"] = json!(["text", "image", "audio", "video", "file"]);
    let mut managed = legacy.clone();
    managed.as_object_mut().unwrap().remove("context_limit");
    managed.as_object_mut().unwrap().remove("max_output_tokens");

    serve_catalog(&server, ok(catalog(vec![legacy.clone()]))).await;
    let old = svc.models(&owner).await.unwrap();
    serve_catalog(
        &server,
        ok(catalog(vec![managed.clone()])).insert_header("X-OpenH3-Client-Limits", "1"),
    )
    .await;
    let current = svc.models(&owner).await.unwrap();
    assert_eq!(serde_json::to_value(&current.models[0]).unwrap(), managed);
    assert_eq!(
        svc.current_model(&owner, &provider, "new-model").await.unwrap(),
        current.models[0]
    );
    let (pinned, permit) = svc
        .reserve_pinned_model(&owner, &provider, "new-model", "Responses")
        .await
        .unwrap();
    assert_eq!((pinned.context_limit, pinned.max_output_tokens), (None, None));
    drop(permit);

    serve_catalog(&server, ok(catalog(vec![managed]))).await;
    serve_catalog(&server, ok(catalog(vec![legacy]))).await;
    assert_eq!(svc.models(&owner).await.unwrap(), old);
    let requests = server.received_requests().await.unwrap();
    let limits: Vec<_> = requests
        .iter()
        .filter(|r| r.url.path() == "/api/openh3/models")
        .map(|r| {
            assert_eq!(r.headers["x-openh3-media-input"], "1");
            assert_eq!(r.headers["x-openh3-image-input"], "1");
            r.headers.contains_key("x-openh3-client-limits")
        })
        .collect();
    assert_eq!(limits, [true, true, true, false]);
}

#[tokio::test]
async fn catalog_rejects_invalid_or_conflicting_limits_without_using_stale_values() {
    let (server, _, svc, owner) = connected().await;
    let provider = svc.read(&owner).await.unwrap().unwrap().provider_id;
    let legacy = model("opaque", "ChatCompletions");
    serve_catalog(&server, ok(catalog(vec![legacy.clone()]))).await;
    svc.models(&owner).await.unwrap();
    let mut partial = legacy.clone();
    partial.as_object_mut().unwrap().remove("context_limit");
    let mut absent = partial.clone();
    absent.as_object_mut().unwrap().remove("max_output_tokens");
    let mut nulls = legacy.clone();
    nulls["context_limit"] = Value::Null;
    nulls["max_output_tokens"] = Value::Null;
    let mut invalid = legacy.clone();
    invalid["max_output_tokens"] = json!(9000);
    let mut negative = legacy.clone();
    negative["context_limit"] = json!(-1);
    for bad in [
        ok(catalog(vec![partial])),
        ok(catalog(vec![negative])),
        ok(catalog(vec![invalid])),
        ok(catalog(vec![absent.clone(), model("other", "Responses")])),
        ok(catalog(vec![legacy])).insert_header("X-OpenH3-Client-Limits", "1"),
        ok(catalog(vec![nulls])).insert_header("X-OpenH3-Client-Limits", "1"),
    ] {
        serve_catalog(&server, bad).await;
        assert_eq!(svc.models(&owner).await, Err(CloudAccountError::Protocol));
        assert_eq!(
            svc.current_model(&owner, &provider, "opaque").await,
            Err(CloudAccountError::Protocol)
        );
    }
    // The compatibility response must include the legacy limits; never retry it.
    for _ in 0..2 {
        serve_catalog(&server, ok(catalog(vec![absent.clone()]))).await;
    }
    assert_eq!(svc.models(&owner).await, Err(CloudAccountError::Protocol));
}

#[tokio::test]
async fn image_admission_follows_verified_grant_without_transport_or_model_name_inference() {
    let (server, db, svc, owner) = connected().await;
    let provider = svc.read(&owner).await.unwrap().unwrap().provider_id;
    let id = "vision-by-name-only";
    serve_catalog(&server, ok(catalog(vec![model(id, "ChatCompletions")]))).await;
    svc.models(&owner).await.unwrap();
    assert_eq!(svc.authorize_image_input(&owner, &provider, id, None).await, Ok(false));
    let mut multimodal = model(id, "Responses");
    multimodal["input_capabilities"] = json!(["image", "text"]);
    multimodal["supports_tools"] = json!(false);
    serve_catalog(&server, ok(catalog(vec![multimodal.clone()]))).await;
    svc.models(&owner).await.unwrap();
    let granted = svc
        .authorize_model_capabilities(&owner, &provider, id, Some("Responses"))
        .await
        .unwrap();
    assert!(granted.image_input);
    assert!(!granted.supports_tools);
    assert_eq!(
        svc.authorize_image_input(&owner, &provider, id, Some("ChatCompletions"))
            .await,
        Err(CloudAccountError::ModelUnsupported)
    );
    assert_eq!(svc.authorize_image_input(&owner, &provider, id, None).await, Ok(true));
    let cold = service_for(&db, &server);
    assert_eq!(
        cold.authorize_image_input(&owner, &provider, id, None).await,
        Err(CloudAccountError::CatalogUnavailable)
    );
    let mut old = model(id, "Responses");
    old["supports_tools"] = json!(false);
    serve_catalog(&server, ok(catalog(vec![old]))).await;
    svc.models(&owner).await.unwrap();
    assert_eq!(
        svc.authorize_image_input(&owner, &provider, id, Some("Responses"))
            .await,
        Ok(false)
    );
    let settings: String = sqlx::query_scalar("SELECT model_settings FROM providers WHERE id=?")
        .bind(&provider)
        .fetch_one(db.pool())
        .await
        .unwrap();
    let settings: Value = serde_json::from_str(&settings).unwrap();
    assert_eq!(settings[id]["image_input"], "unsupported");
    serve_catalog(&server, ok(catalog(vec![multimodal]))).await;
    svc.models(&owner).await.unwrap();
    sqlx::query("UPDATE providers SET model_settings=? WHERE id=?")
        .bind(settings.to_string())
        .bind(&provider)
        .execute(db.pool())
        .await
        .unwrap();
    assert_eq!(
        svc.authorize_image_input(&owner, &provider, id, None).await,
        Err(CloudAccountError::Policy)
    );
    serve_catalog(&server, ok(catalog(vec![]))).await;
    svc.models(&owner).await.unwrap();
    assert_eq!(
        svc.authorize_image_input(&owner, &provider, id, None).await,
        Err(CloudAccountError::ModelUnavailable)
    );
    assert_eq!(
        server
            .received_requests()
            .await
            .unwrap()
            .iter()
            .filter(|r| r.url.path().ends_with("/models"))
            .count(),
        5
    );
}

#[tokio::test]
async fn verified_image_text_catalog_requires_exact_input_capabilities_and_persists_settings() {
    let (server, db, svc, owner) = connected().await;
    let provider = svc.read(&owner).await.unwrap().unwrap().provider_id;
    let mut entries = vec![model("vision-by-name-only", "Responses")];
    for (id, protocol, capabilities) in [
        ("opaque-a", "Responses", json!(["text", "image"])),
        ("opaque-b", "ChatCompletions", json!(["image", "text"])),
        ("no-text", "Responses", json!(["image"])),
        ("duplicate-image", "Responses", json!(["text", "image", "image"])),
        ("duplicate-text", "Responses", json!(["text", "text"])),
        ("duplicate-audio", "Responses", json!(["text", "audio", "audio"])),
        ("duplicate-video", "ChatCompletions", json!(["video", "text", "video"])),
        ("duplicate-file", "Responses", json!(["file", "text", "file"])),
        ("unknown", "Responses", json!(["image", "text", "future-input"])),
        ("case", "Responses", json!(["text", "Image"])),
        ("empty", "Responses", json!([])),
        ("future", "Unverified", json!(["text", "image"])),
    ] {
        let mut entry = model(id, protocol);
        entry["input_capabilities"] = capabilities;
        entries.push(entry);
    }
    let mut non_text = model("wrong-purpose", "Responses");
    non_text["purpose"] = json!("image");
    non_text["input_capabilities"] = json!(["image", "text"]);
    entries.push(non_text);
    serve_catalog(&server, ok(catalog(entries))).await;
    let snapshot = svc.models(&owner).await.unwrap();
    let selectable = snapshot
        .models
        .iter()
        .filter(|m| m.selection_unavailable_reason.is_none())
        .map(|m| m.model_id.as_str())
        .collect::<Vec<_>>();
    assert_eq!(selectable, ["vision-by-name-only", "opaque-a", "opaque-b"]);
    let settings: String = sqlx::query_scalar("SELECT model_settings FROM providers WHERE id=?")
        .bind(&provider)
        .fetch_one(db.pool())
        .await
        .unwrap();
    let settings: Value = serde_json::from_str(&settings).unwrap();
    assert_eq!(settings.as_object().unwrap().len(), 3);
    assert_eq!(settings["opaque-a"]["image_input"], "supported");
    assert_eq!(settings["opaque-a"]["openai_api_mode"], "responses");
    assert_eq!(settings["opaque-b"]["image_input"], "supported");
    assert_eq!(settings["opaque-b"]["openai_api_mode"], "chat_completions");
    assert_eq!(settings["vision-by-name-only"]["image_input"], "unsupported");
    for entry in &snapshot.models[3..] {
        assert_eq!(
            entry.selection_unavailable_reason.as_deref(),
            Some("unsupported_verification")
        );
        let error = if entry.model_id == "future" {
            CloudAccountError::ModelUnsupported
        } else {
            CloudAccountError::ModelCapabilityUnsupported
        };
        assert_eq!(
            svc.authorize_image_input(&owner, &provider, &entry.model_id, None)
                .await,
            Err(error)
        );
    }
}

#[tokio::test]
async fn media_admission_reloads_then_follows_protocol_changes_and_revocation() {
    let (server, db, svc, owner) = connected().await;
    let provider = svc.read(&owner).await.unwrap().unwrap().provider_id;
    let id = "opaque";
    let mut entry = model(id, "Responses");
    entry["input_capabilities"] = json!(["file", "image", "audio", "video", "text"]);
    serve_catalog(&server, ok(catalog(vec![entry.clone()]))).await;
    svc.models(&owner).await.unwrap();

    let restarted = service_for(&db, &server);
    assert_eq!(
        restarted
            .authorize_model_capabilities(&owner, &provider, id, None)
            .await,
        Err(CloudAccountError::CatalogUnavailable)
    );
    serve_catalog(&server, ok(catalog(vec![entry.clone()]))).await;
    restarted.current_model(&owner, &provider, id).await.unwrap();
    let (pinned, permit) = restarted
        .reserve_pinned_model(&owner, &provider, id, "Responses")
        .await
        .unwrap();
    let caps = pinned.capabilities;
    assert!(caps.image_input && caps.audio_input && caps.file_input && caps.video_input && caps.supports_tools);
    drop(permit);

    entry["protocol"] = json!("ChatCompletions");
    serve_catalog(&server, ok(catalog(vec![entry]))).await;
    restarted.models(&owner).await.unwrap();
    assert!(matches!(
        restarted.reserve_pinned_model(&owner, &provider, id, "Responses").await,
        Err(CloudAccountError::ModelUnsupported)
    ));
    let chat = restarted
        .authorize_model_capabilities(&owner, &provider, id, Some("ChatCompletions"))
        .await
        .unwrap();
    assert!(chat.audio_input && chat.image_input && chat.file_input && !chat.video_input);

    serve_catalog(&server, ok(catalog(vec![model(id, "ChatCompletions")]))).await;
    restarted.models(&owner).await.unwrap();
    let text = restarted
        .authorize_model_capabilities(&owner, &provider, id, None)
        .await
        .unwrap();
    assert!(!text.image_input && !text.audio_input && !text.file_input && !text.video_input);
    sqlx::query("UPDATE providers SET model_settings = json_set(model_settings, '$.opaque.audio_input', 'supported') WHERE id = ?")
        .bind(&provider)
        .execute(db.pool())
        .await
        .unwrap();
    assert!(matches!(
        restarted
            .reserve_pinned_model(&owner, &provider, id, "ChatCompletions")
            .await,
        Err(CloudAccountError::Policy)
    ));
}

#[tokio::test]
async fn pinned_retry_holds_only_local_admission_and_releases_on_error_or_drop() {
    let (server, db, svc, owner) = connected().await;
    let provider = svc.read(&owner).await.unwrap().unwrap().provider_id;
    let mut entry = model("opaque", "Responses");
    entry["input_capabilities"] = json!(["text", "image"]);
    entry["supports_tools"] = json!(false);
    serve_catalog(&server, ok(catalog(vec![entry]))).await;
    svc.models(&owner).await.unwrap();
    let requests = server.received_requests().await.unwrap().len();
    control_expire_access(&svc, &db, &owner).await;
    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(31)).await;
    tokio::time::resume();
    let flight = svc.catalog_flights.lock().await.get(&owner).unwrap().clone();
    let (pinned, permit) = svc
        .reserve_pinned_model(&owner, &provider, "opaque", "Responses")
        .await
        .unwrap();
    let caps = pinned.capabilities;
    assert_eq!(
        (pinned.context_limit, pinned.max_output_tokens),
        (Some(8192), Some(1024))
    );
    assert!(caps.image_input && !caps.supports_tools);
    assert!(flight.try_lock().is_err(), "retry must hold the local admission");
    drop(permit);
    assert!(flight.try_lock().is_ok());
    assert!(matches!(
        svc.reserve_pinned_model(&owner, &provider, "opaque", "ChatCompletions")
            .await,
        Err(CloudAccountError::ModelUnsupported)
    ));
    assert!(flight.try_lock().is_ok(), "rejected retry must release the slot");
    assert_eq!(server.received_requests().await.unwrap().len(), requests);
}

#[tokio::test]
async fn reservation_excludes_refresh_until_dispatch_then_coalesces_pending_reads() {
    let (server, _, svc, owner) = connected().await;
    let provider = svc.read(&owner).await.unwrap().unwrap().provider_id;
    serve_catalog(&server, ok(catalog(vec![model("opaque", "ChatCompletions")]))).await;
    let (selected, reservation) = svc.reserve_model(&owner, &provider, "opaque").await.unwrap();
    assert_eq!(selected.protocol, "ChatCompletions");
    serve_catalog(&server, ok(catalog(vec![model("opaque", "Responses")]))).await;
    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(31)).await;
    tokio::time::resume();
    let flight = svc.catalog_flights.lock().await.get(&owner).unwrap().clone();
    assert!(flight.try_lock().is_err(), "dispatch must hold the catalog admission");
    let manual = tokio::spawn({
        let owner = owner.clone();
        let svc = svc.clone();
        async move { svc.models(&owner).await }
    });
    let automatic = tokio::spawn({
        let owner = owner.clone();
        let svc = svc.clone();
        async move { svc.fresh_models(&owner).await }
    });
    tokio::time::timeout(Duration::from_secs(5), async {
        // Map + test + reservation + two queued readers.
        while Arc::strong_count(&flight) < 5 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    assert!(!manual.is_finished() && !automatic.is_finished());
    assert_eq!(
        server
            .received_requests()
            .await
            .unwrap()
            .iter()
            .filter(|r| r.url.path().ends_with("/models"))
            .count(),
        1
    );
    drop(reservation);
    let (manual, automatic) = tokio::time::timeout(Duration::from_secs(5), async { tokio::join!(manual, automatic) })
        .await
        .unwrap();
    let updated = manual.unwrap().unwrap();
    assert_eq!(updated, automatic.unwrap().unwrap());
    assert_eq!(updated.models[0].protocol, "Responses");
    let current = svc.current_model(&owner, &provider, "opaque").await.unwrap();
    assert_eq!(current, updated.models[0]);
    assert!(
        flight.try_lock().is_ok(),
        "non-reserving callers must release admission"
    );
}

#[tokio::test]
async fn reserved_catalog_never_blocks_logout_or_a_replacement_grant() {
    let (server, _, svc, owner) = connected().await;
    let provider = svc.read(&owner).await.unwrap().unwrap().provider_id;
    let lifetime = svc.inference_lifetime(&owner, &provider).await.unwrap();
    serve_catalog(&server, ok(catalog(vec![model("opaque", "ChatCompletions")]))).await;
    let (_, reservation) = svc.reserve_model(&owner, &provider, "opaque").await.unwrap();
    Mock::given(path("/api/openh3/revoke"))
        .respond_with(ok(json!({"state":"revoked"})))
        .mount(&server)
        .await;
    tokio::time::timeout(Duration::from_secs(5), svc.logout(&owner))
        .await
        .unwrap()
        .unwrap();
    assert!(*lifetime.borrow());
    mount_login(&server).await;
    svc.login(&owner, login()).await.unwrap();
    let replacement = svc.read(&owner).await.unwrap().unwrap().provider_id;
    serve_catalog(&server, ok(catalog(vec![model("opaque", "Responses")]))).await;
    let current = tokio::time::timeout(
        Duration::from_secs(5),
        svc.current_model(&owner, &replacement, "opaque"),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(current.protocol, "Responses");
    drop(reservation);
    assert_eq!(
        svc.current_model(&owner, &provider, "opaque").await,
        Err(CloudAccountError::Conflict)
    );
}

#[tokio::test]
async fn rate_limited_token_preparation_is_coalesced_and_denies_stale_tool_access() {
    let (server, db, svc, owner) = connected().await;
    let grant = svc.read(&owner).await.unwrap().unwrap();
    let provider = grant.provider_id.as_str();
    serve_catalog(&server, ok(catalog(vec![model("opaque", "ChatCompletions")]))).await;
    svc.models(&owner).await.unwrap();
    control_expire_access(&svc, &db, &owner).await;
    Mock::given(path("/api/openh3/token"))
        .respond_with(ResponseTemplate::new(429).insert_header("Retry-After", "120"))
        .expect(1)
        .mount(&server)
        .await;
    let (manual, automatic) = tokio::join!(svc.models(&owner), svc.fresh_models(&owner));
    for result in [manual, automatic] {
        assert!(matches!(
            result,
            Err(CloudAccountError::RateLimited {
                retry_after: Some(119..=120)
            })
        ));
    }
    assert!(matches!(
        svc.authorize_current_tools(&owner, provider, "opaque").await,
        Err(CloudAccountError::RateLimited { .. })
    ));
    assert!(matches!(
        svc.current_model(&owner, provider, "opaque").await,
        Err(CloudAccountError::RateLimited { .. })
    ));
}

#[tokio::test]
async fn post_approval_tool_check_is_local_and_follows_revocation_across_protocol_changes() {
    let (server, db, svc, owner) = connected().await;
    let grant = svc.read(&owner).await.unwrap().unwrap();
    let provider = grant.provider_id.as_str();
    serve_catalog(&server, ok(catalog(vec![model("opaque", "ChatCompletions")]))).await;
    svc.models(&owner).await.unwrap();
    assert_eq!(svc.authorize_current_tools(&owner, provider, "opaque").await, Ok(true));
    assert_eq!(
        svc.authorize_pinned_model(&owner, provider, "opaque", "ChatCompletions")
            .await,
        Ok(true)
    );
    serve_catalog(&server, ok(catalog(vec![model("opaque", "Responses")]))).await;
    svc.models(&owner).await.unwrap();
    assert_eq!(svc.authorize_current_tools(&owner, provider, "opaque").await, Ok(true));
    assert_eq!(
        svc.authorize_pinned_model(&owner, provider, "opaque", "ChatCompletions")
            .await,
        Err(CloudAccountError::ModelUnsupported)
    );
    let mut restricted = model("opaque", "Responses");
    restricted["supports_tools"] = json!(false);
    serve_catalog(&server, ok(catalog(vec![restricted]))).await;
    svc.models(&owner).await.unwrap();
    assert_eq!(svc.authorize_current_tools(&owner, provider, "opaque").await, Ok(false));
    serve_catalog(&server, ok(catalog(vec![]))).await;
    svc.models(&owner).await.unwrap();
    assert_eq!(
        svc.authorize_current_tools(&owner, provider, "opaque").await,
        Err(CloudAccountError::ModelUnavailable)
    );
    assert_eq!(
        svc.authorize_pinned_model(&owner, provider, "opaque", "Responses")
            .await,
        Err(CloudAccountError::ModelUnavailable)
    );
    serve_catalog(&server, ok(catalog(vec![model("opaque", "Responses")]))).await;
    svc.models(&owner).await.unwrap();
    control_expire_access(&svc, &db, &owner).await;
    assert_eq!(svc.authorize_current_tools(&owner, provider, "opaque").await, Ok(true));
    assert!(
        !server
            .received_requests()
            .await
            .unwrap()
            .iter()
            .any(|r| r.url.path().ends_with("/token"))
    );
    Mock::given(path("/api/openh3/revoke"))
        .respond_with(ok(json!({"state":"revoked"})))
        .mount(&server)
        .await;
    svc.logout(&owner).await.unwrap();
    assert!(!svc.catalog_flights.lock().await.contains_key(&owner));
    assert_eq!(
        svc.authorize_current_tools(&owner, provider, "opaque").await,
        Err(CloudAccountError::Authentication)
    );
}

#[tokio::test]
async fn stale_preflight_shares_one_refresh_with_ui_and_returns_verified_limits() {
    let (server, _, svc, owner) = connected().await;
    let grant = svc.read(&owner).await.unwrap().unwrap();
    let provider = grant.provider_id.as_str();
    serve_catalog(&server, ok(catalog(vec![model("opaque", "ChatCompletions")]))).await;
    svc.fresh_models(&owner).await.unwrap();
    let chat = svc.current_model(&owner, provider, "opaque").await.unwrap();
    assert_eq!(chat.protocol, "ChatCompletions");
    assert!(chat.supports_tools);

    let mut next = model("opaque", "Responses");
    next["context_limit"] = json!(64000);
    next["max_output_tokens"] = json!(4000);
    next["supports_tools"] = json!(false);
    serve_catalog(&server, ok(catalog(vec![next, model("new-name", "Responses")]))).await;
    // Advance the monotonic clock only between requests. Keep SQLite's
    // independent worker and real loopback HTTP on an unpaused runtime.
    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(31)).await;
    tokio::time::resume();
    assert_eq!(
        svc.authorize_model(&owner, provider, "opaque", "ChatCompletions").await,
        Ok(true)
    );
    let (one, two, ui) = tokio::join!(
        svc.current_model(&owner, provider, "opaque"),
        svc.current_model(&owner, provider, "opaque"),
        svc.fresh_models(&owner),
    );
    let selected = one.unwrap();
    assert_eq!(selected, two.unwrap());
    assert_eq!(selected, ui.unwrap().models[0]);
    assert_eq!(selected.protocol, "Responses");
    assert!(!selected.supports_tools);
    assert_eq!(
        (selected.context_limit, selected.max_output_tokens),
        (Some(64000), Some(4000))
    );
    assert_eq!(
        svc.current_model(&owner, provider, "new-name").await.unwrap().protocol,
        "Responses"
    );
    assert_eq!(
        svc.authorize_model(&owner, provider, "opaque", "Responses").await,
        Ok(false)
    );
    assert_eq!(
        svc.authorize_model(&owner, provider, "opaque", "ChatCompletions").await,
        Err(CloudAccountError::Policy)
    );

    serve_catalog(&server, ok(catalog(vec![model("opaque", "ChatCompletions")]))).await;
    svc.models(&owner).await.unwrap();
    assert_eq!(svc.current_model(&owner, provider, "opaque").await.unwrap(), chat);
}

#[tokio::test]
async fn cold_start_and_relogin_never_inherit_previous_admission_or_rate_limit() {
    let (server, db, first, owner) = connected().await;
    let old = first.read(&owner).await.unwrap().unwrap();
    serve_catalog(&server, ok(catalog(vec![model("same", "ChatCompletions")]))).await;
    first.models(&owner).await.unwrap();
    let restarted = service_for(&db, &server);
    serve_catalog(&server, ok(catalog(vec![model("same", "Responses")]))).await;
    assert_eq!(
        restarted
            .current_model(&owner, &old.provider_id, "same")
            .await
            .unwrap()
            .protocol,
        "Responses"
    );
    serve_catalog(&server, ResponseTemplate::new(429).insert_header("Retry-After", "120")).await;
    assert!(matches!(
        restarted.models(&owner).await,
        Err(CloudAccountError::RateLimited { .. })
    ));
    assert!(matches!(
        restarted.current_model(&owner, &old.provider_id, "same").await,
        Err(CloudAccountError::RateLimited {
            retry_after: Some(119..=120)
        })
    ));
    assert_eq!(
        restarted
            .authorize_model(&owner, &old.provider_id, "same", "Responses")
            .await,
        Err(CloudAccountError::Policy)
    );
    Mock::given(path("/api/openh3/revoke"))
        .respond_with(ok(json!({"state":"revoked"})))
        .mount(&server)
        .await;
    restarted.logout(&owner).await.unwrap();
    mount_login(&server).await;
    restarted.login(&owner, login()).await.unwrap();
    let new = restarted.read(&owner).await.unwrap().unwrap();
    assert_ne!(old.generation, new.generation);
    assert_ne!(old.provider_id, new.provider_id);
    assert_eq!(
        restarted.current_model(&owner, &old.provider_id, "same").await,
        Err(CloudAccountError::Conflict)
    );
    serve_catalog(&server, ok(catalog(vec![model("same", "ChatCompletions")]))).await;
    assert_eq!(
        restarted
            .current_model(&owner, &new.provider_id, "same")
            .await
            .unwrap()
            .protocol,
        "ChatCompletions"
    );
}

#[tokio::test]
async fn current_model_classifies_denials_without_falling_back_to_another_id() {
    use CloudAccountError::*;
    let (server, _, svc, owner) = connected().await;
    let grant = svc.read(&owner).await.unwrap().unwrap();
    let provider = grant.provider_id.as_str();
    let mut unsupported = model("no-text", "ChatCompletions");
    unsupported["input_capabilities"] = json!(["image"]);
    serve_catalog(
        &server,
        ok(catalog(vec![
            model("other", "Responses"),
            model("duplicate", "ChatCompletions"),
            model("duplicate", "Responses"),
            model("future", "UnknownMode"),
            unsupported,
        ])),
    )
    .await;
    for (id, error) in [
        ("missing", ModelUnavailable),
        ("duplicate", ModelAmbiguous),
        ("future", ModelUnsupported),
        ("no-text", ModelCapabilityUnsupported),
        (" other ", Input),
    ] {
        assert_eq!(svc.current_model(&owner, provider, id).await, Err(error));
    }
    serve_catalog(
        &server,
        ok(json!({
            "status":"unavailable","reason":"native_inference_unavailable",
            "quote_semantics":"observed_rules_not_frozen_final_charge","models":[]
        })),
    )
    .await;
    svc.models(&owner).await.unwrap();
    assert_eq!(
        svc.current_model(&owner, provider, "other").await,
        Err(CatalogUnavailable)
    );
    for (status, code, error) in [
        (403, "disabled", Policy),
        (401, "authentication_failed", Authentication),
    ] {
        serve_catalog(
            &server,
            ResponseTemplate::new(status).set_body_json(json!({
                "success":false,"code":code,"message":"do not expose"
            })),
        )
        .await;
        assert_eq!(svc.models(&owner).await, Err(error.clone()));
        assert_eq!(svc.current_model(&owner, provider, "other").await, Err(error));
    }
    assert!(svc.read(&owner).await.unwrap().is_none());
}

#[tokio::test]
async fn a_local_protocol_mismatch_triggers_one_refresh_before_admission() {
    let (server, db, svc, owner) = connected().await;
    let grant = svc.read(&owner).await.unwrap().unwrap();
    serve_catalog(&server, ok(catalog(vec![model("opaque", "ChatCompletions")]))).await;
    svc.models(&owner).await.unwrap();
    sqlx::query("UPDATE providers SET model_settings = '{}' WHERE id = ?")
        .bind(&grant.provider_id)
        .execute(db.pool())
        .await
        .unwrap();
    serve_catalog(&server, ok(catalog(vec![model("opaque", "Responses")]))).await;
    let (a, b) = tokio::join!(
        svc.current_model(&owner, &grant.provider_id, "opaque"),
        svc.current_model(&owner, &grant.provider_id, "opaque")
    );
    assert_eq!(a, b);
    assert_eq!(a.unwrap().protocol, "Responses");
}
