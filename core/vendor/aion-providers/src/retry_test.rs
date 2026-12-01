use super::*;

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicU32, Ordering};

    use super::*;
    use crate::error::ProviderError;

    #[test]
    fn managed_initial_retry_has_one_five_retry_budget_with_jitter() {
        let mut retry = ManagedInitialRetry::new();
        for retry_index in 0..5 {
            let delay = retry.next_delay(None).unwrap();
            let base = Duration::from_millis(500 << retry_index);
            assert!(delay >= base.mul_f64(0.75) && delay <= base);
        }
        assert!(retry.next_delay(None).is_none());
        assert_eq!(retry.attempts(), 6);
    }

    #[test]
    fn managed_retry_after_is_a_minimum_and_cannot_exceed_wait_bounds() {
        let mut retry = ManagedInitialRetry::new();
        assert_eq!(
            retry.next_delay(Some(Duration::from_secs(60))),
            Some(Duration::from_secs(60))
        );
        assert_eq!(
            retry.next_delay(Some(Duration::from_secs(60))),
            Some(Duration::from_secs(60))
        );
        assert!(retry.next_delay(Some(Duration::from_secs(1))).is_none());
        assert!(
            ManagedInitialRetry::new()
                .next_delay(Some(Duration::from_secs(61)))
                .is_none()
        );
    }

    #[tokio::test]
    async fn managed_retry_starts_expire_after_recovery_begins_without_timing_out_healthy_requests() {
        tokio::time::pause();
        let mut retry = ManagedInitialRetry::new();
        // Normal generation may run for arbitrarily long before its first failure.
        tokio::time::advance(Duration::from_secs(1000)).await;
        assert!(retry.next_delay(None).is_some());
        assert!(retry.can_start_retry());
        tokio::time::advance(Duration::from_secs(120)).await;
        assert!(!retry.can_start_retry());
        assert!(retry.next_delay(None).is_none());
    }

    #[test]
    fn managed_retry_after_parses_seconds_dates_and_invalid_values() {
        for (value, expected) in [
            ("3", Some(Duration::from_secs(3))),
            ("0", Some(Duration::ZERO)),
            ("-1", None),
            ("bad-value", None),
            ("18446744073709551616", Some(Duration::MAX)),
        ] {
            let mut headers = HeaderMap::new();
            headers.insert(reqwest::header::RETRY_AFTER, value.parse().unwrap());
            assert_eq!(managed_retry_after(&headers), expected);
        }
        let mut headers = HeaderMap::new();
        headers.insert(
            reqwest::header::RETRY_AFTER,
            "Sun, 06 Nov 1994 08:49:37 GMT".parse().unwrap(),
        );
        assert_eq!(managed_retry_after(&headers), Some(Duration::ZERO));
        let date = (chrono::Utc::now() + chrono::Duration::seconds(10))
            .format("%a, %d %b %Y %H:%M:%S GMT")
            .to_string();
        headers.insert(reqwest::header::RETRY_AFTER, date.parse().unwrap());
        assert!(
            managed_retry_after(&headers)
                .is_some_and(|delay| (Duration::from_secs(8)..=Duration::from_secs(10)).contains(&delay))
        );
    }

    #[test]
    fn managed_tls_certificate_configuration_errors_are_permanent_through_io_wrappers() {
        for error in [
            rustls::Error::InvalidCertificate(rustls::CertificateError::UnknownIssuer),
            rustls::Error::NoCertificatesPresented,
            rustls::Error::BadMaxFragmentSize,
            rustls::Error::UnsupportedNameType,
        ] {
            let error = std::io::Error::other(std::io::Error::new(std::io::ErrorKind::InvalidData, error));
            assert!(has_permanent_tls_error(&error));
        }
        assert!(!has_permanent_tls_error(&std::io::Error::from(
            std::io::ErrorKind::UnexpectedEof
        )));
        assert!(!has_permanent_tls_error(&std::io::Error::from(
            std::io::ErrorKind::ConnectionReset
        )));
    }

    #[tokio::test]
    async fn test_retry_succeeds_first_try() {
        let result = with_retry(2, || async { Ok::<_, ProviderError>(42) }).await;
        assert_eq!(result.unwrap(), 42);
    }

    #[tokio::test]
    async fn test_retry_succeeds_after_failures() {
        // Pause tokio time so sleep calls return immediately
        tokio::time::pause();

        let counter = Arc::new(AtomicU32::new(0));
        let result = with_retry(2, || {
            let counter = Arc::clone(&counter);
            async move {
                let attempt = counter.fetch_add(1, Ordering::SeqCst);
                if attempt < 2 {
                    Err(ProviderError::Connection("timeout".into()))
                } else {
                    Ok(attempt)
                }
            }
        })
        .await;

        assert!(result.is_ok());
        assert_eq!(counter.load(Ordering::SeqCst), 3);
    }

    #[tokio::test]
    async fn test_retry_exhausted() {
        tokio::time::pause();

        let result = with_retry(2, || async {
            Err::<(), _>(ProviderError::Connection("always fails".into()))
        })
        .await;

        assert!(result.is_err());
        assert!(matches!(result.unwrap_err(), ProviderError::Connection(_)));
    }

    #[tokio::test]
    async fn test_retry_non_retryable_error_fails_immediately() {
        let counter = Arc::new(AtomicU32::new(0));
        let result = with_retry(2, || {
            let counter = Arc::clone(&counter);
            async move {
                counter.fetch_add(1, Ordering::SeqCst);
                Err::<(), _>(ProviderError::Api {
                    status: 401,
                    message: "unauthorized".into(),
                })
            }
        })
        .await;

        // Non-retryable errors should fail immediately without retrying
        assert!(result.is_err());
        assert_eq!(counter.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn test_initial_connect_retry_succeeds_after_connection_failures() {
        tokio::time::pause();

        let counter = Arc::new(AtomicU32::new(0));
        let result = with_initial_connect_retry(|| {
            let counter = Arc::clone(&counter);
            async move {
                let attempt = counter.fetch_add(1, Ordering::SeqCst);
                if attempt < 2 {
                    Err(ProviderError::Connection("connection refused".into()))
                } else {
                    Ok(attempt)
                }
            }
        })
        .await;

        assert_eq!(result.unwrap(), 2);
        assert_eq!(counter.load(Ordering::SeqCst), 3);
    }

    #[tokio::test]
    async fn test_initial_connect_retry_does_not_retry_rate_limit() {
        let counter = Arc::new(AtomicU32::new(0));
        let result = with_initial_connect_retry(|| {
            let counter = Arc::clone(&counter);
            async move {
                counter.fetch_add(1, Ordering::SeqCst);
                Err::<(), _>(ProviderError::RateLimited {
                    retry_after_ms: 5000,
                    body: None,
                })
            }
        })
        .await;

        assert!(matches!(
            result.unwrap_err(),
            ProviderError::RateLimited {
                retry_after_ms: 5000,
                body: None,
            }
        ));
        assert_eq!(counter.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn test_initial_http_5xx_retry_succeeds_after_server_errors() {
        tokio::time::pause();

        let counter = Arc::new(AtomicU32::new(0));
        let result = with_initial_http_5xx_retry(|| {
            let counter = Arc::clone(&counter);
            async move {
                let attempt = counter.fetch_add(1, Ordering::SeqCst);
                if attempt < 2 {
                    Err(ProviderError::Api {
                        status: 503,
                        message: "busy".into(),
                    })
                } else {
                    Ok(attempt)
                }
            }
        })
        .await;

        assert_eq!(result.unwrap(), 2);
        assert_eq!(counter.load(Ordering::SeqCst), 3);
    }

    #[tokio::test]
    async fn test_initial_http_5xx_retry_exhausts_after_five_retries() {
        tokio::time::pause();

        let counter = Arc::new(AtomicU32::new(0));
        let result = with_initial_http_5xx_retry(|| {
            let counter = Arc::clone(&counter);
            async move {
                counter.fetch_add(1, Ordering::SeqCst);
                Err::<(), _>(ProviderError::Api {
                    status: 503,
                    message: "still busy".into(),
                })
            }
        })
        .await;

        assert!(matches!(result.unwrap_err(), ProviderError::Api { status: 503, .. }));
        assert_eq!(counter.load(Ordering::SeqCst), 6);
    }

    #[tokio::test]
    async fn test_initial_http_5xx_retry_does_not_retry_4xx() {
        let counter = Arc::new(AtomicU32::new(0));
        let result = with_initial_http_5xx_retry(|| {
            let counter = Arc::clone(&counter);
            async move {
                counter.fetch_add(1, Ordering::SeqCst);
                Err::<(), _>(ProviderError::Api {
                    status: 401,
                    message: "unauthorized".into(),
                })
            }
        })
        .await;

        assert!(matches!(result.unwrap_err(), ProviderError::Api { status: 401, .. }));
        assert_eq!(counter.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn test_initial_http_5xx_retry_does_not_retry_rate_limit() {
        let counter = Arc::new(AtomicU32::new(0));
        let result = with_initial_http_5xx_retry(|| {
            let counter = Arc::clone(&counter);
            async move {
                counter.fetch_add(1, Ordering::SeqCst);
                Err::<(), _>(ProviderError::RateLimited {
                    retry_after_ms: 5000,
                    body: None,
                })
            }
        })
        .await;

        assert!(matches!(
            result.unwrap_err(),
            ProviderError::RateLimited {
                retry_after_ms: 5000,
                body: None,
            }
        ));
        assert_eq!(counter.load(Ordering::SeqCst), 1);
    }

    // --- backoff_sleep tests ---

    #[tokio::test]
    async fn test_backoff_sleep_doubles_duration() {
        tokio::time::pause();

        let next = backoff_sleep(1, Duration::from_secs(1)).await;
        assert_eq!(next, Duration::from_secs(2));

        let next = backoff_sleep(2, Duration::from_secs(4)).await;
        assert_eq!(next, Duration::from_secs(8));
    }

    #[tokio::test]
    async fn test_backoff_sleep_caps_at_max() {
        tokio::time::pause();

        // 10s * 2 = 20s, but MAX_BACKOFF is 15s
        let next = backoff_sleep(1, Duration::from_secs(10)).await;
        assert_eq!(next, Duration::from_secs(15));

        // Already at max
        let next = backoff_sleep(2, Duration::from_secs(15)).await;
        assert_eq!(next, Duration::from_secs(15));
    }
}
