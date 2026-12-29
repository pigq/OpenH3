use super::{
    CloudAccountError as Error, Result,
    wire::{Catalog, Envelope},
};
use reqwest::{Client, Method, RequestBuilder, Response, Url};
use serde::{Serialize, de::DeserializeOwned};
use std::time::{Duration, SystemTime};

/// Trusted application configuration only. Never deserialize from a request.
#[derive(Clone, Default)]
pub struct CloudAccountConfig {
    pub enabled: bool,
    pub endpoint: Option<String>,
    /// Explicit developer/test opt-in; production must leave this false.
    pub allow_insecure_loopback: bool,
}
pub(super) struct Gateway {
    client: Client,
    endpoint: Url,
}

/// Billable v2 bodies have already been encoded and size-checked before dispatch.
pub(super) enum MediaRequest<'a> {
    Get,
    Json(&'a serde_json::Value),
    V2(Vec<u8>),
}

impl Gateway {
    pub fn new(config: &CloudAccountConfig) -> Result<Option<Self>> {
        let Some(endpoint) = &config.endpoint else {
            return Ok(None);
        };
        let mut endpoint = Url::parse(endpoint).map_err(|_| Error::Policy)?;
        let loopback = matches!(endpoint.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
        if (endpoint.scheme() != "https"
            && !(config.allow_insecure_loopback && loopback && endpoint.scheme() == "http"))
            || !endpoint.username().is_empty()
            || endpoint.password().is_some()
            || endpoint.query().is_some()
            || endpoint.fragment().is_some()
        {
            return Err(Error::Policy);
        }
        // Account routes are relative to this trusted base, including its prefix.
        if !endpoint.path().ends_with('/') {
            endpoint.path_segments_mut().map_err(|_| Error::Policy)?.push("");
        }
        let client = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .connect_timeout(Duration::from_secs(5))
            .timeout(Duration::from_secs(20))
            .user_agent("OpenH3 Desktop")
            .build()
            .map_err(|_| Error::Transport)?;
        Ok(Some(Self { client, endpoint }))
    }
    pub fn issuer(&self) -> &str {
        self.endpoint.as_str()
    }
    fn request(&self, method: Method, path: &str, bearer: Option<&str>) -> Result<RequestBuilder> {
        let url = self
            .endpoint
            .join(&format!("api/openh3/{path}"))
            .map_err(|_| Error::Protocol)?;
        let mut request = self.client.request(method, url);
        if let Some(bearer) = bearer {
            request = request.bearer_auth(bearer);
        }
        Ok(request)
    }

    /// Keep the acknowledgment with the response it applies to, never on the shared client.
    pub async fn catalog(&self, bearer: &str, negotiate_limits: bool) -> Result<(Catalog, bool)> {
        const LIMITS_HEADER: &str = "X-OpenH3-Client-Limits";
        let mut request = self
            .request(Method::GET, "models", Some(bearer))?
            .header("X-OpenH3-Media-Input", "1")
            .header("X-OpenH3-Image-Input", "1");
        if negotiate_limits {
            request = request.header(LIMITS_HEADER, "1");
        }
        let response = request.send().await.map_err(|_| Error::Transport)?;
        let echoed = response.headers().get(LIMITS_HEADER).is_some_and(|v| v == "1");
        let catalog = Self::decode("models", response).await?;
        if echoed && !negotiate_limits {
            return Err(Error::Protocol);
        }
        Ok((catalog, echoed))
    }

    async fn decode<T: DeserializeOwned>(path: &str, response: Response) -> Result<T> {
        let status = response.status().as_u16();
        // Older gateways may respond with the SPA's HTML fallback.
        if path == "media-models"
            && (matches!(status, 404 | 405)
                || (status == 200
                    && response
                        .headers()
                        .get("content-type")
                        .and_then(|h| h.to_str().ok())
                        .is_some_and(|h| h.split(';').next() == Some("text/html"))))
        {
            return Err(Error::MediaCatalogMissing);
        }
        if path == "media-models/v2" {
            if matches!(status, 404 | 405) {
                return Err(Error::MediaCatalogV2Unavailable);
            }
            if status == 200
                && response
                    .headers()
                    .get("content-type")
                    .and_then(|header| header.to_str().ok())
                    .is_some_and(|header| {
                        header
                            .split(';')
                            .next()
                            .is_some_and(|mime| mime.trim().eq_ignore_ascii_case("text/html"))
                    })
            {
                let bytes = bounded_bytes(response, 65536).await?;
                return Err(if legacy_media_spa(&bytes) {
                    Error::MediaCatalogV2Unavailable
                } else {
                    Error::Protocol
                });
            }
        }
        let retry_after = response
            .headers()
            .get("retry-after")
            .and_then(|v| v.to_str().ok())
            .and_then(retry_after_seconds);
        // A proxy outage may return HTML, plain text or an empty body. Status
        // alone establishes transience, never native authentication failure.
        if status == 429 {
            return Err(Error::RateLimited { retry_after });
        }
        if status == 408 || (500..=599).contains(&status) {
            // Preserve the existing top-up availability contract; only its
            // named native response identifies that business condition.
            if status == 503 && path.starts_with("topup/") {
                let bytes = bounded_bytes(response, 65536).await?;
                if let Ok(envelope) = serde_json::from_slice::<Envelope<serde_json::Value>>(&bytes)
                    && !envelope.success
                    && envelope.code == "temporarily_unavailable"
                {
                    return Err(Error::TopupUnavailable);
                }
            }
            return Err(Error::Transport);
        }
        // Finite practical success limits, not a promise to fit every admin
        // configuration. Credentials and all error bodies remain at 64 KiB.
        let limit = if status == 200 {
            match path {
                "models" => 8 * 1024 * 1024,
                "media-models" | "media-models/v2" => 8 * 1024 * 1024,
                "wallet" => 512 * 1024,
                "usage" => 2 * 1024 * 1024,
                "topup/options" | "topup/orders" => 128 * 1024,
                _ => 65536,
            }
        } else {
            65536
        };
        let bytes = bounded_bytes(response, limit).await?;
        if status != 200 {
            let envelope: Envelope<serde_json::Value> = serde_json::from_slice(&bytes).map_err(|_| Error::Protocol)?;
            if envelope.success {
                return Err(Error::Protocol);
            }
            return Err(match (status, envelope.code.as_str()) {
                (401, "authentication_failed") => Error::Authentication,
                (401, "verification_failed" | "registration_failed") => Error::Verification,
                (400, "invalid_request" | "invalid_password_transport") => Error::Input,
                (403 | 404, _) => Error::Policy,
                (409, "quote_or_idempotency_conflict") => Error::TopupConflict,
                (409, "wallet_capacity_exceeded") => Error::WalletCapacity,
                (409, "refresh_conflict") => Error::Conflict,
                _ => Error::Protocol,
            });
        }
        let envelope: Envelope<T> = serde_json::from_slice(&bytes).map_err(|_| Error::Protocol)?;
        if !envelope.success || envelope.code != "ok" || envelope.message != "ok" {
            return Err(Error::Protocol);
        }
        envelope.data.ok_or(Error::Protocol)
    }
    pub async fn get<T: DeserializeOwned>(&self, path: &str, bearer: Option<&str>) -> Result<T> {
        let request = self.request(Method::GET, path, bearer)?;
        Self::decode(path, request.send().await.map_err(|_| Error::Transport)?).await
    }
    pub async fn post<T: DeserializeOwned>(
        &self,
        path: &str,
        body: &impl Serialize,
        bearer: Option<&str>,
    ) -> Result<T> {
        let request = self.request(Method::POST, path, bearer)?.json(body);
        Self::decode(path, request.send().await.map_err(|_| Error::Transport)?).await
    }

    /// Inference uses the device key and a fixed route on the configured issuer.
    /// Neither redirects nor transport retries are permitted on billable requests.
    pub(super) async fn media_call(
        &self,
        path: &str,
        key: &str,
        body: MediaRequest<'_>,
        limit: usize,
    ) -> Result<Vec<u8>> {
        let url = self.endpoint.join(path).map_err(|_| Error::Protocol)?;
        let read = matches!(body, MediaRequest::Get);
        let v2 = matches!(body, MediaRequest::V2(_));
        let request = match body {
            MediaRequest::Json(value) => self.client.post(url).json(value),
            MediaRequest::V2(bytes) => self
                .client
                .post(url)
                .header(reqwest::header::CONTENT_TYPE, "application/json")
                .body(bytes),
            MediaRequest::Get => self.client.get(url),
        };
        let response = request
            .bearer_auth(key)
            .timeout(Duration::from_secs(240))
            .send()
            .await
            .map_err(|_| Error::Transport)?;
        if !response.status().is_success() {
            let status = response.status().as_u16();
            let retry_after = response
                .headers()
                .get("retry-after")
                .and_then(|value| value.to_str().ok())
                .and_then(retry_after_seconds);
            let error = if v2 || status == 402 {
                let bytes = bounded_bytes(response, 65536).await?;
                serde_json::from_slice::<serde_json::Value>(&bytes).ok()
            } else {
                None
            };
            let code = error
                .as_ref()
                .and_then(|value| value.pointer("/error/code"))
                .and_then(|value| value.as_str());
            if v2 && let Some(error) = code.and_then(|code| v2_media_error(status, code, retry_after)) {
                return Err(error);
            }
            return Err(match status {
                400 | 413 | 422 => Error::Input,
                401 => Error::Authentication,
                402 => {
                    // Only the configured gateway's local wallet classification
                    // identifies a shortfall. Supplier payment errors are redacted.
                    if code == Some("native_insufficient_balance") {
                        Error::MediaQuota
                    } else {
                        Error::Policy
                    }
                }
                403 => Error::Policy,
                404 if read => Error::MediaJobNotFound,
                404 => Error::Policy,
                429 => Error::RateLimited { retry_after: None },
                408 => Error::Transport,
                500..=599 => Error::Transport,
                _ => Error::Protocol,
            });
        }
        bounded_bytes(response, limit).await
    }
}

/// The legacy dashboard shell has an empty root mount (gateway web/index.html).
/// Unknown HTML, sign-in forms and password pages are not proof that v2 is absent.
fn legacy_media_spa(bytes: &[u8]) -> bool {
    let Ok(html) = std::str::from_utf8(bytes) else {
        return false;
    };
    let html = html.to_ascii_lowercase();
    if !html.contains("<html") || html.contains("<form") || html.contains("password") {
        return false;
    }
    html.split("<div").skip(1).any(|element| {
        element.split_once('>').is_some_and(|(attributes, body)| {
            attributes
                .split_ascii_whitespace()
                .any(|attribute| matches!(attribute, "id=\"root\"" | "id='root'"))
                && body.trim_start().starts_with("</div>")
        })
    })
}

/// Only these protocol constants can cross the boundary; remote messages and arbitrary codes never do.
fn v2_media_error(status: u16, code: &str, retry_after: Option<u64>) -> Option<Error> {
    Some(match (status, code) {
        (403 | 404, "CLOUD_MEDIA_MODEL_UNAVAILABLE") => Error::MediaModelUnavailable,
        (422, "CLOUD_MEDIA_CAPABILITY_UNSUPPORTED") => Error::MediaCapabilityUnsupported,
        (400, "CLOUD_MEDIA_INPUT_INVALID") => Error::MediaInputInvalid,
        (422, "CLOUD_MEDIA_REFERENCE_COUNT_UNSUPPORTED") => Error::MediaReferenceCountUnsupported,
        (415 | 422, "CLOUD_MEDIA_REFERENCE_FORMAT_UNSUPPORTED") => Error::MediaReferenceFormatUnsupported,
        (413, "CLOUD_MEDIA_REFERENCE_TOO_LARGE") => Error::MediaReferenceTooLarge,
        (422, "CLOUD_MEDIA_SIZE_UNSUPPORTED") => Error::MediaSizeUnsupported,
        (422, "CLOUD_MEDIA_RATIO_UNSUPPORTED") => Error::MediaRatioUnsupported,
        (422, "CLOUD_MEDIA_DURATION_UNSUPPORTED") => Error::MediaDurationUnsupported,
        (422, "CLOUD_MEDIA_OPTION_UNSUPPORTED") => Error::MediaOptionUnsupported,
        (400, "CLOUD_MEDIA_RUNTIME_REQUIRED") => Error::MediaRuntimeRequired,
        (403, "CLOUD_MEDIA_SCOPE_MISMATCH") => Error::MediaScopeMismatch,
        (403, "CLOUD_MEDIA_ACCOUNT_CHANGED") => Error::MediaAccountChanged,
        (402, "CLOUD_MEDIA_QUOTA") => Error::MediaQuota,
        (429, "CLOUD_MEDIA_RATE_LIMITED") => Error::MediaRateLimited { retry_after },
        (502 | 503, "CLOUD_MEDIA_UPSTREAM") => Error::MediaUpstream,
        (502 | 503, "CLOUD_MEDIA_PROTOCOL") => Error::MediaProtocol,
        _ => return None,
    })
}

fn retry_after_seconds(value: &str) -> Option<u64> {
    value
        .parse::<u64>()
        .ok()
        .or_else(|| {
            httpdate::parse_http_date(value).ok().map(|date| {
                let delay = date.duration_since(SystemTime::now()).unwrap_or_default();
                delay.as_secs().saturating_add(u64::from(delay.subsec_nanos() != 0))
            })
        })
        .map(|seconds| seconds.min(86400))
}

async fn bounded_bytes(mut response: reqwest::Response, limit: usize) -> Result<Vec<u8>> {
    if response.content_length().is_some_and(|n| n > limit as u64) {
        return Err(Error::Protocol);
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| Error::Transport)? {
        if chunk.len() > limit - bytes.len() {
            return Err(Error::Protocol);
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}
