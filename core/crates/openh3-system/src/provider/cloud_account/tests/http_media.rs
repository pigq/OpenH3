use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use wiremock::matchers::{body_json, header};

// Computed with Node's createHash against the desktop/service handoff contract.
const MEDIA: (&str, &str) = (
    CAP.0,
    "5d895b1e4f8dbc94207296ca92dad91cebffa4e1b3bf6b2f7e3cf15ff0d3e81f",
);
const POST_HEADERS: [(&str, &str); 4] = [MEDIA, CSRF[0], CSRF[1], CSRF[2]];

#[tokio::test]
async fn desktop_core_challenge_proves_only_its_loopback_connection() {
    use crate::provider::cloud_account::routes::CoreMediaSocket;
    use axum::extract::ConnectInfo;
    let route = format!("/media/challenge?nonce={}", "a".repeat(64));
    let probe = |headers: &[(&str, &str)], port| {
        let mut req = request("GET", &route, "", headers);
        req.extensions_mut().insert(ConnectInfo(CoreMediaSocket {
            local: Some(([127, 0, 0, 1], 31000).into()),
            peer: ([127, 0, 0, 1], port).into(),
        }));
        req
    };
    let (app, _, _, _) = router(true).await;
    let first = response(&app, probe(&[], 51000), StatusCode::OK).await;
    // Produced independently by Node's HMAC using the service's derived key.
    assert_eq!(
        first,
        json!({"signature":"fbluD/RTHw9bgWlb7QOZKLO+4n5BziPWU4X3vpIv1uY="})
    );
    assert_ne!(first, response(&app, probe(&[], 51001), StatusCode::OK).await);
    response(
        &app,
        probe(&[("origin", "https://web.example")], 51000),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    response(&app, probe(&[CAP], 51000), StatusCode::UNAUTHORIZED).await;
    response(&app, request("GET", &route, "", &[]), StatusCode::UNAUTHORIZED).await;
    let (web, _, _, _) = router(false).await;
    response(&web, probe(&[], 51000), StatusCode::UNAUTHORIZED).await;
}

#[tokio::test]
async fn only_a_gateway_wallet_shortfall_is_reported_as_media_quota() {
    let (app, server, _, _) = router(true).await;
    login_app(&app, &server).await;
    catalog(&server).await;
    let view = response(&app, request("GET", "/media/session", "", &[MEDIA]), StatusCode::OK).await;
    let input = json!({"binding":view["data"]["binding"],"model":"img","prompt":"poster"}).to_string();
    for (wire_code, status, code) in [
        (
            "native_insufficient_balance",
            StatusCode::PAYMENT_REQUIRED,
            "CLOUD_MEDIA_QUOTA",
        ),
        ("native_request_failed", StatusCode::FORBIDDEN, "CLOUD_POLICY"),
    ] {
        let _mock = Mock::given(path("/v1/images/generations"))
            .respond_with(
                ResponseTemplate::new(402).set_body_json(json!({"error":{"code":wire_code,"message":"SENTINEL"}})),
            )
            .expect(1)
            .mount_as_scoped(&server)
            .await;
        let out = response(&app, request("POST", "/media/image", &input, &POST_HEADERS), status).await;
        assert_eq!(out["code"], code);
        assert!(!out.to_string().contains("SENTINEL"));
    }
}

async fn login_app(app: &Router, server: &MockServer) {
    mount_login(server).await;
    Mock::given(path("/api/openh3/activate"))
        .respond_with(ok(active()))
        .mount(server)
        .await;
    response(
        app,
        request(
            "POST",
            "/login",
            r#"{"username":"alice","password":"fixture-password"}"#,
            &[CAP, CSRF[0], CSRF[1], CSRF[2]],
        ),
        StatusCode::OK,
    )
    .await;
}
fn models() -> Value {
    json!({"models":[{"model_id":"img","display_name":"I","kind":"image","capabilities":["text-to-image"]},
        {"model_id":"vid","display_name":"V","kind":"video","capabilities":["image-to-video"]}]})
}
async fn catalog(server: &MockServer) {
    Mock::given(method("GET"))
        .and(path("/api/openh3/media-models"))
        .and(header("authorization", "Bearer desktop-secret"))
        .respond_with(ok(models()))
        .mount(server)
        .await;
}

#[tokio::test]
async fn v2_catalog_is_tolerant_per_model_and_derives_identity_locally() {
    let (app, server, _, _) = router(true).await;
    login_app(&app, &server).await;
    Mock::given(method("GET"))
        .and(path("/api/openh3/media-models/v2"))
        .and(header("authorization", "Bearer desktop-secret"))
        .respond_with(ok(json!({
            "version": 2,
            "account_id": "42",
            "account_key": "gateway-controlled-key",
            "future_root_field": true,
            "models": [
                {
                    "model_id": "image-v2",
                    "display_name": "Image V2",
                    "kind": "image",
                    "modes": ["text_to_image", "image_edit", "future_mode"],
                    "image_input": {
                        "max_count": 8,
                        "mime_types": ["image/png", "image/jpeg", "image/webp"],
                        "max_bytes": 99999999,
                        "max_total_bytes": 99999999,
                        "roles": ["reference"]
                    },
                    "sizes": ["1024x1024"],
                    "ratios": ["1:1"],
                    "features": {"seed": true, "future_feature": true},
                    "future_model_field": {"ignored": true}
                },
                {"model_id":"future-only","display_name":"Future","kind":"image","modes":["future_mode"]},
                {"model_id":"secret","display_name":"raw-inference-secret","kind":"video","modes":["text_to_video"]},
                {"model_id":"duplicate","display_name":"One","kind":"image","modes":["text_to_image"]},
                {"model_id":"duplicate","display_name":"Two","kind":"image","modes":["text_to_image"]},
                {"model_id": 7,"display_name":"Bad","kind":"image","modes":["text_to_image"]}
            ]
        })))
        .expect(1)
        .mount(&server)
        .await;

    let catalog =
        response(&app, request("GET", "/media-models-v2", "", &[MEDIA]), StatusCode::OK).await["data"].clone();
    assert_eq!(catalog["version"], 2);
    assert_eq!(catalog["account_id"], "42");
    assert_ne!(catalog["account_key"], "gateway-controlled-key");
    assert_eq!(catalog["account_key"].as_str().unwrap().len(), 64);
    assert_eq!(catalog.as_object().unwrap().len(), 4);
    assert_eq!(catalog["models"].as_array().unwrap().len(), 1);
    assert_eq!(catalog["models"][0]["model_id"], "image-v2");
    assert_eq!(catalog["models"][0]["modes"], json!(["text_to_image", "image_edit"]));
    assert_eq!(catalog["models"][0]["image_input"]["max_count"], 4);
    assert_eq!(catalog["models"][0]["image_input"]["max_bytes"], 4 * 1024 * 1024);
    assert_eq!(catalog["models"][0]["image_input"]["max_total_bytes"], 16 * 1024 * 1024);
    assert!(!catalog.to_string().contains("gateway-controlled-key"));
    assert!(!catalog.to_string().contains("raw-inference-secret"));
}

#[tokio::test]
async fn only_v2_missing_or_html_spa_responses_are_reported_as_unavailable() {
    for upstream in [
        ResponseTemplate::new(404),
        ResponseTemplate::new(405),
        // Dashboard mount copied from gateway web/index.html; unknown pages are not proof of absence.
        ResponseTemplate::new(200).set_body_raw(
            "<!doctype html><html><body><div id=\"root\" translate=\"no\" class=\"notranslate\"></div></body></html>",
            "text/html; charset=utf-8",
        ),
    ] {
        let (app, server, _, _) = router(true).await;
        login_app(&app, &server).await;
        Mock::given(path("/api/openh3/media-models/v2"))
            .respond_with(upstream)
            .expect(1)
            .mount(&server)
            .await;
        let result = response(
            &app,
            request("GET", "/media-models-v2", "", &[MEDIA]),
            StatusCode::NOT_FOUND,
        )
        .await;
        assert_eq!(result["code"], "CLOUD_MEDIA_CATALOG_V2_UNAVAILABLE");
        let paths: Vec<_> = server
            .received_requests()
            .await
            .unwrap()
            .into_iter()
            .map(|request| request.url.path().to_owned())
            .filter(|path| path.contains("media-models"))
            .collect();
        assert_eq!(paths, ["/api/openh3/media-models/v2"]);
    }
}

#[tokio::test]
async fn v2_catalog_auth_rate_transport_and_malformed_responses_are_not_absence() {
    for (upstream, status, code) in [
        (
            ResponseTemplate::new(401)
                .set_body_json(json!({"success":false,"code":"authentication_failed","message":"SENTINEL"})),
            StatusCode::UNAUTHORIZED,
            "CLOUD_AUTH_REQUIRED",
        ),
        (
            ResponseTemplate::new(429).set_body_string("private"),
            StatusCode::TOO_MANY_REQUESTS,
            "CLOUD_RATE_LIMITED",
        ),
        (
            ResponseTemplate::new(503).set_body_string("private"),
            StatusCode::SERVICE_UNAVAILABLE,
            "CLOUD_TRANSPORT",
        ),
        (
            ResponseTemplate::new(200).set_body_string("not-json"),
            StatusCode::BAD_GATEWAY,
            "CLOUD_PROTOCOL",
        ),
        (
            ResponseTemplate::new(200).set_body_raw(
                "<html><div id=\"root\"></div><form><input type=\"password\"></form></html>",
                "text/html",
            ),
            StatusCode::BAD_GATEWAY,
            "CLOUD_PROTOCOL",
        ),
        (
            ResponseTemplate::new(200).set_body_raw("<html>Unexpected HTML</html>", "text/html"),
            StatusCode::BAD_GATEWAY,
            "CLOUD_PROTOCOL",
        ),
        (
            ResponseTemplate::new(302).insert_header("location", "/login"),
            StatusCode::BAD_GATEWAY,
            "CLOUD_PROTOCOL",
        ),
    ] {
        let (app, server, _, _) = router(true).await;
        login_app(&app, &server).await;
        Mock::given(path("/api/openh3/media-models/v2"))
            .respond_with(upstream)
            .expect(1)
            .mount(&server)
            .await;
        let result = response(&app, request("GET", "/media-models-v2", "", &[MEDIA]), status).await;
        assert_eq!(result["code"], code);
        assert_eq!(
            server
                .received_requests()
                .await
                .unwrap()
                .iter()
                .filter(|r| r.url.path().contains("media-models"))
                .count(),
            1
        );
    }
}

#[tokio::test]
async fn v2_catalog_rejects_invalid_root_identity_and_excessive_model_count() {
    for extra in [
        json!({"account_id":null}),
        json!({"account_id":"different-account"}),
        json!({"account_key":null}),
        json!({"account_key":"desktop-secret"}),
        json!({"version":3}),
        json!({"models":vec![json!({});2049]}),
    ] {
        let (app, server, _, _) = router(true).await;
        login_app(&app, &server).await;
        let mut catalog = json!({"version":2,"models":[]});
        catalog
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        Mock::given(path("/api/openh3/media-models/v2"))
            .respond_with(ok(catalog))
            .expect(1)
            .mount(&server)
            .await;
        let result = response(
            &app,
            request("GET", "/media-models-v2", "", &[MEDIA]),
            StatusCode::BAD_GATEWAY,
        )
        .await;
        assert_eq!(result["code"], "CLOUD_PROTOCOL");
    }
}

#[tokio::test]
async fn v2_catalog_invalid_image_input_only_removes_dependent_modes() {
    let (app, server, _, _) = router(true).await;
    login_app(&app, &server).await;
    let mut model = v2_models()["models"][0].clone();
    model["image_input"] = json!({"max_count":4,"max_bytes":4194304,"mime_types":["image/png"],"roles":["reference"]});
    Mock::given(path("/api/openh3/media-models/v2"))
        .respond_with(ok(json!({"version":2,"models":[model]})))
        .expect(1)
        .mount(&server)
        .await;
    let out = response(&app, request("GET", "/media-models-v2", "", &[MEDIA]), StatusCode::OK).await;
    assert_eq!(out["data"]["models"][0]["modes"], json!(["text_to_image"]));
    assert!(out["data"]["models"][0].get("image_input").is_none());
}

#[tokio::test]
async fn v2_catalog_malformed_feature_disables_only_that_feature() {
    let (app, server, _, _) = router(true).await;
    login_app(&app, &server).await;
    let mut model = v2_models()["models"][0].clone();
    model["features"] =
        json!({"seed":"untrusted","audio":true,"future": {"anything":true},"input_video":true,"input_audio":true});
    Mock::given(path("/api/openh3/media-models/v2"))
        .respond_with(ok(json!({"version":2,"models":[model]})))
        .expect(1)
        .mount(&server)
        .await;
    let out = response(&app, request("GET", "/media-models-v2", "", &[MEDIA]), StatusCode::OK).await;
    assert_eq!(out["data"]["models"].as_array().unwrap().len(), 1);
    assert_eq!(
        out["data"]["models"][0]["modes"],
        json!(["text_to_image", "image_edit"])
    );
    assert_eq!(
        out["data"]["models"][0]["features"],
        json!({"seed":false,"audio":false,"input_video":false,"input_audio":false})
    );
}

#[tokio::test]
async fn v2_catalog_price_projects_only_reliable_public_display_fields() {
    let (app, server, _, _) = router(true).await;
    login_app(&app, &server).await;
    let prices = [
        json!({"unit":"image","usd":0.08}),
        json!({"unit":"second","usd":0.01,"from":true}),
        json!({"unit":"request","usd":0.0}),
        json!({"unit":"image","usd":0.08,"from":false}),
    ];
    let mut models: Vec<_> = prices
        .iter()
        .enumerate()
        .map(|(i, price)| {
            let mut model = v2_models()["models"][0].clone();
            model["model_id"] = json!(format!("priced-{i}"));
            model["price"] = price.clone();
            model["price"]["future_field"] = json!({"token":"raw-inference-secret"});
            model
        })
        .collect();
    models.push(v2_models()["models"][0].clone());
    Mock::given(path("/api/openh3/media-models/v2"))
        .respond_with(ok(json!({"version":2,"models":models})))
        .expect(1)
        .mount(&server)
        .await;
    let out = response(&app, request("GET", "/media-models-v2", "", &[MEDIA]), StatusCode::OK).await;
    assert_eq!(out["data"]["models"].as_array().unwrap().len(), 5);
    for (i, price) in prices.iter().enumerate() {
        assert_eq!(&out["data"]["models"][i]["price"], price);
    }
    assert!(out["data"]["models"][4].get("price").is_none());
    assert!(!out.to_string().contains("future_field"));
}

#[tokio::test]
async fn v2_catalog_invalid_price_does_not_remove_an_otherwise_valid_model() {
    let (app, server, _, _) = router(true).await;
    login_app(&app, &server).await;
    let prices = [
        Value::Null,
        json!([]),
        json!("desktop-secret"),
        json!({}),
        json!({"unit":"token","usd":0.08}),
        json!({"unit":"image","usd":"0.08"}),
        json!({"unit":"image","usd":-0.01}),
        json!({"unit":"image","usd":9007199254740992u64}),
        json!({"unit":"image","usd":0.08,"from":null}),
        json!({"unit":"image","usd":0.08,"from":"true"}),
    ];
    let models: Vec<_> = prices
        .iter()
        .enumerate()
        .map(|(i, price)| {
            let mut model = v2_models()["models"][0].clone();
            model["model_id"] = json!(format!("unpriced-{i}"));
            model["price"] = price.clone();
            model
        })
        .collect();
    Mock::given(path("/api/openh3/media-models/v2"))
        .respond_with(ok(json!({"version":2,"models":models})))
        .expect(1)
        .mount(&server)
        .await;
    let out = response(&app, request("GET", "/media-models-v2", "", &[MEDIA]), StatusCode::OK).await;
    let models = out["data"]["models"].as_array().unwrap();
    assert_eq!(models.len(), prices.len());
    for model in models {
        assert!(model.get("price").is_none());
        assert_eq!(model["modes"], json!(["text_to_image", "image_edit"]));
    }
}

#[tokio::test]
async fn v2_uses_the_declared_video_default_and_rejects_catalog_duration_over_3600() {
    let (app, server, _, _) = router(true).await;
    login_app(&app, &server).await;
    mount_v2_catalog(&server).await;
    let session = response(&app, request("GET", "/media/session", "", &[MEDIA]), StatusCode::OK).await;
    Mock::given(path("/v1/videos"))
        .and(body_json(
            json!({"model":"vid-v2","prompt":"fixture","mode":"text_to_video","seconds":5}),
        ))
        .respond_with(ResponseTemplate::new(201).set_body_json(json!({"id":"task_default","status":"queued"})))
        .expect(1)
        .mount(&server)
        .await;
    let input =
        json!({"binding":session["data"]["binding"],"model":"vid-v2","prompt":"fixture","mode":"text_to_video"});
    response(
        &app,
        request("POST", "/media/video", &input.to_string(), &POST_HEADERS),
        StatusCode::OK,
    )
    .await;

    let (app, server, _, _) = router(true).await;
    login_app(&app, &server).await;
    let mut catalog = v2_models();
    catalog["models"][1]["duration"]["max_seconds"] = json!(3601);
    Mock::given(path("/api/openh3/media-models/v2"))
        .respond_with(ok(catalog))
        .expect(1)
        .mount(&server)
        .await;
    let out = response(&app, request("GET", "/media-models-v2", "", &[MEDIA]), StatusCode::OK).await;
    assert_eq!(out["data"]["models"].as_array().unwrap().len(), 1);
    assert_eq!(out["data"]["models"][0]["kind"], "image");
}

#[tokio::test]
async fn v2_native_errors_preserve_only_the_fixed_allowlist_without_paid_replay() {
    for (remote_status, remote_code, status, code) in [
        (
            422,
            "CLOUD_MEDIA_CAPABILITY_UNSUPPORTED",
            422,
            "CLOUD_MEDIA_CAPABILITY_UNSUPPORTED",
        ),
        (
            422,
            "CLOUD_MEDIA_DURATION_UNSUPPORTED",
            422,
            "CLOUD_MEDIA_DURATION_UNSUPPORTED",
        ),
        (403, "CLOUD_MEDIA_ACCOUNT_CHANGED", 403, "CLOUD_MEDIA_ACCOUNT_CHANGED"),
        (402, "CLOUD_MEDIA_QUOTA", 402, "CLOUD_MEDIA_QUOTA"),
        (429, "CLOUD_MEDIA_RATE_LIMITED", 429, "CLOUD_MEDIA_RATE_LIMITED"),
        (503, "CLOUD_MEDIA_UPSTREAM", 502, "CLOUD_MEDIA_UPSTREAM"),
        (422, "SENTINEL_PRIVATE_SECRET", 400, "CLOUD_INPUT_INVALID"),
    ] {
        let (app, server, _, _) = router(true).await;
        login_app(&app, &server).await;
        mount_v2_catalog(&server).await;
        let session = response(&app, request("GET", "/media/session", "", &[MEDIA]), StatusCode::OK).await;
        Mock::given(path("/v1/videos"))
            .respond_with(
                ResponseTemplate::new(remote_status)
                    .set_body_json(json!({"error":{"code":remote_code,"message":"SENTINEL"}})),
            )
            .expect(1)
            .mount(&server)
            .await;
        let input =
            json!({"binding":session["data"]["binding"],"model":"vid-v2","prompt":"fixture","mode":"text_to_video"});
        let result = response(
            &app,
            request("POST", "/media/video", &input.to_string(), &POST_HEADERS),
            StatusCode::from_u16(status).unwrap(),
        )
        .await;
        assert_eq!(result["code"], code);
        assert_eq!(
            server
                .received_requests()
                .await
                .unwrap()
                .iter()
                .filter(|r| r.url.path().starts_with("/v1/"))
                .count(),
            1
        );
        assert!(
            !server
                .received_requests()
                .await
                .unwrap()
                .iter()
                .any(|r| r.url.path() == "/api/openh3/media-models")
        );
    }
}

async fn bytes(app: &Router, path: &str, body: Value, mime: &str) -> Vec<u8> {
    let r = app
        .clone()
        .oneshot(request("POST", path, &body.to_string(), &POST_HEADERS))
        .await
        .unwrap();
    assert_eq!(r.status(), StatusCode::OK);
    assert_eq!(r.headers()["content-type"], mime);
    assert_eq!(r.headers()["cache-control"], "no-store");
    to_bytes(r.into_body(), 65536).await.unwrap().to_vec()
}

fn v2_models() -> Value {
    json!({"version":2,"models":[
        {"model_id":"img-v2","display_name":"Image","kind":"image",
         "modes":["text_to_image","image_edit"],
         "image_input":{"max_count":4,"max_bytes":4194304,"max_total_bytes":16777216,
             "mime_types":["image/png","image/jpeg","image/webp"],"roles":["reference"]},
         "sizes":["1024x1024"],"ratios":["1:1"],"features":{"seed":true}},
        {"model_id":"vid-v2","display_name":"Video","kind":"video",
         "modes":["text_to_video","first_frame_to_video","first_last_frame_to_video","multi_reference_video"],
         "image_input":{"max_count":9,"max_bytes":4194304,"max_total_bytes":25165824,
             "mime_types":["image/png","image/jpeg","image/webp"],"roles":["reference","first_frame","last_frame"]},
         "sizes":["768P","2K"],"ratios":["16:9","adaptive"],
         "duration":{"default_seconds":5,"min_seconds":4,"max_seconds":15,"options_seconds":[4,5,8,15]},
         "features":{"audio":true}}
    ]})
}

async fn mount_v2_catalog(server: &MockServer) {
    Mock::given(path("/api/openh3/media-models/v2"))
        .respond_with(ok(v2_models()))
        .mount(server)
        .await;
}

#[tokio::test]
async fn v2_dynamic_image_uses_provider_defaults_and_ambiguous_ids_never_dispatch() {
    let (app, server, _, _) = router(true).await;
    login_app(&app, &server).await;
    let model = json!({"model_id":"future-image","display_name":"Future","kind":"image",
        "modes":["text_to_image"],"sizes":[],"ratios":[]});
    let calls = std::sync::atomic::AtomicUsize::new(0);
    Mock::given(path("/api/openh3/media-models/v2"))
        .respond_with(move |_: &wiremock::Request| {
            let mut rows = vec![model.clone()];
            if calls.fetch_add(1, std::sync::atomic::Ordering::Relaxed) > 0 {
                rows.push(json!({"model_id":"future-image","kind":"malformed"}));
            }
            ok(json!({"version":2,"models":rows}))
        })
        .expect(2)
        .mount(&server)
        .await;
    let png = b"\x89PNG\r\n\x1a\noutput";
    Mock::given(path("/v1/images/generations"))
        .and(method("POST"))
        .and(body_json(json!({"model":"future-image","prompt":"fixture","mode":"text_to_image","n":1,"response_format":"b64_json"})))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"data":[{"b64_json":STANDARD.encode(png)}]})))
        .expect(1)
        .mount(&server).await;
    let view = response(&app, request("GET", "/media/session", "", &[MEDIA]), StatusCode::OK).await;
    let input =
        json!({"binding":view["data"]["binding"],"model":"future-image","prompt":"fixture","mode":"text_to_image"});
    assert_eq!(bytes(&app, "/media/image", input.clone(), "image/png").await, png);
    let denied = response(
        &app,
        request("POST", "/media/image", &input.to_string(), &POST_HEADERS),
        StatusCode::FORBIDDEN,
    )
    .await;
    assert_eq!(denied["code"], "CLOUD_MEDIA_MODEL_UNAVAILABLE");
    assert_eq!(
        server
            .received_requests()
            .await
            .unwrap()
            .iter()
            .filter(|r| r.url.path().starts_with("/v1/"))
            .count(),
        1
    );
}

