use std::collections::hash_map::RandomState;
use std::error::Error;
use std::future::Future;
use std::hash::BuildHasher;
use std::time::Duration;

use reqwest::header::HeaderMap;
use serde_json::Value;

use crate::error::ProviderError;

const MAX_MANAGED_INITIAL_RETRIES: u32 = 5;
const MAX_MANAGED_RETRY_DELAY: Duration = Duration::from_secs(60);
const MAX_MANAGED_RETRY_WAIT: Duration = Duration::from_secs(120);

/// One budget for all failures before a managed response starts streaming.
pub(crate) struct ManagedInitialRetry {
    retries: u32,
    waited: Duration,
    jitter: RandomState,
    recovery_deadline: Option<tokio::time::Instant>,
}

impl ManagedInitialRetry {
    pub(crate) fn new() -> Self {
        Self {
            retries: 0,
            waited: Duration::ZERO,
            jitter: RandomState::new(),
            recovery_deadline: None,
        }
    }

    pub(crate) fn next_delay(&mut self, retry_after: Option<Duration>) -> Option<Duration> {
        if self.retries >= MAX_MANAGED_INITIAL_RETRIES {
            return None;
        }
        let now = tokio::time::Instant::now();
        let deadline = *self.recovery_deadline.get_or_insert(now + MAX_MANAGED_RETRY_WAIT);
        let base_ms = 500u64 << self.retries;
        let jitter = 750 + self.jitter.hash_one(self.retries) % 251;
        let delay = Duration::from_millis(base_ms * jitter / 1000).max(retry_after.unwrap_or_default());
        // A valid server minimum must never be shortened to fit our budget.
        if delay > MAX_MANAGED_RETRY_DELAY || self.waited + delay > MAX_MANAGED_RETRY_WAIT || now + delay > deadline {
            return None;
        }
        self.retries += 1;
        self.waited += delay;
        Some(delay)
    }

    pub(crate) fn attempts(&self) -> u32 {
        self.retries + 1
    }

    pub(crate) fn can_start_retry(&self) -> bool {
        self.recovery_deadline
            .is_some_and(|deadline| tokio::time::Instant::now() < deadline)
    }
}

pub(crate) fn managed_retry_after(headers: &HeaderMap) -> Option<Duration> {
    let value = headers.get(reqwest::header::RETRY_AFTER)?.to_str().ok()?.trim();
    if !value.is_empty() && value.bytes().all(|byte| byte.is_ascii_digit()) {
        return Some(value.parse::<u64>().map(Duration::from_secs).unwrap_or(Duration::MAX));
    }
    chrono::DateTime::parse_from_rfc2822(value)
        .ok()?
        .signed_duration_since(chrono::Utc::now())
        .to_std()
        .ok()
        .or(Some(Duration::ZERO))
}

pub(crate) fn is_retryable_managed_status(status: u16) -> bool {
    matches!(status, 408 | 429 | 500..=599)
}

pub(crate) fn is_retryable_managed_transport_error(error: &reqwest::Error) -> bool {
    !is_managed_transport_configuration_error(error)
        && !error.is_redirect()
        // reqwest labels bytes_stream() network failures as Decode errors too.
        // This helper is used only before any response stream reaches consumers.
        && (error.is_connect() || error.is_timeout() || error.is_request() || error.is_body() || error.is_decode())
}

pub(crate) fn is_managed_transport_configuration_error(error: &reqwest::Error) -> bool {
    error.is_builder() || has_permanent_tls_error(error)
}

