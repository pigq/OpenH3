use serde_json::Value;

// New API common.NewRequestId: UTC timestamp (14+9 digits), build prefix and random suffix.
// Keep only this fixed format across both managed redaction boundaries.
pub(crate) fn gateway_request_id(value: &str) -> bool {
    value.len() == 39
        && value.bytes().take(23).all(|b| b.is_ascii_digit())
        && value.bytes().skip(23).all(|b| b.is_ascii_alphanumeric())
}

pub(crate) const MANAGED_REJECTION: &str = "Managed provider request failed, request ID ";
const MANAGED_STREAM: &str = "Managed provider stream failed stage=";

/// Only classify an explicit machine code, never a generic rejection or free-form message.
pub(crate) fn managed_context_limit(body: &Value) -> bool {
    let body = body.get("response").unwrap_or(body);
    let detail = body.get("error").unwrap_or(body);
    ["code", "type"].into_iter().any(|key| {
        matches!(
            detail[key].as_str(),
            Some("context_length_exceeded" | "upstream_context_limit")
        )
    })
}

/// The engine carries stream errors as strings. Only these locally generated
/// fields can be forwarded through the second managed redaction boundary.
#[derive(Debug, Eq, PartialEq)]
pub struct ManagedStreamFailure {
    pub stage: &'static str,
    pub kind: &'static str,
    pub request_id: Option<String>,
}

impl ManagedStreamFailure {
    /// Preserve the managed error classification after a terminal MaxTokens
    /// event, when the engine has already saved the visible partial response.
    pub fn output_limit() -> String {
        Self {
            stage: "streaming",
            kind: "output_limit",
            request_id: None,
        }
        .into_provider_error()
        .to_string()
    }

    pub(crate) fn into_provider_error(self) -> ProviderError {
        let mut detail = format!("{MANAGED_STREAM}{} kind={}", self.stage, self.kind);
        if let Some(id) = self.request_id {
            detail.push_str(" request_id=");
            detail.push_str(&id);
        }
        ProviderError::Parse(detail)
    }

    /// Validate the entire event, including optional gateway correlation.
    pub fn parse(event: &str) -> Option<Self> {
        let detail = event.strip_prefix("SSE parse error: ")?.strip_prefix(MANAGED_STREAM)?;
        let (stage, rest) = detail.split_once(" kind=")?;
        let (kind, request_id) = match rest.split_once(" request_id=") {
            Some((kind, id)) if gateway_request_id(id) => (kind, Some(id.to_owned())),
            Some(_) => return None,
            None => (rest, None),
        };
        Some(Self {
            stage: ["awaiting_output", "streaming"].into_iter().find(|s| *s == stage)?,
            kind: [
                "interrupted",
                "timeout",
                "cancelled",
                "invalid",
                "context_limit",
                "output_limit",
                "rate_limited",
                "gateway",
            ]
            .into_iter()
            .find(|k| *k == kind)?,
            request_id,
        })
    }
}

/// Fixed classifications produced by the account gateway before routing.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum AdmissionReason {
    HistoryIncompatible,
    InvalidInput,
}

#[derive(Debug, thiserror::Error)]
pub enum ProviderError {
    #[error("HTTP error: {0}")]
    Http(#[from] reqwest::Error),
    #[error("API error {status}: {message}")]
    Api { status: u16, message: String },
    /// Fixed native gateway business classification; never contains response text.
    #[error("Cloud account balance is insufficient")]
    ManagedInsufficientBalance,
    #[error("Managed conversation history is incompatible. Resume pending tools or start a new conversation.")]
    ManagedHistoryIncompatible,
    #[error("Account gateway rejected the request before forwarding ({reason:?})")]
    ManagedAdmission {
        reason: AdmissionReason,
        request_id: Option<String>,
    },
    #[error("SSE parse error: {0}")]
    Parse(String),
    // Display intentionally omits `body` — it may contain provider response
    // payload (potentially sensitive) and would leak into logs via
    // `tracing::error!("{err}")`. Consumers that need the body must pattern
    // match on the variant explicitly.
    #[error("Rate limited, retry after {retry_after_ms}ms")]
    RateLimited { retry_after_ms: u64, body: Option<String> },
    #[error("Prompt too long: {0}")]
    PromptTooLong(String),
    #[error("Connection error: {0}")]
    Connection(String),
}

impl ProviderError {
    /// Validated correlation for managed HTTP failures. This method never
    /// extracts an ID from a provider's free-form message or JSON response.
    pub fn managed_request_id(&self) -> Option<&str> {
        let detail = match self {
            Self::ManagedAdmission { request_id, .. } => {
                return request_id.as_deref().filter(|id| gateway_request_id(id));
            }
            Self::Api { message, .. }
            | Self::PromptTooLong(message)
            | Self::Connection(message)
            | Self::RateLimited {
                body: Some(message), ..
            } => message,
            _ => return None,
        };
        detail
            .strip_prefix(MANAGED_REJECTION)
            .filter(|id| gateway_request_id(id))
    }