#[tokio::test]
async fn v2_image_edit_and_video_keep_all_references_order_and_pinned_parameters() {
    let (app, server, _, _) = router(true).await;
    login_app(&app, &server).await;
    mount_v2_catalog(&server).await;
    let view = response(&app, request("GET", "/media/session", "", &[MEDIA]), StatusCode::OK).await;
    let binding = &view["data"]["binding"];
    let first = json!({"mime_type":"image/png","data":STANDARD.encode(b"\x89PNG\r\n\x1a\nfirst"),"role":"reference"});
    let last = json!({"mime_type":"image/jpeg","data":STANDARD.encode([0xff,0xd8,0xff,1,2,3]),"role":"reference"});
    let png = b"\x89PNG\r\n\x1a\noutput";
    Mock::given(path("/v1/images/edits"))
        .and(method("POST"))
        .and(header("authorization", "Bearer raw-inference-secret"))
        .and(body_json(
            json!({"model":"img-v2","prompt":"edit","mode":"image_edit","size":"1024x1024",
            "ratio":"1:1","references":[first,last],"options":{"seed":7},"n":1,"response_format":"b64_json"}),
        ))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"data":[{"b64_json":STANDARD.encode(png)}]})))
        .expect(1)
        .mount(&server)
        .await;
    assert_eq!(
        bytes(
            &app,
            "/media/image",
            json!({"binding":binding,"model":"img-v2","prompt":"edit",
        "mode":"image_edit","size":"1024x1024","ratio":"1:1","references":[first,last],"options":{"seed":7}}),
            "image/png"
        )
        .await,
        png
    );

    let mut frames = vec![first, last];
    frames[0]["role"] = json!("first_frame");
    frames[1]["role"] = json!("last_frame");
    Mock::given(path("/v1/videos"))
        .and(method("POST"))
        .and(header("authorization", "Bearer raw-inference-secret"))
        .and(body_json(
            json!({"model":"vid-v2","prompt":"move","mode":"first_last_frame_to_video",
            "size":"768P","ratio":"adaptive","seconds":8,"references":frames,"options":{"audio":true}}),
        ))
        .respond_with(ResponseTemplate::new(201).set_body_json(json!({"id":"task_v2","status":"queued"})))
        .expect(1)
        .mount(&server)
        .await;
    let created = response(
        &app,
        request(
            "POST",
            "/media/video",
            &json!({"binding":binding,"model":"vid-v2","prompt":"move",
        "mode":"first_last_frame_to_video","size":"768P","ratio":"adaptive","seconds":8,
        "references":frames,"options":{"audio":true}})
            .to_string(),
            &POST_HEADERS,
        ),
        StatusCode::OK,
    )
    .await;
    assert_eq!(created["data"]["status"], "queued");
    assert_ne!(created["data"]["job_id"], "task_v2");
    assert!(
        !server
            .received_requests()
            .await
            .unwrap()
            .iter()
            .any(|r| r.url.path() == "/api/openh3/media-models")
    );
}

