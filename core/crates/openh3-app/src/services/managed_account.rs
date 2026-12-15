//! Domain adapter, assembled only by AppServices.
use aion_config::compat::OpenAiApiMode;
use openh3_ai_agent::managed::{ManagedCredentialResolver, ManagedCredentials, ManagedModelSelection, ProviderError};
use openh3_system::provider::cloud_account::{CloudAccountError, CloudAccountService};
use std::sync::Arc;
use tokio::sync::watch;

pub(super) struct AccountCredentials(pub Arc<CloudAccountService>);
fn account_error(error: CloudAccountError) -> ProviderError {
    let api = |status, message: &str| ProviderError::Api {
        status,
        message: message.into(),
    };
    match error {
        CloudAccountError::Input => api(400, "Managed account request invalid"),
        CloudAccountError::CatalogUnavailable => api(503, "Managed catalog unavailable"),
        CloudAccountError::ModelUnavailable => api(403, "Managed model unavailable"),
        CloudAccountError::ModelAmbiguous => api(409, "Managed model ambiguous"),
        CloudAccountError::ModelUnsupported => api(422, "Managed model protocol unsupported"),
        CloudAccountError::ModelCapabilityUnsupported => api(422, "Managed model capabilities unsupported"),
        CloudAccountError::Authentication => api(401, "Managed account authentication required"),
        CloudAccountError::Policy => api(403, "Managed model selection unavailable"),
        CloudAccountError::Conflict => api(409, "Managed account binding changed"),
        CloudAccountError::Storage => api(500, "Managed account storage unavailable"),
        CloudAccountError::Transport => api(503, "Managed account gateway temporarily unavailable"),
        CloudAccountError::RateLimited { retry_after } | CloudAccountError::MediaRateLimited { retry_after } => {
            ProviderError::RateLimited {
                retry_after_ms: retry_after.unwrap_or(5).saturating_mul(1000),
                body: None,
            }
        }
        CloudAccountError::Protocol
        | CloudAccountError::Verification
        | CloudAccountError::MediaCatalogMissing
        | CloudAccountError::MediaCatalogV2Unavailable
        | CloudAccountError::MediaInputInvalid
        | CloudAccountError::MediaReferenceCountUnsupported
        | CloudAccountError::MediaReferenceFormatUnsupported
        | CloudAccountError::MediaReferenceTooLarge
        | CloudAccountError::MediaSizeUnsupported
        | CloudAccountError::MediaRatioUnsupported
        | CloudAccountError::MediaDurationUnsupported
        | CloudAccountError::MediaOptionUnsupported
        | CloudAccountError::MediaRuntimeRequired
        | CloudAccountError::MediaScopeMismatch
        | CloudAccountError::MediaAccountChanged
        | CloudAccountError::MediaUpstream
        | CloudAccountError::MediaProtocol
        | CloudAccountError::MediaModelUnavailable
        | CloudAccountError::MediaCapabilityUnsupported
        | CloudAccountError::MediaJobNotFound
        | CloudAccountError::MediaQuota
        | CloudAccountError::TopupConflict
        | CloudAccountError::WalletCapacity
        | CloudAccountError::TopupUnavailable => ProviderError::Parse("Managed account response invalid".into()),
    }
}
#[async_trait::async_trait]
impl ManagedCredentialResolver for AccountCredentials {
    async fn selection(
        &self,
        owner: &str,
        provider: &str,
        model: &str,
        _previous: Option<OpenAiApiMode>,
    ) -> Result<ManagedModelSelection, ProviderError> {
        let selected = self
            .0
            .current_model(owner, provider, model)
            .await
            .map_err(|err| match err {
                CloudAccountError::Policy => ProviderError::Api {
                    status: 403,
                    message: "Managed account access denied".into(),
                },
                other => account_error(other),
            })?;
        let mode = match selected.protocol.as_str() {
            "ChatCompletions" => OpenAiApiMode::ChatCompletions,
            "Responses" => OpenAiApiMode::Responses,
            _ => return Err(account_error(CloudAccountError::ModelUnsupported)),
        };
        Ok(ManagedModelSelection {
            mode,
            supports_tools: selected.supports_tools,
            context_limit: Some(
                selected
                    .context_limit
                    .try_into()
                    .map_err(|_| account_error(CloudAccountError::ModelCapabilityUnsupported))?,
            ),
            max_output_tokens: Some(selected.max_output_tokens),
        })
    }

    async fn authorize_tool(
        &self,
        owner: &str,
        provider: &str,
        model: &str,
        _mode: OpenAiApiMode,
    ) -> Result<bool, ProviderError> {
        self.0
            .authorize_current_tools(owner, provider, model)
            .await
            .map_err(account_error)
    }

    async fn supports_tools(
        &self,
        owner: &str,
        provider: &str,
        model: &str,
        mode: aion_config::compat::OpenAiApiMode,
    ) -> Result<bool, ProviderError> {
        self.0
            .authorize_pinned_model(
                owner,
                provider,
                model,
                match mode {
                    aion_config::compat::OpenAiApiMode::ChatCompletions => "ChatCompletions",
                    aion_config::compat::OpenAiApiMode::Responses => "Responses",
                },
            )
            .await
            .map_err(account_error)
    }
    async fn subscribe(&self, owner: &str, provider: &str) -> Result<watch::Receiver<bool>, ProviderError> {
        self.0.inference_lifetime(owner, provider).await.map_err(account_error)
    }
    async fn binding(
        &self,
        owner: &str,
        provider: &str,
    ) -> Result<openh3_ai_agent::managed::ManagedAccountBinding, ProviderError> {
        let binding = self.0.inference_binding(owner, provider).await.map_err(account_error)?;
        Ok(openh3_ai_agent::managed::ManagedAccountBinding {
            lifetime: binding.lifetime,
            identity: Some(openh3_ai_agent::managed::ManagedAccountIdentity {
                owner: binding.owner,
                issuer: binding.issuer,
                subject: binding.subject,
                provider_id: binding.provider_id,
                generation: binding.generation,
            }),
        })
    }
    async fn resolve(
        &self,
        owner: &str,
        provider: &str,
        model: &str,
        mode: aion_config::compat::OpenAiApiMode,
    ) -> Result<ManagedCredentials, ProviderError> {
        let protocol = match mode {
            aion_config::compat::OpenAiApiMode::ChatCompletions => "ChatCompletions",
            aion_config::compat::OpenAiApiMode::Responses => "Responses",
        };
        let credentials = self
            .0
            .inference_credentials(owner, provider)
            .await
            .map_err(account_error)?;
        let supports_tools = self
            .0
            .authorize_pinned_model(owner, provider, model, protocol)
            .await
            .map_err(account_error)?;
        Ok(
            ManagedCredentials::new(credentials.endpoint().into(), credentials.key().into())
                .with_supports_tools(supports_tools),
        )
    }
}

#[cfg(test)]
#[path = "managed_account_test.rs"]
mod tests;
