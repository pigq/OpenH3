use std::sync::Arc;
use std::time::Duration;

use aion_config::compat::{OpenAiApiMode, ProviderCompat};
use aion_types::llm::LlmRequest;
use futures::StreamExt;
use futures::future::BoxFuture;
use reqwest::ResponseBuilderExt;
use reqwest::header::{AUTHORIZATION, CONTENT_TYPE, HeaderMap, HeaderValue};
use serde_json::Value;
use tokio::time::Instant;

use crate::bedrock::BedrockTransportState;
use crate::error::{
    AdmissionReason, MANAGED_REJECTION, ProviderError, gateway_request_id, managed_context_limit,
    provider_error_from_json_body,
};
use crate::openai_responses_projector::OpenAiResponsesProjector;
use crate::projector::{
    AnthropicWireProjector, OpenAiProjector, ResolvedToolWireShape, WireParams, WireProvider,
    classify_tools_wire_shape_mismatch, projection_to_provider_error,
};
use crate::retry::{
    MAX_STREAM_RETRIES, ManagedInitialRetry, is_managed_transport_configuration_error, is_retryable_managed_status,
    is_retryable_managed_transport_error, managed_retry_after,
};
use crate::stream_process::StreamDecoder;
use crate::stream_resume::{RESUME_HEADER, StreamResume};
use crate::stream_runner::RetryPolicy;
use crate::vertex::VertexTransportState;

const MAX_JSON_ERROR_INSPECTION_BYTES: usize = 64 * 1024;
// One clock spans admission, first output, generation and byte-exact reconnects.
// The gateway owns the 300s inference limit. Allow one heartbeat plus 10s for transit.
pub(crate) const MANAGED_REQUEST_LIMIT: Duration = Duration::from_secs(330);

/// Private response marker: never selected by upstream payload or headers.
#[derive(Clone, Copy)]
pub(crate) struct ManagedResponse {
    pub(crate) deadline: Instant,
}

pub(crate) fn managed_request_id(headers: &HeaderMap) -> Option<String> {
    headers
        .get("x-oneapi-request-id")
        .and_then(|v| v.to_str().ok())
        .filter(|id| gateway_request_id(id))
        .map(str::to_owned)
}

#[cfg(test)]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum WireProtocol {
    OpenAiChat,
    OpenAiResponses,
    AnthropicMessages,
}

#[derive(Clone)]
pub(crate) enum ProviderTransport {
    OpenAi(OpenAiTransport),
    Anthropic(AnthropicTransport),
    Vertex(VertexTransport),
    Bedrock(BedrockTransport),
}

type RetryPermit = Box<dyn Send + Sync>;
pub(crate) type ManagedRetryGuard =
    Arc<dyn Fn() -> BoxFuture<'static, Result<RetryPermit, ProviderError>> + Send + Sync>;

#[derive(Clone)]
pub(crate) struct OpenAiTransport {
    client: reqwest::Client,
    api_key: String,
    base_url: String,
    managed: bool,
    pub(crate) retry_guard: Option<ManagedRetryGuard>,
}

#[derive(Clone)]
pub(crate) struct AnthropicTransport {
    client: reqwest::Client,
    api_key: String,
    base_url: String,
    cache_enabled: bool,
}

#[derive(Clone)]
pub(crate) struct VertexTransport {
    pub(crate) inner: VertexTransportState,
}

#[derive(Clone)]
pub(crate) struct BedrockTransport {
    pub(crate) inner: BedrockTransportState,
}

#[derive(Clone, Debug)]
pub(crate) struct ProjectedHttpRequest {
    pub url: String,
    pub headers: HeaderMap,
    pub body: Value,
    pub body_bytes: Option<Vec<u8>>,
    pub tool_wire_shape: ResolvedToolWireShape,
}

impl OpenAiTransport {
    pub(crate) fn new(api_key: &str, base_url: &str) -> Self {
        Self {
            client: reqwest::Client::new(),
            api_key: api_key.to_string(),
            base_url: normalize_openai_base_url(base_url),
            managed: false,
            retry_guard: None,
        }
    }