#[tokio::test]
async fn v2_invalid_parameters_are_rejected_before_any_paid_request() {
    let cases = [
        (
            "/media/image",
            json!({"model":"img-v2","mode":"image_edit"}),
            422,
            "CLOUD_MEDIA_REFERENCE_COUNT_UNSUPPORTED",
        ),
        (
            "/media/image",
            json!({"model":"img-v2","mode":"text_to_image","ratio":"3:2"}),
            422,
            "CLOUD_MEDIA_RATIO_UNSUPPORTED",
        ),
        (
            "/media/image",
            json!({"model":"img-v2","mode":"text_to_image","size":"auto"}),
            422,
            "CLOUD_MEDIA_SIZE_UNSUPPORTED",
        ),
        (
            "/media/image",
            json!({"model":"img-v2","mode":"text_to_image","options":{"audio":false}}),
            422,
            "CLOUD_MEDIA_OPTION_UNSUPPORTED",
        ),
        (
            "/media/video",
            json!({"model":"vid-v2","mode":"text_to_video","seconds":6}),
            422,
            "CLOUD_MEDIA_DURATION_UNSUPPORTED",
        ),
        (
            "/media/video",
            json!({"model":"vid-v2","mode":"text_to_video","seconds":0}),
            422,
            "CLOUD_MEDIA_DURATION_UNSUPPORTED",
        ),
        (
            "/media/video",
            json!({"model":"vid-v2","mode":"text_to_video","options":{"seed":7}}),
            422,
            "CLOUD_MEDIA_OPTION_UNSUPPORTED",
        ),
        (
            "/media/video",
            json!({"model":"vid-v2","mode":"image_edit"}),
            422,
            "CLOUD_MEDIA_CAPABILITY_UNSUPPORTED",
        ),
        (
            "/media/image",
            json!({"model":"img-v2","mode":"text_to_image","reference":{"data":"bad"}}),
            400,
            "CLOUD_INPUT_INVALID",
        ),
        (
            "/media/video",
            json!({"model":"vid-v2","ratio":"16:9"}),
            400,
            "CLOUD_INPUT_INVALID",
        ),
    ];
    for (endpoint, mut input, status, code) in cases {
        let (app, server, _, _) = router(true).await;
        login_app(&app, &server).await;
        mount_v2_catalog(&server).await;
        let session = response(&app, request("GET", "/media/session", "", &[MEDIA]), StatusCode::OK).await;
        input["binding"] = session["data"]["binding"].clone();
        input["prompt"] = json!("fixture");
        let result = response(
            &app,
            request("POST", endpoint, &input.to_string(), &POST_HEADERS),
            StatusCode::from_u16(status).unwrap(),
        )
        .await;
        assert_eq!(result["code"], code);
        assert!(
            !server
                .received_requests()
                .await
                .unwrap()
                .iter()
                .any(|r| r.url.path().starts_with("/v1/"))
        );
    }
}

