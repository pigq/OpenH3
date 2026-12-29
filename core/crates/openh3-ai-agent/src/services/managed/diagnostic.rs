//! Fixed client diagnostics. Nothing from a provider body, tool input, prompt
//! or account credential is allowed into this object.
use crate::{error::AgentError, protocol::send_error::AgentSendError};
use aion_config::compat::OpenAiApiMode;
use aion_providers::{
    ProviderError,
    error::{AdmissionReason, ManagedStreamFailure},
};
use openh3_api_types::{
    AgentErrorCode as Code, AgentErrorOwnership as Owner, AgentErrorResolution, AgentErrorResolutionKind as Action,
    AgentErrorResolutionTarget as Target,
};

#[derive(Clone, Copy)]
struct Failure {
    reason: &'static str,
    stage: &'static str,
    code: Code,
    message: &'static str,
    retryable: bool,
    action: Action,
    target: Option<Target>,
}

impl Failure {
    fn send(
        self,
        model: Option<&str>,
        mode: Option<OpenAiApiMode>,
        request_id: Option<&str>,
        status: Option<u16>,
    ) -> AgentSendError {
        let detail = serde_json::json!({
            "type":"openh3_managed_v1",
            "stage":self.stage,
            "reason":self.reason,
            "time_ms":openh3_common::now_ms(),
            "model":model.filter(|m| safe_model(m)),
            "protocol":mode.map(super::protocol_name),
            "request_id":request_id,
            "status":status,
        })
        .to_string();
        let owner = if self.code == Code::AionuiInternalError {
            Owner::Aionui
        } else {
            Owner::UserLlmProvider
        };
        AgentSendError::new(
            self.message,
            self.code,
            owner,
            Some(detail),
            self.retryable,
            !self.retryable && self.target == Some(Target::Feedback),
            Some(AgentErrorResolution::new(self.action, self.target)),
        )
    }
}

fn safe_model(model: &str) -> bool {
    let lower = model.to_ascii_lowercase();
    (1..=160).contains(&model.len())
        && model
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_./:+-".contains(&c))
        && !lower.contains("bearer")
        && !lower.contains("://")
        && !lower.contains("token:")
        && !lower.split(['/', ':']).any(|part| {
            ["sk-", "eyj", "api-key", "api_key", "apikey", "authorization"]
                .iter()
                .any(|prefix| part.starts_with(prefix))
        })
}