    pub(crate) fn new_managed(api_key: &str, issuer_root: &str) -> Result<Self, ProviderError> {
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .connect_timeout(Duration::from_secs(15))
            .build()
            .map_err(|_| ProviderError::Api {
                status: 400,
                message: "Managed transport configuration invalid".into(),
            })?;
        Ok(Self {
            client,
            api_key: api_key.to_string(),
            base_url: issuer_root.to_string(),
            managed: true,
            retry_guard: None,
        })
    }

    pub(crate) fn build_projected_request(
        &self,
        body: Value,
        compat: &ProviderCompat,
        tool_wire_shape: ResolvedToolWireShape,
    ) -> Result<ProjectedHttpRequest, ProviderError> {
        let mut headers = HeaderMap::new();
        let bearer = format!("Bearer {}", self.api_key);
        let mut auth = HeaderValue::from_str(&bearer).map_err(|error| {
            if self.managed {
                ProviderError::Api {
                    status: 400,
                    message: "Managed transport configuration invalid".into(),
                }
            } else {
                ProviderError::Connection(format!("Invalid authorization header: {error}"))
            }
        })?;
        if self.managed {
            auth.set_sensitive(true);
        }
        headers.insert(AUTHORIZATION, auth);
        headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
        if self.managed && body.get("stream").and_then(Value::as_bool) == Some(true) {
            headers.insert(RESUME_HEADER, HeaderValue::from_static("1"));
        }

        Ok(ProjectedHttpRequest {
            url: join_base_url_and_api_path(&self.base_url, compat.openai_api_path()),
            headers,
            body,
            body_bytes: None,
            tool_wire_shape,
        })
    }

    pub(crate) async fn send(&self, request: ProjectedHttpRequest) -> Result<reqwest::Response, ProviderError> {
        if self.managed {
            let (builder, shape) = projected_json_request(&self.client, request);
            return send_managed_request(builder, shape, self.retry_guard.as_ref())
                .await
                .map(|mut response| {
                    if let Some(resume) =
                        StreamResume::from_response(&response, &self.client, &self.base_url, &self.api_key)
                    {
                        response.extensions_mut().insert(resume);
                    }
                    response
                });
        }
        send_projected_json_request(&self.client, request).await
    }
}

impl AnthropicTransport {
    pub(crate) fn new(api_key: &str, base_url: &str, cache_enabled: bool) -> Self {
        Self {
            client: reqwest::Client::new(),
            api_key: api_key.to_string(),
            base_url: base_url.to_string(),
            cache_enabled,
        }
    }

    pub(crate) fn build_projected_request(
        &self,
        body: Value,
        tool_wire_shape: ResolvedToolWireShape,
    ) -> Result<ProjectedHttpRequest, ProviderError> {
        let mut headers = HeaderMap::new();
        let api_key = HeaderValue::from_str(&self.api_key)
            .map_err(|error| ProviderError::Connection(format!("Invalid x-api-key header: {error}")))?;
        headers.insert("x-api-key", api_key);
        headers.insert("anthropic-version", HeaderValue::from_static("2023-06-01"));
        headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
        if self.cache_enabled {
            headers.insert("anthropic-beta", HeaderValue::from_static("prompt-caching-2024-07-31"));
        }

        Ok(ProjectedHttpRequest {
            url: format!("{}/v1/messages", self.base_url),
            headers,
            body,
            body_bytes: None,
            tool_wire_shape,
        })
    }

    pub(crate) async fn send(&self, request: ProjectedHttpRequest) -> Result<reqwest::Response, ProviderError> {
        send_projected_json_request(&self.client, request).await
    }
}

impl ProviderTransport {
    pub(crate) fn is_managed(&self) -> bool {
        matches!(self, Self::OpenAi(transport) if transport.managed)
    }

    #[cfg(test)]
    pub(crate) fn wire_protocol(&self, compat: &ProviderCompat) -> WireProtocol {
        match self {
            Self::OpenAi(_) => match compat.openai_api_mode() {
                OpenAiApiMode::ChatCompletions => WireProtocol::OpenAiChat,
                OpenAiApiMode::Responses => WireProtocol::OpenAiResponses,
            },
            Self::Anthropic(_) | Self::Vertex(_) | Self::Bedrock(_) => WireProtocol::AnthropicMessages,
        }
    }