#[tokio::test]
async fn v2_reference_roles_mime_base64_and_per_image_limits_are_authoritative() {
    let png = STANDARD.encode(b"\x89PNG\r\n\x1a\nfixture");
    let mut oversized = vec![0; 4 * 1024 * 1024 + 1];
    oversized[..8].copy_from_slice(b"\x89PNG\r\n\x1a\n");
    for (mode, references, status, code) in [
        (
            "first_last_frame_to_video",
            json!([
            {"mime_type":"image/png","data":png,"role":"last_frame"},
            {"mime_type":"image/png","data":png,"role":"first_frame"}]),
            400,
            "CLOUD_MEDIA_INPUT_INVALID",
        ),
        (
            "multi_reference_video",
            json!([{"mime_type":"image/png","data":png,"role":"first_frame"}]),
            400,
            "CLOUD_MEDIA_INPUT_INVALID",
        ),
        (
            "first_frame_to_video",
            json!([{"mime_type":"image/jpeg","data":png,"role":"first_frame"}]),
            415,
            "CLOUD_MEDIA_REFERENCE_FORMAT_UNSUPPORTED",
        ),
        (
            "first_frame_to_video",
            json!([{"mime_type":"image/png","data":format!("{png}\n"),"role":"first_frame"}]),
            400,
            "CLOUD_MEDIA_INPUT_INVALID",
        ),
        (
            "first_frame_to_video",
            json!([{"mime_type":"image/png","data":STANDARD.encode(oversized),"role":"first_frame"}]),
            413,
            "CLOUD_MEDIA_REFERENCE_TOO_LARGE",
        ),
        (
            "multi_reference_video",
            json!(
                (0..10)
                    .map(|_| json!({"mime_type":"image/png","data":png,"role":"reference"}))
                    .collect::<Vec<_>>()
            ),
            422,
            "CLOUD_MEDIA_REFERENCE_COUNT_UNSUPPORTED",
        ),
    ] {
        let (app, server, _, _) = router(true).await;
        login_app(&app, &server).await;
        mount_v2_catalog(&server).await;
        let session = response(&app, request("GET", "/media/session", "", &[MEDIA]), StatusCode::OK).await;
        let input = json!({"binding":session["data"]["binding"],"model":"vid-v2","prompt":"fixture","mode":mode,"references":references});
        let result = response(
            &app,
            request("POST", "/media/video", &input.to_string(), &POST_HEADERS),
            StatusCode::from_u16(status).unwrap(),
        )
        .await;
        assert_eq!(result["code"], code);
        assert!(
            !server
                .received_requests()
                .await
                .unwrap()
                .iter()
                .any(|r| r.url.path().starts_with("/v1/"))
        );
    }
}

