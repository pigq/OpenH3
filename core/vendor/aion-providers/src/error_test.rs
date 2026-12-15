use super::*;

#[test]
fn managed_stream_diagnostic_is_an_exact_allowlist() {
    let prefix = "SSE parse error: Managed provider stream failed stage=streaming kind=gateway";
    let id = "20261214093354123000000aabbccddAb12Cd34";
    assert_eq!(ManagedStreamFailure::parse(prefix).unwrap().request_id, None);
    let with_id = format!("{prefix} request_id={id}");
    assert_eq!(
        ManagedStreamFailure::parse(&with_id),
        Some(ManagedStreamFailure {
            stage: "streaming",
            kind: "gateway",
            request_id: Some(id.to_owned()),
        })
    );
    for invalid in [
        format!("{with_id}\nprivate"),
        format!("{prefix} request_id=private"),
        format!("private{prefix}"),
        prefix.replace("streaming", "private"),
        prefix.replace("gateway", "private"),
    ] {
        assert!(ManagedStreamFailure::parse(&invalid).is_none());
    }
    let history = ProviderError::ManagedHistoryIncompatible.managed();
    assert!(matches!(history, ProviderError::ManagedHistoryIncompatible));
    assert!(!history.is_retryable());
}

#[test]
fn managed_http_rejections_keep_only_the_fixed_gateway_id_at_every_redaction_boundary() {
    let id = "20261214093354123000000aabbccddAb12Cd34";
    for status in [400, 401, 403, 429, 503] {
        for (suffix, safe) in [
            (id.to_string(), true),
            (format!("{id} private"), false),
            ("private".into(), false),
        ] {
            let error = ProviderError::Api {
                status,
                message: format!("{MANAGED_REJECTION}{suffix}"),
            }
            .managed()
            .managed();
            assert_eq!(error.to_string().contains(id), safe, "status {status}");
            assert!(!format!("{error:?}").contains("private"));
        }
    }
}

#[test]
fn managed_redaction_preserves_only_exact_configuration_and_timeout_classifications() {
    for error in [
        ProviderError::Api {
            status: 400,
            message: "Managed transport configuration invalid".into(),
        },
        ProviderError::Connection("Managed transport timeout".into()),
    ] {
        let expected = error.to_string();
        assert_eq!(error.managed().managed().to_string(), expected);
    }
    for (status, message) in [
        (400, "Managed transport configuration invalid: private"),
        (401, "Managed transport configuration invalid"),
        (500, "private upstream response"),
    ] {
        let error = ProviderError::Api {
            status,
            message: message.into(),
        }
        .managed();
        assert!(
            matches!(error, ProviderError::Api { status: actual, message } if actual == status && message == "Managed provider request failed")
        );
    }
}

#[cfg(test)]
mod retryable_tests {
    use super::*;

    // F1-11
    #[test]
    fn test_api_400_not_retryable() {
        assert!(
            !ProviderError::Api {
                status: 400,
                message: "empty name".into(),
            }
            .is_retryable()
        );
        assert!(
            ProviderError::RateLimited {
                retry_after_ms: 1000,
                body: None,
            }
            .is_retryable()
        );
        assert!(ProviderError::Connection("x".into()).is_retryable());
    }
}

#[cfg(test)]
mod json_error_body_tests {
    use super::*;

    #[test]
    fn json_top_level_error_shape_is_normalized() {
        let body_text = r#"{"code":"503","message":"upstream busy"}"#;
        let body = serde_json::from_str(body_text).expect("test body should be valid JSON");
        let error =
            provider_error_from_json_body(&body, body_text.as_bytes()).expect("status 503 should map to an error");

        assert!(matches!(
            error,
            ProviderError::Api { status: 503, message } if message == "upstream busy"
        ));
    }

    #[test]
    fn json_error_uses_http_status_when_provider_code_is_not_http() {
        let body_text = r#"{"error":{"code":1001,"message":"upstream busy"},"status":503}"#;
        let body = serde_json::from_str(body_text).expect("test body should be valid JSON");
        let error =
            provider_error_from_json_body(&body, body_text.as_bytes()).expect("status 503 should map to an error");

        assert!(matches!(
            error,
            ProviderError::Api { status: 503, message } if message == "upstream busy"
        ));
    }

    #[test]
    fn json_without_error_shape_is_not_mapped_to_an_error() {
        let body_text = r#"{"choices":[]}"#;
        let body = serde_json::from_str(body_text).expect("test body should be valid JSON");

        assert!(provider_error_from_json_body(&body, body_text.as_bytes()).is_none());
    }

    #[test]
    fn json_error_without_http_status_is_a_parse_error() {
        let body_text = r#"{"error":{"code":"resource_exhausted","message":"upstream busy"}}"#;
        let body = serde_json::from_str(body_text).expect("test body should be valid JSON");
        let error =
            provider_error_from_json_body(&body, body_text.as_bytes()).expect("explicit error should be surfaced");

        assert!(matches!(
            error,
            ProviderError::Parse(message) if message.contains("without an HTTP status")
        ));
    }

    #[test]
    fn null_error_field_is_not_mapped_to_an_error() {
        // Normal 200 bodies from some gateways carry `"error": null`; they
        // must pass through untouched on both the transport and SSE paths.
        let body_text = r#"{"error":null,"choices":[{"message":{"content":"hi"}}]}"#;
        let body = serde_json::from_str(body_text).expect("test body should be valid JSON");

        assert!(provider_error_from_json_body(&body, body_text.as_bytes()).is_none());
    }

    #[test]
    fn rate_limit_status_maps_to_rate_limited_with_body() {
        let body_text = r#"{"error":{"code":429,"message":"quota exceeded"}}"#;
        let body = serde_json::from_str(body_text).expect("test body should be valid JSON");
        let error =
            provider_error_from_json_body(&body, body_text.as_bytes()).expect("status 429 should map to an error");

        assert!(matches!(
            error,
            ProviderError::RateLimited { body: Some(body), .. } if body == body_text
        ));
    }
}