    pub(crate) fn retry_policy(&self) -> RetryPolicy {
        match self {
            Self::OpenAi(transport) if transport.managed => RetryPolicy::managed(),
            Self::OpenAi(_) => RetryPolicy::new(MAX_STREAM_RETRIES, true, true, true),
            Self::Anthropic(_) | Self::Vertex(_) => RetryPolicy::new(MAX_STREAM_RETRIES, false, true, true),
            Self::Bedrock(_) => RetryPolicy::new(0, false, false, true),
        }
    }

    pub(crate) fn decoder(&self, compat: &ProviderCompat) -> StreamDecoder {
        match self {
            Self::OpenAi(_) => match compat.openai_api_mode() {
                OpenAiApiMode::ChatCompletions => StreamDecoder::OpenAiSseLine {
                    auto_tool_id: compat.auto_tool_id(),
                },
                OpenAiApiMode::Responses => StreamDecoder::OpenAiResponsesSse,
            },
            Self::Anthropic(_) | Self::Vertex(_) => StreamDecoder::AnthropicSseBlock,
            Self::Bedrock(_) => StreamDecoder::BedrockAwsEventStream,
        }
    }

    pub(crate) fn project_body(
        &self,
        request: &LlmRequest,
        compat: &ProviderCompat,
    ) -> Result<(Value, ResolvedToolWireShape), ProviderError> {
        match self {
            Self::OpenAi(transport) if transport.managed => crate::projector::project_managed(request, compat),
            Self::OpenAi(_) => match compat.openai_api_mode() {
                OpenAiApiMode::ChatCompletions => {
                    let body = OpenAiProjector::project(request, compat).map_err(projection_to_provider_error)?;
                    Ok((body, OpenAiProjector::resolved_tool_wire_shape(compat)))
                }
                OpenAiApiMode::Responses => {
                    let body =
                        OpenAiResponsesProjector::project(request, compat).map_err(projection_to_provider_error)?;
                    Ok((body, ResolvedToolWireShape::OpenAiFunction))
                }
            },

            Self::Anthropic(transport) => {
                let params = WireParams {
                    provider: WireProvider::Anthropic,
                    anthropic_version: None,
                    include_model_in_body: true,
                    include_stream: true,
                    cache_enabled: transport.cache_enabled,
                    sanitize_schema: false,
                };
                let body =
                    AnthropicWireProjector::project(request, compat, params).map_err(projection_to_provider_error)?;
                Ok((body, AnthropicWireProjector::resolved_tool_wire_shape(compat)))
            }

            Self::Vertex(transport) => {
                let body = AnthropicWireProjector::project(request, compat, transport.inner.wire_params())
                    .map_err(projection_to_provider_error)?;
                Ok((body, AnthropicWireProjector::resolved_tool_wire_shape(compat)))
            }

            Self::Bedrock(transport) => {
                let body = AnthropicWireProjector::project(request, compat, transport.inner.wire_params(compat))
                    .map_err(projection_to_provider_error)?;
                Ok((body, AnthropicWireProjector::resolved_tool_wire_shape(compat)))
            }
        }
    }

    pub(crate) fn build_projected_request(
        &self,
        model: &str,
        body: Value,
        compat: &ProviderCompat,
        tool_wire_shape: ResolvedToolWireShape,
    ) -> Result<ProjectedHttpRequest, ProviderError> {
        match self {
            Self::OpenAi(transport) => transport.build_projected_request(body, compat, tool_wire_shape),
            Self::Anthropic(transport) => transport.build_projected_request(body, tool_wire_shape),
            Self::Vertex(transport) => transport
                .inner
                .build_projected_request(model, body, compat, tool_wire_shape),
            Self::Bedrock(transport) => transport
                .inner
                .build_projected_request(model, body, compat, tool_wire_shape),
        }
    }

    pub(crate) async fn send(&self, request: ProjectedHttpRequest) -> Result<reqwest::Response, ProviderError> {
        match self {
            Self::OpenAi(transport) => transport.send(request).await,
            Self::Anthropic(transport) => transport.send(request).await,
            Self::Vertex(transport) => transport.inner.send(request).await,
            Self::Bedrock(transport) => transport.inner.send(request).await,
        }
    }
}