#[tokio::test]
async fn media_json_body_limits_are_exactly_24_and_32_mib() {
    for (endpoint, limit) in [("/media/image", 24 * 1024 * 1024), ("/media/video", 32 * 1024 * 1024)] {
        let (app, server, _, _) = router(true).await;
        // Whitespace is valid transport but has no JSON value; at the exact limit it reaches decoding.
        let input = " ".repeat(limit);
        let exact = response(
            &app,
            request("POST", endpoint, &input, &POST_HEADERS),
            StatusCode::BAD_REQUEST,
        )
        .await;
        assert_eq!(exact["code"], "CLOUD_INPUT_INVALID");
        let over = response(
            &app,
            request("POST", endpoint, &format!("{input} "), &POST_HEADERS),
            StatusCode::PAYLOAD_TOO_LARGE,
        )
        .await;
        assert_eq!(over["code"], "CLOUD_INPUT_INVALID");
        assert!(server.received_requests().await.unwrap().is_empty());
    }
}

#[tokio::test]
async fn v2_image_accepts_four_exact_4_mib_references_without_truncation() {
    let (app, server, _, _) = router(true).await;
    login_app(&app, &server).await;
    mount_v2_catalog(&server).await;
    let session = response(&app, request("GET", "/media/session", "", &[MEDIA]), StatusCode::OK).await;
    let mut bytes = vec![0; 4 * 1024 * 1024];
    bytes[..8].copy_from_slice(b"\x89PNG\r\n\x1a\n");
    let encoded = STANDARD.encode(bytes);
    let references: Vec<_> = (0..4)
        .map(|_| json!({"mime_type":"image/png","data":encoded,"role":"reference"}))
        .collect();
    let output = STANDARD.encode(b"\x89PNG\r\n\x1a\noutput");
    Mock::given(path("/v1/images/edits"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"data":[{"b64_json":output}]})))
        .expect(1)
        .mount(&server)
        .await;
    let input = json!({"binding":session["data"]["binding"],"model":"img-v2","prompt":"fixture","mode":"image_edit","references":references});
    let request_body = input.to_string();
    assert!(request_body.len() < 24 * 1024 * 1024);
    let response = app
        .clone()
        .oneshot(request("POST", "/media/image", &request_body, &POST_HEADERS))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let requests = server.received_requests().await.unwrap();
    let outgoing = requests
        .iter()
        .find(|r| r.url.path() == "/v1/images/edits")
        .unwrap()
        .body_json::<Value>()
        .unwrap();
    assert_eq!(outgoing["references"].as_array().unwrap().len(), 4);
    assert_eq!(outgoing["references"][3]["data"], encoded);
    assert!(outgoing.get("binding").is_none());
}

#[tokio::test]
async fn v2_catalog_switch_race_does_not_return_the_old_catalog() {
    let (app, server, _, _) = router(true).await;
    login_app(&app, &server).await;
    let started = Arc::new(tokio::sync::Notify::new());
    let signal = started.clone();
    Mock::given(path("/api/openh3/media-models/v2"))
        .respond_with(move |_: &wiremock::Request| {
            signal.notify_one();
            ok(v2_models()).set_delay(std::time::Duration::from_millis(500))
        })
        .expect(1)
        .mount(&server)
        .await;
    let in_flight = tokio::spawn(app.clone().oneshot(request("GET", "/media-models-v2", "", &[MEDIA])));
    tokio::time::timeout(std::time::Duration::from_secs(5), started.notified())
        .await
        .unwrap();
    response(
        &app,
        request("POST", "/logout", "{}", &[CAP, CSRF[0], CSRF[1], CSRF[2]]),
        StatusCode::OK,
    )
    .await;
    let result = in_flight.await.unwrap().unwrap();
    assert_eq!(result.status(), StatusCode::CONFLICT);
    let body = to_bytes(result.into_body(), 65536).await.unwrap();
    let result: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(result["code"], "CLOUD_CONFLICT");
    assert!(result.get("data").is_none());
}