fn classify(error: &ProviderError) -> Failure {
    use Code::*;
    let basic = |reason, stage, code, message, retryable, action, target| Failure {
        reason,
        stage,
        code,
        message,
        retryable,
        action,
        target,
    };
    match error {
        ProviderError::Api { status: 422, message } if message == "Managed image input unavailable" => basic(
            "image_unavailable",
            "binding",
            UserLlmProviderUnsupportedModel,
            "Image input is unavailable for the current managed model.",
            false,
            Action::ChangeModel,
            Some(Target::ProviderSettings),
        ),
        ProviderError::Api { status: 422, message } if message == "Managed image attachment invalid" => basic(
            "image_invalid",
            "projection",
            UserLlmProviderInvalidRequest,
            "The attached image cannot be read within the supported limits.",
            false,
            Action::CheckLocalCommand,
            None,
        ),
        ProviderError::Api { status: 401, message } if message == "Managed account authentication required" => basic(
            "login_required",
            "binding",
            UserLlmProviderAuthFailed,
            "Managed account authentication required",
            false,
            Action::CheckProviderCredentials,
            Some(Target::ProviderSettings),
        ),
        ProviderError::Api { status: 409, message } if message == "Managed account binding changed" => basic(
            "login_required",
            "binding",
            UserLlmProviderAuthFailed,
            "Managed account binding changed",
            false,
            Action::CheckProviderCredentials,
            Some(Target::ProviderSettings),
        ),
        ProviderError::Api { status: 403, message }
            if matches!(
                message.as_str(),
                "Managed model selection unavailable" | "Managed model unavailable"
            ) =>
        {
            basic(
                "model_unavailable",
                "catalog",
                UserLlmProviderModelNotFound,
                "Managed model selection unavailable",
                false,
                Action::ChangeModel,
                Some(Target::ProviderSettings),
            )
        }
        ProviderError::Api { status: 403, .. } => basic(
            "permission_denied",
            "request",
            UserLlmProviderPermissionDenied,
            "The account cannot use this model",
            false,
            Action::ChangeModel,
            Some(Target::ProviderSettings),
        ),
        ProviderError::Api { message, .. } if message == "Managed catalog unavailable" => basic(
            "catalog_unavailable",
            "catalog",
            UserLlmProviderGatewayError,
            "The account model catalog is unavailable",
            true,
            Action::Retry,
            None,
        ),
        ProviderError::Api { message, .. } if message == "Managed model ambiguous" => basic(
            "model_ambiguous",
            "catalog",
            UserLlmProviderConfigError,
            "The account model catalog has an ambiguous entry",
            false,
            Action::SendFeedback,
            Some(Target::Feedback),
        ),
        ProviderError::Api { message, .. } if message == "Managed model protocol unsupported" => basic(
            "protocol_unsupported",
            "catalog",
            UserLlmProviderUnsupportedModel,
            "This account model protocol is unsupported",
            false,
            Action::SendFeedback,
            Some(Target::Feedback),
        ),
        ProviderError::Api { message, .. } if message == "Managed model capabilities unsupported" => basic(
            "capability_unsupported",
            "catalog",
            UserLlmProviderToolCapability,
            "The account model capabilities cannot satisfy this request",
            false,
            Action::ChangeModel,
            Some(Target::ProviderSettings),
        ),
        ProviderError::Parse(message) if message == super::TOOL_CAPABILITY_ERROR => basic(
            "tools_unavailable",
            "binding",
            UserLlmProviderToolCapability,
            super::TOOL_CAPABILITY_ERROR,
            false,
            Action::ChangeModel,
            Some(Target::ProviderSettings),
        ),
        ProviderError::ManagedAdmission {
            reason: AdmissionReason::HistoryIncompatible,
            ..
        } => basic(
            "history_rejected",
            "admission",
            UserLlmProviderInvalidRequest,
            "The account gateway rejected this conversation history before forwarding.",
            false,
            Action::StartNewSession,
            Some(Target::NewConversation),
        ),
        ProviderError::ManagedAdmission {
            reason: AdmissionReason::InvalidInput,
            ..
        } => basic(
            "input_rejected",
            "admission",
            UserLlmProviderInvalidRequest,
            "The account gateway rejected this input before forwarding.",
            false,
            Action::SendFeedback,
            Some(Target::Feedback),
        ),
        ProviderError::ManagedHistoryIncompatible => basic(
            "history_incompatible",
            "projection",
            UserLlmProviderInvalidRequest,
            "This conversation cannot be safely projected to the selected protocol",
            false,
            Action::StartNewSession,
            Some(Target::NewConversation),
        ),
        ProviderError::ManagedInsufficientBalance => basic(
            "balance",
            "request",
            CloudAccountInsufficientBalance,
            "Cloud account balance is insufficient",
            false,
            Action::CheckProviderBilling,
            None,
        ),
        ProviderError::RateLimited { .. } => basic(
            "rate_limited",
            "request",
            UserLlmProviderRateLimited,
            "The account gateway rate limited the request",
            true,
            Action::Retry,
            None,
        ),
        ProviderError::Api { status: 401, .. } => basic(
            "permission_denied",
            "request",
            UserLlmProviderPermissionDenied,
            "The account gateway could not authorize this request",
            false,
            Action::SendFeedback,
            Some(Target::Feedback),
        ),
        ProviderError::Api { status: 408 | 504, .. } => basic(
            "timeout",
            "request",
            UserLlmProviderTimeout,
            "The account gateway request timed out",
            true,
            Action::Retry,
            None,
        ),
        ProviderError::Api { status: 500, message } if message == "Managed account storage unavailable" => basic(
            "storage",
            "binding",
            AionuiInternalError,
            "Managed account storage unavailable",
            false,
            Action::SendFeedback,
            Some(Target::Feedback),
        ),
        ProviderError::Api { status: 500..=599, .. } => basic(
            "gateway",
            "request",
            UserLlmProviderGatewayError,
            "The account gateway is temporarily unavailable",
            true,
            Action::Retry,
            None,
        ),
        ProviderError::Api { status: 400..=499, .. } => basic(
            "invalid",
            "request",
            UserLlmProviderInvalidRequest,
            "The account gateway rejected the request",
            false,
            Action::SendFeedback,
            Some(Target::Feedback),
        ),
        ProviderError::Connection(message) if message == "Managed account invocation cancelled" => basic(
            "cancelled",
            "binding",
            UserLlmProviderAuthFailed,
            "Managed account binding changed",
            false,
            Action::CheckProviderCredentials,
            Some(Target::ProviderSettings),
        ),
        ProviderError::Http(_) | ProviderError::Connection(_) => basic(
            "network",
            "request",
            UserLlmProviderNetworkError,
            "The account gateway could not be reached",
            true,
            Action::Retry,
            None,
        ),
        ProviderError::PromptTooLong(_) => basic(
            "context_limit",
            "projection",
            UserLlmProviderContextTooLarge,
            "The request exceeds the model context limit",
            false,
            Action::ReduceContext,
            None,
        ),
        _ => basic(
            "invalid",
            "projection",
            UserLlmProviderConfigError,
            "Managed account response invalid",
            false,
            Action::SendFeedback,
            Some(Target::Feedback),
        ),
    }
}