fn join_base_url_and_api_path(base_url: &str, api_path: &str) -> String {
    let base = base_url.trim_end_matches('/');
    let path = api_path.trim_start_matches('/');
    if path.is_empty() {
        base.to_string()
    } else {
        format!("{base}/{path}")
    }
}

fn normalize_openai_base_url(base_url: &str) -> String {
    let trimmed = base_url.trim_end_matches('/');
    if trimmed.eq_ignore_ascii_case("https://api.openai.com") || trimmed.eq_ignore_ascii_case("http://api.openai.com") {
        return format!("{trimmed}/v1");
    }

    base_url.to_string()
}

fn projected_json_request(
    client: &reqwest::Client,
    request: ProjectedHttpRequest,
) -> (reqwest::RequestBuilder, ResolvedToolWireShape) {
    let ProjectedHttpRequest {
        url,
        headers,
        body,
        body_bytes,
        tool_wire_shape,
    } = request;

    let builder = client.post(&url).headers(headers);
    let builder = match body_bytes {
        Some(bytes) => builder.body(bytes),
        None => builder.json(&body),
    };
    (builder, tool_wire_shape)
}

async fn send_projected_json_request(
    client: &reqwest::Client,
    request: ProjectedHttpRequest,
) -> Result<reqwest::Response, ProviderError> {
    let (builder, tool_wire_shape) = projected_json_request(client, request);
    let response = builder.send().await?;

    let status = response.status();
    if !status.is_success() {
        let body_text = response.text().await.unwrap_or_default();
        return Err(map_common_status(status.as_u16(), body_text, tool_wire_shape));
    }

    if is_json_response(&response) {
        let http_status = status.as_u16();
        return inspect_success_json_response(response, http_status, false).await;
    }

    Ok(response)
}

async fn send_managed_request(
    builder: reqwest::RequestBuilder,
    tool_wire_shape: ResolvedToolWireShape,
    guard: Option<&ManagedRetryGuard>,
) -> Result<reqwest::Response, ProviderError> {
    let deadline = Instant::now() + MANAGED_REQUEST_LIMIT;
    let mut response = tokio::time::timeout_at(
        deadline,
        send_managed_request_with_retry(builder, tool_wire_shape, ManagedInitialRetry::new(), guard),
    )
    .await
    .map_err(|_| map_common_status(408, String::new(), tool_wire_shape).managed())?
    .map_err(|error| match error {
        ManagedSendError::Local(error) => error,
        ManagedSendError::Gateway(error) => error.managed(),
    })?;
    response.extensions_mut().insert(ManagedResponse { deadline });
    Ok(response)
}

/// Each repair removes a different piece of optional provider metadata.
/// Since we never put it back, repeating the same error always stops.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ResponseRepair {
    OmitInclude,
    RemoveEncryptedReasoning,
    PortableHistory,
}

/// Parse retained bytes only after rejection, leaving successful requests untouched.
fn repair_response_request(
    next: reqwest::RequestBuilder,
    error: &Value,
    prior_repair: Option<ResponseRepair>,
) -> Option<(reqwest::RequestBuilder, ResponseRepair)> {
    let (client, request) = next.build_split();
    let request = request.ok()?;
    if !request.url().path().ends_with("/v1/responses") {
        return None;
    }
    let repair = match error.pointer("/error/code")?.as_str()? {
        "unsupported_parameter" if error.pointer("/error/param")?.as_str()? == "include" => ResponseRepair::OmitInclude,
        "invalid_encrypted_content" => ResponseRepair::RemoveEncryptedReasoning,
        // The native gateway redacts upstream details. Never chain a speculative
        // repair onto a prior correction with only this generic signal.
        "native_request_failed" if prior_repair.is_none() => ResponseRepair::PortableHistory,
        _ => return None,
    };
    if prior_repair == Some(repair) {
        return None;
    }
    let mut body: Value = serde_json::from_slice(request.body()?.as_bytes()?).ok()?;
    if body.get("store") != Some(&Value::Bool(false)) {
        return None;
    }
    if repair == ResponseRepair::OmitInclude {
        // Only this literal is synthesized by OpenAiResponsesProjector.
        if body.get("include")? != &serde_json::json!(["reasoning.encrypted_content"]) {
            return None;
        }
        body.as_object_mut()?.remove("include");
    } else {
        repair_history(&mut body, repair)?;
    }
    Some((reqwest::RequestBuilder::from_parts(client, request).json(&body), repair))
}