fn has_permanent_tls_error(mut error: &(dyn Error + 'static)) -> bool {
    loop {
        if let Some(error) = error.downcast_ref::<rustls::Error>()
            && matches!(
                error,
                rustls::Error::InvalidCertificate(_)
                    | rustls::Error::NoCertificatesPresented
                    | rustls::Error::UnsupportedNameType
                    | rustls::Error::InvalidCertRevocationList(_)
                    | rustls::Error::PeerIncompatible(_)
                    | rustls::Error::NoApplicationProtocol
                    | rustls::Error::BadMaxFragmentSize
                    | rustls::Error::InconsistentKeys(_)
            )
        {
            return true;
        }
        let source = error
            .downcast_ref::<std::io::Error>()
            .and_then(|error| error.get_ref().map(|inner| inner as &(dyn Error + 'static)))
            .or_else(|| error.source());
        match source {
            Some(source) => error = source,
            None => return false,
        }
    }
}

/// Retry a fallible async operation with exponential backoff
pub async fn with_retry<F, Fut, T>(max_retries: u32, f: F) -> Result<T, ProviderError>
where
    F: Fn() -> Fut,
    Fut: Future<Output = Result<T, ProviderError>>,
{
    let mut backoff = Duration::from_secs(1);
    for attempt in 0..=max_retries {
        match f().await {
            Ok(val) => return Ok(val),
            Err(e) if e.is_retryable() && attempt < max_retries => {
                tracing::warn!(attempt = attempt + 1, max_retries, error = %e, "retrying request");
                tokio::time::sleep(backoff).await;
                backoff = (backoff * 2).min(Duration::from_secs(30));
            }
            Err(e) => return Err(e),
        }
    }
    unreachable!()
}

pub const MAX_STREAM_RETRIES: u32 = 2;
pub const MAX_INITIAL_CONNECT_RETRIES: u32 = 2;
const INITIAL_HTTP_5XX_RETRY_BACKOFFS: [Duration; 5] = [
    Duration::from_secs(1),
    Duration::from_secs(5),
    Duration::from_secs(10),
    Duration::from_secs(30),
    Duration::from_secs(60),
];
const MAX_BACKOFF: Duration = Duration::from_secs(15);
const INITIAL_CONNECT_BACKOFF: Duration = Duration::from_millis(300);
const MAX_INITIAL_CONNECT_BACKOFF: Duration = Duration::from_secs(2);

/// Retry initial request failures that occur before an HTTP response exists.
/// HTTP status errors and rate limits are intentionally not retried here.
pub async fn with_initial_connect_retry<F, Fut, T>(f: F) -> Result<T, ProviderError>
where
    F: Fn() -> Fut,
    Fut: Future<Output = Result<T, ProviderError>>,
{
    let mut backoff = INITIAL_CONNECT_BACKOFF;
    for attempt in 0..=MAX_INITIAL_CONNECT_RETRIES {
        match f().await {
            Ok(val) => return Ok(val),
            Err(e) if is_initial_connect_error(&e) && attempt < MAX_INITIAL_CONNECT_RETRIES => {
                tracing::warn!(
                    attempt = attempt + 1,
                    max_retries = MAX_INITIAL_CONNECT_RETRIES,
                    error = %e,
                    "retrying initial provider request after connect failure"
                );
                tokio::time::sleep(backoff).await;
                backoff = (backoff * 2).min(MAX_INITIAL_CONNECT_BACKOFF);
            }
            Err(e) => return Err(e),
        }
    }
    unreachable!()
}

fn is_initial_connect_error(error: &ProviderError) -> bool {
    match error {
        ProviderError::Http(err) => err.is_connect(),
        ProviderError::Connection(_) => true,
        _ => false,
    }
}

/// Retry transient provider-side HTTP failures before stream consumption starts.
pub(crate) async fn with_initial_http_5xx_retry<F, Fut, T>(f: F) -> Result<T, ProviderError>
where
    F: Fn() -> Fut,
    Fut: Future<Output = Result<T, ProviderError>>,
{
    let max_retries = INITIAL_HTTP_5XX_RETRY_BACKOFFS.len();
    for (attempt, backoff) in INITIAL_HTTP_5XX_RETRY_BACKOFFS.iter().enumerate() {
        match f().await {
            Ok(val) => return Ok(val),
            Err(e) => match initial_http_5xx_status(&e) {
                Some(status) => {
                    tracing::warn!(
                        attempt = attempt + 1,
                        max_retries,
                        status,
                        "retrying initial provider request after server error"
                    );
                    tokio::time::sleep(*backoff).await;
                }
                _ => return Err(e),
            },
        }
    }
    f().await
}

fn initial_http_5xx_status(error: &ProviderError) -> Option<u16> {
    match error {
        ProviderError::Api { status, .. } if (500..=599).contains(status) => Some(*status),
        _ => None,
    }
}

/// Send an HTTP request and check status, returning the response on success.
/// Used by provider-specific retry loops to avoid duplicating request logic.
pub async fn send_and_check(
    client: &reqwest::Client,
    url: &str,
    headers: &HeaderMap,
    body: &Value,
) -> Result<reqwest::Response, ProviderError> {
    let response = client
        .post(url)
        .headers(headers.clone())
        .json(body)
        .send()
        .await
        .map_err(|e| ProviderError::Connection(e.to_string()))?;

    let status = response.status();
    if !status.is_success() {
        let body_text = response.text().await.unwrap_or_default();
        return Err(ProviderError::Api {
            status: status.as_u16(),
            message: body_text,
        });
    }

    Ok(response)
}

/// Sleep with exponential backoff and log the retry attempt.
/// Returns the next backoff duration.
pub async fn backoff_sleep(attempt: u32, current_backoff: Duration) -> Duration {
    tracing::warn!(
        attempt,
        max = MAX_STREAM_RETRIES,
        "retrying stream after mid-stream disconnect"
    );
    tokio::time::sleep(current_backoff).await;
    (current_backoff * 2).min(MAX_BACKOFF)
}

#[cfg(test)]
#[path = "retry_test.rs"]
mod retry_test;