fn diagnostic_status(error: &ProviderError) -> Option<u16> {
    match error {
        ProviderError::Api { status, .. } if (100..=599).contains(status) => Some(*status),
        ProviderError::RateLimited { .. } => Some(429),
        ProviderError::ManagedInsufficientBalance => Some(402),
        ProviderError::ManagedAdmission { .. } => Some(400),
        _ => None,
    }
}

/// Only the managed host invokes this path. The original credentials and raw
/// provider details are discarded here, before factory or history logging.
pub(crate) fn binding_error(error: ProviderError, model: &str, mode: Option<OpenAiApiMode>) -> AgentError {
    let mut failure = classify(&error);
    if failure.stage == "request" {
        failure.stage = "binding";
    }
    let status = diagnostic_status(&error);
    AgentError::Managed(failure.send(Some(model), mode, error.managed_request_id(), status))
}

pub(crate) fn provider_error(error: &ProviderError, model: &str, mode: OpenAiApiMode) -> AgentSendError {
    let status = diagnostic_status(error);
    classify(error).send(Some(model), Some(mode), error.managed_request_id(), status)
}

pub(crate) fn stream_error(message: &str, model: &str, mode: OpenAiApiMode) -> AgentSendError {
    let parsed = ManagedStreamFailure::parse(message);
    let stage = parsed.as_ref().map_or("streaming", |p| p.stage);
    let reason = parsed.as_ref().map_or("interrupted", |p| p.kind);
    if matches!(reason, "context_limit" | "output_limit") {
        return Failure {
            reason,
            stage,
            code: Code::UserLlmProviderContextTooLarge,
            message: if reason == "output_limit" {
                "The model reached its output limit"
            } else {
                "The request exceeds the model context limit"
            },
            retryable: false,
            action: Action::ReduceContext,
            target: None,
        }
        .send(
            Some(model),
            Some(mode),
            parsed.as_ref().and_then(|p| p.request_id.as_deref()),
            None,
        );
    }
    let (code, text) = match reason {
        "timeout" => (Code::UserLlmProviderTimeout, "The account response timed out"),
        "rate_limited" => (
            Code::UserLlmProviderRateLimited,
            "The account gateway rate limited the response",
        ),
        "gateway" => (
            Code::UserLlmProviderGatewayError,
            "The account gateway interrupted the response",
        ),
        "invalid" => (
            Code::UserAgentProtocolParseError,
            "The account response could not be parsed",
        ),
        "cancelled" => (Code::AionuiStreamBroken, "The account response was cancelled"),
        _ => (Code::AionuiStreamBroken, "The account response was interrupted"),
    };
    Failure {
        reason,
        stage,
        code,
        message: text,
        retryable: false,
        action: Action::SendFeedback,
        target: Some(Target::Feedback),
    }
    .send(
        Some(model),
        Some(mode),
        parsed.as_ref().and_then(|p| p.request_id.as_deref()),
        None,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;
    fn details(error: AgentSendError) -> Value {
        let raw = error.stream_error().detail.as_deref().unwrap();
        assert!(!raw.contains("SECRET"), "{raw}");
        assert!(raw.len() < 1000);
        let value: Value = serde_json::from_str(raw).unwrap();
        assert_eq!(value["type"], "openh3_managed_v1");
        assert!(value["time_ms"].as_i64().unwrap() > 0);
        value
    }

    #[test]
    fn admission_failures_have_safe_request_ids_and_no_resubmit() {
        use aion_providers::error::AdmissionReason;
        let id = "20261215060507123456789abcdefghijklmnop";
        for (reason, expected) in [
            (AdmissionReason::HistoryIncompatible, "history_rejected"),
            (AdmissionReason::InvalidInput, "input_rejected"),
        ] {
            let error = ProviderError::ManagedAdmission {
                reason,
                request_id: Some(id.to_owned()),
            };
            let send = provider_error(&error, "verified", OpenAiApiMode::Responses);
            assert_eq!(send.stream_error().retryable, Some(false));
            assert_eq!(send.stream_error().code, Some(Code::UserLlmProviderInvalidRequest));
            let data = details(send);
            assert_eq!(data["stage"], "admission");
            assert_eq!(data["reason"], expected);
            assert_eq!(data["status"], 400);
            assert_eq!(data["request_id"], id);
            assert_eq!(data.as_object().unwrap().len(), 8);
        }
    }

    #[test]
    fn managed_diagnostics_discard_supplier_payloads_and_secret_shaped_model_ids() {
        for error in [
            ProviderError::Api {
                status: 401,
                message: "SECRET upstream invalid key".into(),
            },
            ProviderError::Api {
                status: 503,
                message: "SECRET upstream quota and Authorization".into(),
            },
            ProviderError::RateLimited {
                retry_after_ms: 1000,
                body: Some("SECRET".into()),
            },
            ProviderError::Parse("SECRET reasoning".into()),
            ProviderError::Connection("SECRET endpoint and password".into()),
            ProviderError::ManagedHistoryIncompatible,
        ] {
            let data = details(provider_error(&error, "catalog/model+1", OpenAiApiMode::Responses));
            assert_eq!(data["model"], "catalog/model+1");
            assert_eq!(data["protocol"], "responses");
            assert!(data["request_id"].is_null());
            if matches!(error, ProviderError::Api { status: 401, .. }) {
                assert_eq!(
                    data["reason"], "permission_denied",
                    "supplier errors cannot demand local login"
                );
            }
        }
        for model in [
            "x/SK-SECRET",
            "authorization:SECRET",
            "api_key:SECRET",
            "https://SECRET",
            "sk-SECRET",
            "eyJSECRET",
            "BearerSECRET",
            "SECRET token\r\n",
            "http://SECRET:password@host",
        ] {
            assert!(
                details(provider_error(
                    &ProviderError::ManagedHistoryIncompatible,
                    model,
                    OpenAiApiMode::ChatCompletions
                ))["model"]
                    .is_null()
            );
        }
        let id = "20261215060507123456789abcdefghijklmnop";
        let error = ProviderError::Api {
            status: 400,
            message: format!("Managed provider request failed, request ID {id}"),
        };
        assert_eq!(
            details(provider_error(&error, "verified", OpenAiApiMode::Responses))["request_id"],
            id
        );
        let invalid = ProviderError::Api {
            status: 900,
            message: "SECRET".into(),
        };
        assert!(details(provider_error(&invalid, "verified", OpenAiApiMode::Responses))["status"].is_null());
    }

    #[test]
    fn managed_catalog_and_history_failures_keep_fixed_causes_through_factory() {
        for (code, message, reason) in [
            (401, "Managed account authentication required", "login_required"),
            (403, "Managed model unavailable", "model_unavailable"),
            (403, "Managed account access denied", "permission_denied"),
            (503, "Managed catalog unavailable", "catalog_unavailable"),
            (409, "Managed model ambiguous", "model_ambiguous"),
            (422, "Managed model protocol unsupported", "protocol_unsupported"),
            (422, "Managed model capabilities unsupported", "capability_unsupported"),
        ] {
            let error = binding_error(
                ProviderError::Api {
                    status: code,
                    message: message.into(),
                },
                "verified",
                None,
            );
            let data = details(AgentSendError::from_agent_error(error));
            assert_eq!(data["reason"], reason);
            assert!(data["protocol"].is_null());
        }
    }

    #[test]
    fn managed_stream_diagnostics_are_explicitly_non_resubmittable() {
        let id = "20261215060507123456789abcdefghijklmnop";
        for phase in ["awaiting_output", "streaming"] {
            let raw =
                format!("SSE parse error: Managed provider stream failed stage={phase} kind=gateway request_id={id}");
            let error = stream_error(&raw, "verified", OpenAiApiMode::Responses);
            assert_eq!(error.stream_error().retryable, Some(false));
            let data = details(error);
            assert_eq!(data["stage"], phase);
            assert_eq!(data["reason"], "gateway");
            assert_eq!(data["request_id"], id);
        }
        let data = details(stream_error(
            "SECRET upstream failure",
            "verified",
            OpenAiApiMode::Responses,
        ));
        assert_eq!(data["reason"], "interrupted");
        assert!(data["request_id"].is_null());
    }
}