fn repair_history(body: &mut Value, repair: ResponseRepair) -> Option<()> {
    let items = body.get_mut("input")?.as_array_mut()?;
    if repair == ResponseRepair::PortableHistory && !items.iter().any(|v| v["type"] == "function_call_output") {
        return None;
    }
    let original_len = items.len();
    items.retain(|v| !(v["type"] == "reasoning" && v["encrypted_content"].as_str().is_some_and(|s| !s.is_empty())));
    let mut changed = original_len != items.len();
    if repair == ResponseRepair::RemoveEncryptedReasoning {
        return changed.then_some(());
    }
    for item in items {
        if item["type"] == "function_call"
            && let Some(call) = item.as_object_mut()
        {
            // The provider item ID is opaque. The call_id binds the actual result.
            changed |= call.remove("id").is_some();
            changed |= call.remove("status").is_some();
        }
    }
    changed.then_some(())
}

// A local refusal is terminal, even when its status would normally trigger
// another gateway attempt. Only this private boundary can mark errors local.
enum ManagedSendError {
    Local(ProviderError),
    Gateway(ProviderError),
}

async fn send_managed_request_with_retry(
    mut builder: reqwest::RequestBuilder,
    tool_wire_shape: ResolvedToolWireShape,
    mut retries: ManagedInitialRetry,
    guard: Option<&ManagedRetryGuard>,
) -> Result<reqwest::Response, ManagedSendError> {
    use ManagedSendError::{Gateway, Local};
    let mut retried_gateway_exhaustion = false;
    let mut prior_repair = None;
    loop {
        let next_builder = builder.try_clone();
        let mut request_id = None;
        // Both the repair and transient branches re-enter here after backoff.
        // Keep the local catalog permit only through the first send poll, just
        // like the caller's initial admission. No lock spans network waits.
        let attempt = if retries.attempts() > 1
            && let Some(guard) = guard
        {
            let permit = guard().await.map_err(Local)?;
            if !retries.can_start_retry() {
                return Err(Gateway(map_common_status(408, String::new(), tool_wire_shape)));
            }
            let send = builder.send();
            tokio::pin!(send);
            let started = futures::poll!(&mut send);
            drop(permit);
            match started {
                std::task::Poll::Ready(result) => result,
                std::task::Poll::Pending => send.await,
            }
        } else {
            builder.send().await
        };
        let (mut failure, retry_after, gateway_exhausted) = match attempt {
            Ok(response) => {
                let status = response.status().as_u16();
                let retry_after = managed_retry_after(response.headers());
                request_id = managed_request_id(response.headers());
                if response.status().is_success() {
                    // Header success can still contain a canonical JSON error. Keep its
                    // inspection inside this same budget, before any stream is exposed.
                    if !is_json_response(&response) {
                        return Ok(response);
                    }
                    match inspect_success_json_response(response, status, true).await {
                        Ok(response) => return Ok(response),
                        Err(error) => (error, retry_after, false),
                    }
                } else {
                    let exhausted = matches!(status, 429 | 503)
                        && response
                            .headers()
                            .get("x-openh3-failover")
                            .is_some_and(|value| value == "exhausted");
                    if matches!(status, 400 | 413 | 422) && is_json_response(&response) {
                        let body = read_managed_error_body(response).await;
                        if status == 400
                            && let Some(reason) = body.as_ref().and_then(admission_reason)
                        {
                            return Err(Gateway(ProviderError::ManagedAdmission { reason, request_id }));
                        }
                        let context_limit = body.as_ref().is_some_and(managed_context_limit);
                        // Only repair before a stream is exposed. Charge every corrected
                        // request to the same finite budget as 429 and transient errors.
                        if status == 400
                            && !context_limit
                            && !retried_gateway_exhaustion
                            && let Some(error) = body
                            && let Some(next) = next_builder
                            && let Some((rebuilt, repair)) = repair_response_request(next, &error, prior_repair)
                            && let Some(delay) = retries.next_delay(retry_after)
                        {
                            tracing::info!(
                                attempt = retries.attempts(),
                                gateway_request_id = request_id.as_deref(),
                                ?repair,
                                "retrying corrected managed Responses request"
                            );
                            tokio::time::sleep(delay).await;
                            if !retries.can_start_retry() {
                                return Err(Gateway(map_common_status(408, String::new(), tool_wire_shape)));
                            }
                            prior_repair = Some(repair);
                            builder = rebuilt;
                            continue;
                        }
                        tracing::warn!(
                            gateway_request_id = request_id.as_deref(),
                            status,
                            "managed model request rejected"
                        );
                        let message = request_id
                            .map(|id| format!("{MANAGED_REJECTION}{id}"))
                            .unwrap_or_default();
                        return Err(Gateway(if context_limit {
                            ProviderError::PromptTooLong(message)
                        } else {
                            ProviderError::Api { status, message }
                        }));
                    } else if status == 402 {
                        // Only this exact HTTP/code pair is native account evidence.
                        let body = read_managed_error_body(response).await;
                        if body.is_some_and(|body| {
                            body.pointer("/error/code").and_then(Value::as_str) == Some("native_insufficient_balance")
                        }) {
                            return Err(Gateway(ProviderError::ManagedInsufficientBalance));
                        }
                    }
                    // Ordinary failed response bodies are dropped without waiting for EOF.
                    (
                        map_common_status(status, String::new(), tool_wire_shape),
                        retry_after,
                        exhausted,
                    )
                }
            }
            Err(error) => (ProviderError::Http(error), None, false),
        };
        // Never accept correlation or account error text from an upstream body.
        let diagnostic = request_id.map(|id| format!("{MANAGED_REJECTION}{id}"));
        match &mut failure {
            ProviderError::Api { message, .. } | ProviderError::PromptTooLong(message) => {
                *message = diagnostic.unwrap_or_default()
            }
            ProviderError::RateLimited { body, .. } => *body = diagnostic,
            ProviderError::Http(_) if diagnostic.is_some() => {
                return Err(Gateway(ProviderError::Connection(diagnostic.unwrap_or_default())));
            }
            _ => {}
        }
        let retryable = match &failure {
            ProviderError::Api { status, .. } => is_retryable_managed_status(*status),
            ProviderError::RateLimited { .. } => true,
            ProviderError::Http(error) => is_retryable_managed_transport_error(error),
            _ => false,
        };
        if let ProviderError::RateLimited { retry_after_ms, .. } = &mut failure
            && let Some(delay) = retry_after
        {
            *retry_after_ms = delay.as_millis().try_into().unwrap_or(u64::MAX);
        }
        if let ProviderError::Http(error) = &failure
            && is_managed_transport_configuration_error(error)
        {
            // Preserve a permanent classification after managed error redaction.
            return Err(Gateway(ProviderError::Api {
                status: 400,
                message: "Managed transport configuration invalid".into(),
            }));
        }
        if !retryable || retried_gateway_exhaustion {
            return Err(Gateway(failure));
        }
        let (Some(next_builder), Some(delay)) = (next_builder, retries.next_delay(retry_after)) else {
            return Err(Gateway(failure));
        };
        tracing::info!(
            attempt = retries.attempts(),
            max_attempts = 6,
            status = provider_error_status(&failure),
            delay_ms = delay.as_millis() as u64,
            "retrying managed model request before stream consumption"
        );
        // Inline sleep/send futures are dropped immediately on caller cancellation.
        tokio::time::sleep(delay).await;
        if !retries.can_start_retry() {
            return Err(Gateway(failure));
        }
        retried_gateway_exhaustion = gateway_exhausted;
        builder = next_builder;
    }
}