#[tokio::test]
async fn scoped_catalog_and_single_submit_through_image_and_video_content() {
    let (app, server, _, _) = router(true).await;
    login_app(&app, &server).await;
    catalog(&server).await;
    let view = response(&app, request("GET", "/media-models", "", &[MEDIA]), StatusCode::OK).await;
    assert_eq!(view["data"]["models"], models()["models"]);
    assert_eq!(view["data"]["account_id"], "42");
    let bound = view["data"]["binding"].as_str().unwrap();
    assert_eq!(bound.len(), 64);
    let count = server.received_requests().await.unwrap().len();
    let session = response(&app, request("GET", "/media/session", "", &[MEDIA]), StatusCode::OK).await;
    let account_key = view["data"]["account_key"].as_str().unwrap();
    assert_eq!(account_key.len(), 64);
    assert_ne!(account_key, bound);
    assert_eq!(
        session["data"],
        json!({"binding":bound,"account_id":"42","account_key":account_key})
    );
    assert_eq!(server.received_requests().await.unwrap().len(), count);
    let png = b"\x89PNG\r\n\x1a\nopaque fixture";
    let b64 = STANDARD.encode(png);
    Mock::given(method("POST"))
        .and(path("/v1/images/generations"))
        .and(header("authorization", "Bearer raw-inference-secret"))
        .and(body_json(
            json!({"model":"img","prompt":"a flower","size":"1024x1024","n":1,"response_format":"b64_json"}),
        ))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"data":[{"b64_json":b64}]})))
        .expect(1)
        .mount(&server)
        .await;
    assert_eq!(
        bytes(
            &app,
            "/media/image",
            json!({"binding":bound,"model":"img","prompt":"a flower","size":"1024x1024"}),
            "image/png"
        )
        .await,
        png
    );
    let upstream = json!({"model":"vid","prompt":"a flower moves","seconds":"4",
        "input_reference":format!("data:image/png;base64,{b64}")});
    let submit = json!({"binding":bound,"model":"vid","prompt":"a flower moves","seconds":4,
        "reference":{"data":b64,"mime_type":"image/png"}});
    Mock::given(method("POST"))
        .and(path("/v1/videos"))
        .and(header("authorization", "Bearer raw-inference-secret"))
        .and(body_json(upstream))
        .respond_with(
            ResponseTemplate::new(201).set_body_json(json!({"id":"task_ab","status":"queued","url":"SENTINEL"})),
        )
        .expect(1)
        .mount(&server)
        .await;
    let created = response(
        &app,
        request("POST", "/media/video", &submit.to_string(), &POST_HEADERS),
        StatusCode::OK,
    )
    .await;
    let handle = created["data"]["job_id"].as_str().unwrap();
    assert_ne!(handle, "task_ab");
    assert_eq!(created["data"]["status"], "queued");
    Mock::given(method("GET"))
        .and(path("/v1/videos/task_ab"))
        .and(header("authorization", "Bearer raw-inference-secret"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({"id":"task_ab","status":"completed","download_url":"SENTINEL"})),
        )
        .expect(1)
        .mount(&server)
        .await;
    let lookup = json!({"job_id":handle,"binding":bound});
    let status = response(
        &app,
        request("POST", "/media/video/status", &lookup.to_string(), &POST_HEADERS),
        StatusCode::OK,
    )
    .await;
    assert_eq!(status["data"], json!({"job_id":handle,"status":"completed"}));
    let mp4 = b"\x00\x00\x00\x18ftypisomcontent";
    Mock::given(method("GET"))
        .and(path("/v1/videos/task_ab/content"))
        .and(header("authorization", "Bearer raw-inference-secret"))
        .respond_with(ResponseTemplate::new(200).set_body_bytes(mp4))
        .expect(1)
        .mount(&server)
        .await;
    assert_eq!(bytes(&app, "/media/video/content", lookup, "video/mp4").await, mp4);
}

#[tokio::test]
async fn redirects_and_url_only_images_are_never_followed_or_retried() {
    let (app, server, _, _) = router(true).await;
    login_app(&app, &server).await;
    catalog(&server).await;
    let view = response(&app, request("GET", "/media/session", "", &[MEDIA]), StatusCode::OK).await;
    let target = MockServer::start().await;
    let location = format!("{}/SENTINEL", target.uri());
    for upstream in [
        ResponseTemplate::new(307).insert_header("location", location.as_str()),
        ResponseTemplate::new(200).set_body_json(json!({"data":[{"url":location}]})),
        ResponseTemplate::new(200)
            .set_body_json(json!({"data":[{"b64_json":STANDARD.encode(b"<html>SENTINEL</html>")}]})),
    ] {
        Mock::given(path("/v1/images/generations"))
            .respond_with(upstream)
            .up_to_n_times(1)
            .expect(1)
            .mount(&server)
            .await;
        let input = json!({"binding":view["data"]["binding"],"model":"img","prompt":"fixture"});
        let out = response(
            &app,
            request("POST", "/media/image", &input.to_string(), &POST_HEADERS),
            StatusCode::BAD_GATEWAY,
        )
        .await;
        assert_eq!(out["code"], "CLOUD_PROTOCOL");
    }
    assert!(target.received_requests().await.unwrap().is_empty());
}

#[tokio::test]
async fn invalid_or_secret_catalog_metadata_is_rejected_as_a_whole() {
    let (app, server, _, _) = router(true).await;
    login_app(&app, &server).await;
    for (name, capabilities) in [
        ("Desktop desktop-secret", json!(["text-to-image"])),
        ("Image", json!(["text-to-video"])),
        ("Image", json!(["text-to-image", "text-to-image"])),
    ] {
        let catalog =
            json!({"models":[{"model_id":"image","display_name":name,"kind":"image","capabilities":capabilities}]});
        Mock::given(path("/api/openh3/media-models"))
            .respond_with(ok(catalog))
            .up_to_n_times(1)
            .expect(1)
            .mount(&server)
            .await;
        let denied = response(
            &app,
            request("GET", "/media-models", "", &[MEDIA]),
            StatusCode::BAD_GATEWAY,
        )
        .await;
        assert_eq!(denied["code"], "CLOUD_PROTOCOL");
    }
}

#[tokio::test]
async fn complete_2048_model_catalog_fits_the_transport() {
    let (server, _, svc, owner) = fixture().await;
    mount_login(&server).await;
    Mock::given(path("/api/openh3/activate"))
        .respond_with(ok(active()))
        .mount(&server)
        .await;
    svc.login(&owner, login()).await.unwrap();
    let models: Vec<_> = (0..2048)
        .map(|i| {
            json!({
                "model_id": format!("{}-{i:04}", "a".repeat(250)),
                "display_name":"b".repeat(256), "kind":"video","capabilities":["text-to-video","image-to-video"]
            })
        })
        .collect();
    Mock::given(path("/api/openh3/media-models"))
        .respond_with(ok(json!({"models": models})))
        .expect(1)
        .mount(&server)
        .await;
    assert_eq!(svc.media_models(&owner).await.unwrap().models.len(), 2048);
}

