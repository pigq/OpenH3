//! Domain adapter, assembled only by AppServices.
use openh3_ai_agent::managed::ManagedInputCapability;
use openh3_ai_agent::managed::{ManagedCredentialResolver, ManagedCredentials, ProviderError};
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
    async fn supports_tools(
        &self,
        owner: &str,
        provider: &str,
        model: &str,
        mode: aion_config::compat::OpenAiApiMode,
    ) -> Result<bool, ProviderError> {
        self.0
            .authorize_model(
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
    async fn supports_input(
        &self,
        owner: &str,
        provider: &str,
        model: &str,
        mode: aion_config::compat::OpenAiApiMode,
        capability: ManagedInputCapability,
    ) -> Result<bool, ProviderError> {
        self.0
            .authorize_input(
                owner,
                provider,
                model,
                match mode {
                    aion_config::compat::OpenAiApiMode::ChatCompletions => "ChatCompletions",
                    aion_config::compat::OpenAiApiMode::Responses => "Responses",
                },
                match capability {
                    ManagedInputCapability::Image => "image",
                    ManagedInputCapability::Audio => "audio",
                    ManagedInputCapability::File => "file",
                    ManagedInputCapability::Video => "video",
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
        self.0
            .authorize_model(owner, provider, model, protocol)
            .await
            .map_err(account_error)?;
        Ok(ManagedCredentials::new(
            credentials.endpoint().into(),
            credentials.key().into(),
        ))
    }
}

#[cfg(test)]
#[path = "managed_account_test.rs"]
mod tests;