// Only the authenticated account gateway sets this tuple before forwarding.
// Do not classify free-form errors, successful SSE events or ordinary API responses.
fn admission_reason(body: &Value) -> Option<AdmissionReason> {
    let error = body.get("error")?;
    if error["stage"] != "admission" || error["code"] != "native_invalid_request" {
        return None;
    }
    match error["reason"].as_str()? {
        "history_incompatible" => Some(AdmissionReason::HistoryIncompatible),
        "invalid_input" => Some(AdmissionReason::InvalidInput),
        _ => None,
    }
}

async fn read_managed_error_body(response: reqwest::Response) -> Option<Value> {
    tokio::time::timeout(Duration::from_secs(1), read_bounded_json(response))
        .await
        .ok()
        .flatten()
}

async fn read_bounded_json(mut response: reqwest::Response) -> Option<Value> {
    if response
        .content_length()
        .is_some_and(|bytes| bytes > MAX_JSON_ERROR_INSPECTION_BYTES as u64)
    {
        return None;
    }
    let mut bytes = Vec::new();
    loop {
        match response.chunk().await {
            Ok(Some(chunk)) if bytes.len() + chunk.len() <= MAX_JSON_ERROR_INSPECTION_BYTES => {
                bytes.extend_from_slice(&chunk);
            }
            Ok(None) => break,
            _ => return None,
        }
    }
    serde_json::from_slice(&bytes).ok()
}