#[tokio::test]
async fn inference_401_checks_the_native_grant_before_invalidating_and_never_replays() {
    let (app, server, _, _) = router(true).await;
    login_app(&app, &server).await;
    catalog(&server).await;
    let view = response(&app, request("GET", "/media/session", "", &[MEDIA]), StatusCode::OK).await;
    let input = json!({"binding":view["data"]["binding"],"model":"img","prompt":"fixture"}).to_string();
    Mock::given(path("/v1/images/generations"))
        .respond_with(ResponseTemplate::new(401))
        .expect(2)
        .mount(&server)
        .await;
    for (upstream, status, code) in [
        (ok(json!({"account":account()})), StatusCode::FORBIDDEN, "CLOUD_POLICY"),
        (
            ResponseTemplate::new(401)
                .set_body_json(json!({"success":false,"code":"authentication_failed","message":"SENTINEL"})),
            StatusCode::UNAUTHORIZED,
            "CLOUD_AUTH_REQUIRED",
        ),
    ] {
        Mock::given(path("/api/openh3/me"))
            .and(header("authorization", "Bearer desktop-secret"))
            .respond_with(upstream)
            .up_to_n_times(1)
            .expect(1)
            .mount(&server)
            .await;
        let denied = response(&app, request("POST", "/media/image", &input, &POST_HEADERS), status).await;
        assert_eq!(denied["code"], code);
    }
    let denied = response(
        &app,
        request("GET", "/media/session", "", &[MEDIA]),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    assert_eq!(denied["code"], "CLOUD_AUTH_REQUIRED");
}

#[tokio::test]
async fn logout_cancels_in_flight_inference_and_closes_local_artifact_access() {
    use tokio::time::{Duration, timeout};
    let (app, server, _, _) = router(true).await;
    login_app(&app, &server).await;
    catalog(&server).await;
    let view = response(&app, request("GET", "/media/session", "", &[MEDIA]), StatusCode::OK).await;
    let input = json!({"binding":view["data"]["binding"],"model":"img","prompt":"fixture"});
    let started = Arc::new(tokio::sync::Notify::new());
    let notify = started.clone();
    Mock::given(path("/v1/images/generations"))
        .respond_with(move |_: &wiremock::Request| {
            notify.notify_one();
            ResponseTemplate::new(200)
                .set_delay(Duration::from_secs(20))
                .set_body_json(json!({"data":[{"b64_json":"unused"}]}))
        })
        .expect(1)
        .mount(&server)
        .await;
    let submitting =
        tokio::spawn(
            app.clone()
                .oneshot(request("POST", "/media/image", &input.to_string(), &POST_HEADERS)),
        );
    timeout(Duration::from_secs(10), started.notified()).await.unwrap();
    response(
        &app,
        request("POST", "/logout", "{}", &[CAP, CSRF[0], CSRF[1], CSRF[2]]),
        StatusCode::OK,
    )
    .await;
    let denied = timeout(Duration::from_secs(5), submitting)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(denied.status(), StatusCode::CONFLICT);
    let denied = response(
        &app,
        request("GET", "/media/session", "", &[MEDIA]),
        StatusCode::UNAUTHORIZED,
    )
    .await;
    assert_eq!(denied["code"], "CLOUD_AUTH_REQUIRED");
}

async fn submit_video_across_account_change(v2: bool, expires: bool) {
    use tokio::time::{Duration, timeout};
    let (app, server, _, _) = router(true).await;
    if expires {
        mount_login(&server).await;
        Mock::given(path("/api/openh3/activate"))
            .respond_with(|_: &wiremock::Request| {
                let mut grant = active();
                grant["session_expires_at"] = json!(now() + 4);
                ok(grant)
            })
            .mount(&server)
            .await;
        response(
            &app,
            request(
                "POST",
                "/login",
                r#"{"username":"alice","password":"fixture-password"}"#,
                &[CAP, CSRF[0], CSRF[1], CSRF[2]],
            ),
            StatusCode::OK,
        )
        .await;
    } else {
        login_app(&app, &server).await;
    }
    if v2 {
        mount_v2_catalog(&server).await
    } else {
        catalog(&server).await
    }
    let session = response(&app, request("GET", "/media/session", "", &[MEDIA]), StatusCode::OK).await;
    let mut input = if v2 {
        json!({"model":"vid-v2","prompt":"fixture","mode":"text_to_video"})
    } else {
        json!({"model":"vid","prompt":"fixture","reference":{"data":STANDARD.encode(b"\x89PNG\r\n\x1a\nfixture"),"mime_type":"image/png"}})
    };
    let received = Arc::new(tokio::sync::Notify::new());
    let notify = received.clone();
    Mock::given(method("POST"))
        .and(path("/v1/videos"))
        .respond_with(move |_: &wiremock::Request| {
            notify.notify_one();
            ResponseTemplate::new(201)
                .set_delay(Duration::from_secs(30))
                .set_body_json(json!({"id":"task_accepted","status":"queued"}))
        })
        .expect(1)
        .mount(&server)
        .await;
    input["binding"] = session["data"]["binding"].clone();
    let submitting =
        tokio::spawn(
            app.clone()
                .oneshot(request("POST", "/media/video", &input.to_string(), &POST_HEADERS)),
        );
    timeout(Duration::from_secs(10), received.notified()).await.unwrap();
    if !expires {
        response(
            &app,
            request("POST", "/logout", "{}", &[CAP, CSRF[0], CSRF[1], CSRF[2]]),
            StatusCode::OK,
        )
        .await;
    }
    let interrupted = timeout(Duration::from_secs(10), submitting)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(interrupted.status(), StatusCode::BAD_GATEWAY);
    assert!(!interrupted.headers().contains_key("x-openh3-video-submission"));
    let body: Value = serde_json::from_slice(&to_bytes(interrupted.into_body(), 65536).await.unwrap()).unwrap();
    assert_eq!(body["code"], "CLOUD_VIDEO_SUBMISSION_UNCERTAIN");
    assert!(!body.to_string().contains("task_accepted"));
    assert_eq!(
        server
            .received_requests()
            .await
            .unwrap()
            .iter()
            .filter(|r| r.url.path() == "/v1/videos")
            .count(),
        1
    );
}

#[tokio::test]
async fn video_submission_logout_after_supplier_receipt_is_uncertain() {
    tokio::join!(
        submit_video_across_account_change(false, false),
        submit_video_across_account_change(true, false)
    );
}

#[tokio::test]
async fn video_submission_expiry_after_supplier_receipt_is_uncertain() {
    tokio::join!(
        submit_video_across_account_change(false, true),
        submit_video_across_account_change(true, true)
    );
}

#[tokio::test]
async fn video_submission_pre_dispatch_account_rejection_is_definite() {
    let (app, server, _, _) = router(true).await;
    Mock::given(method("POST"))
        .and(path("/v1/videos"))
        .respond_with(ResponseTemplate::new(500))
        .expect(0)
        .mount(&server)
        .await;
    for (status, code) in [
        (StatusCode::UNAUTHORIZED, "CLOUD_AUTH_REQUIRED"),
        (StatusCode::CONFLICT, "CLOUD_CONFLICT"),
    ] {
        if status == StatusCode::CONFLICT {
            login_app(&app, &server).await;
        }
        for input in [
            json!({"binding":"stale","model":"vid","prompt":"fixture"}),
            json!({"binding":"stale","model":"vid-v2","prompt":"fixture","mode":"text_to_video"}),
        ] {
            let denied = app
                .clone()
                .oneshot(request("POST", "/media/video", &input.to_string(), &POST_HEADERS))
                .await
                .unwrap();
            assert_eq!(denied.status(), status);
            assert_eq!(denied.headers().get("x-openh3-video-submission").unwrap(), "not-sent");
            let body: Value = serde_json::from_slice(&to_bytes(denied.into_body(), 65536).await.unwrap()).unwrap();
            assert_eq!(body["code"], code);
        }
    }
}

#[tokio::test]
async fn video_submission_catalog_outage_is_not_a_lost_supplier_receipt() {
    let (app, server, _, _) = router(true).await;
    login_app(&app, &server).await;
    let session = response(&app, request("GET", "/media/session", "", &[MEDIA]), StatusCode::OK).await;
    Mock::given(method("POST"))
        .and(path("/v1/videos"))
        .respond_with(ResponseTemplate::new(503))
        .expect(0)
        .mount(&server)
        .await;
    for (route, mut input) in [
        ("/api/openh3/media-models", json!({"model":"vid","prompt":"fixture"})),
        (
            "/api/openh3/media-models/v2",
            json!({"model":"vid-v2","prompt":"fixture","mode":"text_to_video"}),
        ),
    ] {
        Mock::given(path(route))
            .respond_with(ResponseTemplate::new(503))
            .expect(1)
            .mount(&server)
            .await;
        input["binding"] = session["data"]["binding"].clone();
        let denied = app
            .clone()
            .oneshot(request("POST", "/media/video", &input.to_string(), &POST_HEADERS))
            .await
            .unwrap();
        assert_eq!(denied.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(denied.headers().get("x-openh3-video-submission").unwrap(), "not-sent");
        let body: Value = serde_json::from_slice(&to_bytes(denied.into_body(), 65536).await.unwrap()).unwrap();
        assert_eq!(body["code"], "CLOUD_TRANSPORT");
    }
}

#[tokio::test]
async fn encrypted_video_receipts_survive_restart_but_cannot_cross_grants_or_local_owners() {
    let (server, db, svc, alice) = fixture().await;
    sqlx::query(
        "INSERT INTO users(id, username, password_hash, created_at, updated_at) VALUES('bob','bob','unused',0,0)",
    )
    .execute(db.pool())
    .await
    .unwrap();
    Mock::given(path("/api/openh3/login"))
        .respond_with(ok(pending()))
        .expect(3)
        .mount(&server)
        .await;
    Mock::given(path("/api/openh3/activate"))
        .respond_with(ok(active()))
        .mount(&server)
        .await;
    Mock::given(path("/api/openh3/media-models"))
        .respond_with(ok(json!({"models":[{
            "model_id":"vid","kind":"video","display_name":"Video","capabilities":["text-to-video"]
        }]})))
        .mount(&server)
        .await;
    Mock::given(path("/v1/videos"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"id":"task_public1","status":"queued"})))
        .expect(1)
        .mount(&server)
        .await;
    Mock::given(path("/v1/videos/task_public1"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"id":"task_public1","status":"in_progress"})))
        .expect(1)
        .mount(&server)
        .await;
    svc.login(&alice, login()).await.unwrap();
    let a = svc.media_session(&alice).await.unwrap();
    let video = svc
        .create_video(
            &alice,
            CloudMediaVideoRequest {
                binding: a.binding.clone(),
                model: "vid".into(),
                prompt: "fixture".into(),
                size: None,
                seconds: None,
                reference: None,
            },
        )
        .await
        .unwrap();
    let job = |binding: &str| CloudMediaJobRequest {
        binding: binding.into(),
        job_id: video.job_id.clone(),
    };
    let restarted = service_for(&db, &server);
    assert_eq!(
        restarted.video_status(&alice, job(&a.binding)).await.unwrap().status,
        CloudMediaStatus::InProgress
    );
    restarted.login("bob", login()).await.unwrap();
    let b = restarted.media_session("bob").await.unwrap();
    assert_ne!(b.binding, a.binding);
    assert_ne!(b.account_key, a.account_key);
    assert!(matches!(
        restarted.video_status("bob", job(&a.binding)).await,
        Err(CloudAccountError::Conflict)
    ));
    assert!(matches!(
        restarted.video_status("bob", job(&b.binding)).await,
        Err(CloudAccountError::MediaJobNotFound)
    ));
    restarted.logout(&alice).await.unwrap();
    restarted.login(&alice, login()).await.unwrap();
    let replacement = restarted.media_session(&alice).await.unwrap();
    assert_ne!(replacement.binding, a.binding);
    assert_eq!(replacement.account_key, a.account_key);
    assert!(matches!(
        restarted.video_status(&alice, job(&a.binding)).await,
        Err(CloudAccountError::Conflict)
    ));
    assert!(matches!(
        restarted.video_status(&alice, job(&replacement.binding)).await,
        Err(CloudAccountError::MediaJobNotFound)
    ));
}