    /// Remove upstream-controlled text before managed errors leave the seam,
    /// including fields exposed by Debug rather than Display.
    pub(crate) fn managed(self) -> Self {
        match self {
            Self::ManagedInsufficientBalance | Self::ManagedHistoryIncompatible => self,
            Self::ManagedAdmission { reason, request_id } => Self::ManagedAdmission {
                reason,
                request_id: request_id.filter(|id| gateway_request_id(id)),
            },
            Self::Api {
                status: 400,
                ref message,
            } if message == "Managed transport configuration invalid" => self,
            _ if self.managed_request_id().is_some() => self,
            Self::Api { status, .. } => Self::Api {
                status,
                message: "Managed provider request failed".into(),
            },
            Self::RateLimited { retry_after_ms, .. } => Self::RateLimited {
                retry_after_ms,
                body: None,
            },
            Self::Parse(_) => Self::Parse("Managed provider response error".into()),
            Self::PromptTooLong(_) => Self::PromptTooLong("Managed request exceeds provider limit".into()),
            Self::Connection(ref message) if message == "Managed transport timeout" => {
                Self::Connection(message.clone())
            }
            Self::Http(error) if error.is_timeout() => Self::Connection("Managed transport timeout".into()),
            Self::Http(_) | Self::Connection(_) => Self::Connection("Managed transport failure".into()),
        }
    }

    pub fn is_retryable(&self) -> bool {
        matches!(self, ProviderError::RateLimited { .. } | ProviderError::Connection(_))
    }
}

/// Map a provider JSON error payload to a `ProviderError`.
///
/// Covers error bodies delivered with a successful HTTP status: whole-body
/// JSON errors on non-streaming responses and `data: {"error": ...}` frames
/// embedded in SSE streams. Returns `None` when the body does not look like
/// an error payload.
pub(crate) fn provider_error_from_json_body(body: &Value, body_bytes: &[u8]) -> Option<ProviderError> {
    // Some gateways include `"error": null` in perfectly normal responses;
    // treat a null error field the same as an absent one.
    let error_field = body.get("error").filter(|error| !error.is_null());
    let error = error_field.unwrap_or(body);
    let status = [
        error.get("code"),
        error.get("status"),
        body.get("code"),
        body.get("status"),
    ]
    .into_iter()
    .flatten()
    .find_map(json_http_status_code);
    let message = error
        .get("message")
        .and_then(Value::as_str)
        .or_else(|| error.as_str())
        .or_else(|| body.get("message").and_then(Value::as_str))
        .map(str::trim)
        .filter(|message| !message.is_empty())
        .unwrap_or("Provider returned a JSON error response without a message")
        .to_string();

    match status {
        Some(429) => Some(ProviderError::RateLimited {
            retry_after_ms: 5000,
            body: (!body_bytes.is_empty()).then(|| String::from_utf8_lossy(body_bytes).into_owned()),
        }),
        Some(status) => Some(ProviderError::Api { status, message }),
        None if error_field.is_some() => Some(ProviderError::Parse(format!(
            "Provider returned a JSON error response without an HTTP status: {message}"
        ))),
        None => None,
    }
}

pub(crate) fn json_http_status_code(value: &Value) -> Option<u16> {
    value
        .as_u64()
        .and_then(|status| u16::try_from(status).ok())
        .or_else(|| value.as_str().and_then(|status| status.parse().ok()))
        .filter(|status| (400..=599).contains(status))
}

#[cfg(test)]
#[path = "error_test.rs"]
mod error_test;