fn is_json_response(response: &reqwest::Response) -> bool {
    response
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next())
        .map(str::trim)
        .is_some_and(|media_type| {
            media_type.eq_ignore_ascii_case("application/json") || media_type.to_ascii_lowercase().ends_with("+json")
        })
}

async fn inspect_success_json_response(
    response: reqwest::Response,
    http_status: u16,
    managed: bool,
) -> Result<reqwest::Response, ProviderError> {
    let status = response.status();
    let version = response.version();
    let headers = response.headers().clone();
    let url = response.url().clone();
    let mut stream = response.bytes_stream();
    let mut buffered_chunks = Vec::new();
    let mut buffered_bytes = 0usize;

    while let Some(chunk) = stream.next().await {
        let chunk = chunk?;
        buffered_bytes = buffered_bytes.saturating_add(chunk.len());
        buffered_chunks.push(chunk);

        if buffered_bytes > MAX_JSON_ERROR_INSPECTION_BYTES {
            let prefix = futures::stream::iter(buffered_chunks.into_iter().map(Ok::<_, reqwest::Error>));
            let body = reqwest::Body::wrap_stream(prefix.chain(stream));
            return rebuild_response(status, version, headers, url, body);
        }
    }

    let mut body_bytes = Vec::with_capacity(buffered_bytes);
    for chunk in buffered_chunks {
        body_bytes.extend_from_slice(&chunk);
    }

    if let Ok(body) = serde_json::from_slice::<Value>(&body_bytes) {
        if managed && managed_context_limit(&body) {
            return Err(ProviderError::PromptTooLong(String::new()));
        }
        if let Some(error) = provider_error_from_json_body(&body, &body_bytes) {
            let provider_status = provider_error_status(&error);
            tracing::warn!(
                http_status,
                provider_status,
                "provider returned a JSON error with a successful HTTP status"
            );
            return Err(error);
        }
    }

    rebuild_response(status, version, headers, url, body_bytes)
}

fn rebuild_response<B>(
    status: http::StatusCode,
    version: http::Version,
    headers: HeaderMap,
    url: url::Url,
    body: B,
) -> Result<reqwest::Response, ProviderError>
where
    B: Into<reqwest::Body>,
{
    let mut response = http::Response::builder()
        .status(status)
        .version(version)
        .url(url)
        .body(body)
        .map_err(|error| ProviderError::Connection(format!("Failed to preserve provider response: {error}")))?;
    *response.headers_mut() = headers;
    Ok(reqwest::Response::from(response))
}

fn provider_error_status(error: &ProviderError) -> Option<u16> {
    match error {
        ProviderError::Api { status, .. } => Some(*status),
        ProviderError::RateLimited { .. } => Some(429),
        _ => None,
    }
}

fn map_common_status(status: u16, body_text: String, tool_wire_shape: ResolvedToolWireShape) -> ProviderError {
    if status == 429 {
        return ProviderError::RateLimited {
            retry_after_ms: 5000,
            body: (!body_text.is_empty()).then_some(body_text),
        };
    }

    if let Some(message) = classify_tools_wire_shape_mismatch(status, &body_text, tool_wire_shape) {
        return ProviderError::Api { status, message };
    }

    ProviderError::Api {
        status,
        message: body_text,
    }
}

#[cfg(test)]
#[path = "transport_test.rs"]
mod transport_test;