#[tokio::test]
async fn scoped_media_key_cannot_access_account_management_and_browser_cannot_use_it() {
    let (app, server, _, _) = router(true).await;
    for (path, method_name, headers, status, code) in [
        (
            "/login",
            "POST",
            vec![MEDIA, CSRF[0], CSRF[1], CSRF[2]],
            StatusCode::UNAUTHORIZED,
            "LOCAL_AUTH_REQUIRED",
        ),
        (
            "/wallet",
            "GET",
            vec![MEDIA],
            StatusCode::UNAUTHORIZED,
            "LOCAL_AUTH_REQUIRED",
        ),
        (
            "/media-models",
            "GET",
            vec![],
            StatusCode::UNAUTHORIZED,
            "LOCAL_AUTH_REQUIRED",
        ),
        (
            "/media-models",
            "GET",
            vec![MEDIA, ("origin", "https://evil.example")],
            StatusCode::UNAUTHORIZED,
            "LOCAL_AUTH_REQUIRED",
        ),
        (
            "/media-models",
            "GET",
            vec![MEDIA, ("x-openh3-runtime-token", "helper")],
            StatusCode::UNAUTHORIZED,
            "LOCAL_AUTH_REQUIRED",
        ),
        (
            "/media/image",
            "POST",
            vec![MEDIA, CSRF[0]],
            StatusCode::FORBIDDEN,
            "CSRF_INVALID",
        ),
        (
            "/media/video/status",
            "GET",
            vec![MEDIA],
            StatusCode::METHOD_NOT_ALLOWED,
            "CLOUD_METHOD_INVALID",
        ),
        (
            "/media-models",
            "GET",
            vec![MEDIA],
            StatusCode::UNAUTHORIZED,
            "CLOUD_AUTH_REQUIRED",
        ),
    ] {
        let out = response(
            &app,
            request(
                method_name,
                path,
                if method_name == "POST" { "{}" } else { "" },
                &headers,
            ),
            status,
        )
        .await;
        assert_eq!(out["code"], code);
    }
    assert!(server.received_requests().await.unwrap().is_empty());
}

#[tokio::test]
async fn empty_or_legacy_catalog_and_wrong_grant_never_submit_or_fetch() {
    let (app, server, _, _) = router(true).await;
    login_app(&app, &server).await;
    // No matching wiremock route returns a plain 404, without an account envelope.
    let empty = response(&app, request("GET", "/media-models", "", &[MEDIA]), StatusCode::OK).await;
    assert_eq!(empty["data"]["models"], json!([]));
    let binding = empty["data"]["binding"].as_str().unwrap();
    for (path, input, status, code) in [
        (
            "/media/image",
            json!({"binding":binding,"model":"img","prompt":"p"}),
            StatusCode::FORBIDDEN,
            "CLOUD_MEDIA_MODEL_UNAVAILABLE",
        ),
        (
            "/media/image",
            json!({"binding":"old","model":"img","prompt":"p"}),
            StatusCode::CONFLICT,
            "CLOUD_CONFLICT",
        ),
        (
            "/media/image",
            json!({"binding":binding,"model":"img","prompt":"p","key":"secret"}),
            StatusCode::BAD_REQUEST,
            "CLOUD_INPUT_INVALID",
        ),
        (
            "/media/video",
            json!({"binding":binding,"model":"vid","prompt":"p","seconds":0}),
            StatusCode::BAD_REQUEST,
            "CLOUD_INPUT_INVALID",
        ),
        (
            "/media/video",
            json!({"binding":binding,"model":"vid","prompt":"p","reference":{"mime_type":"image/png","data":"data:evil"}}),
            StatusCode::BAD_REQUEST,
            "CLOUD_INPUT_INVALID",
        ),
        (
            "/media/video/status",
            json!({"binding":binding,"job_id":"../wallet"}),
            StatusCode::NOT_FOUND,
            "CLOUD_MEDIA_JOB_NOT_FOUND",
        ),
    ] {
        let out = response(&app, request("POST", path, &input.to_string(), &POST_HEADERS), status).await;
        assert_eq!(out["code"], code);
    }
    catalog(&server).await;
    for (model, status, code) in [
        (
            "vid",
            StatusCode::UNPROCESSABLE_ENTITY,
            "CLOUD_MEDIA_CAPABILITY_UNSUPPORTED",
        ),
        ("absent", StatusCode::FORBIDDEN, "CLOUD_MEDIA_MODEL_UNAVAILABLE"),
        ("img", StatusCode::FORBIDDEN, "CLOUD_MEDIA_MODEL_UNAVAILABLE"),
    ] {
        let input = json!({"binding":binding,"model":model,"prompt":"text only"});
        let out = response(
            &app,
            request("POST", "/media/video", &input.to_string(), &POST_HEADERS),
            status,
        )
        .await;
        assert_eq!(out["code"], code);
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
