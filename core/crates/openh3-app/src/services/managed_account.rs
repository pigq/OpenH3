//! Domain adapter, assembled only by AppServices.
use aion_config::compat::OpenAiApiMode;
use openh3_ai_agent::managed::{
    ManagedCredentialResolver, ManagedCredentials, ManagedDispatch, ManagedInputCapability, ManagedModelSelection,
    ProviderError,
};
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

fn selection_error(error: CloudAccountError) -> ProviderError {
    match error {
        CloudAccountError::Policy => ProviderError::Api {
            status: 403,
            message: "Managed account access denied".into(),
        },
        CloudAccountError::Protocol | CloudAccountError::Verification => {
            account_error(CloudAccountError::CatalogUnavailable)
        }
        other => account_error(other),
    }
}

fn checked_selection(selected: openh3_api_types::CloudAccountModel) -> Result<ManagedModelSelection, ProviderError> {
    let mode = match selected.protocol.as_str() {
        "ChatCompletions" => OpenAiApiMode::ChatCompletions,
        "Responses" => OpenAiApiMode::Responses,
        _ => return Err(account_error(CloudAccountError::ModelUnsupported)),
    };
    Ok(ManagedModelSelection {
        mode,
        supports_images: selected
            .input_capabilities
            .iter()
            .any(|capability| capability == "image"),
        supports_tools: selected.supports_tools,
        audio_input: selected.input_capabilities.iter().any(|v| v == "audio"),
        file_input: selected.input_capabilities.iter().any(|v| v == "file"),
        video_input: mode == OpenAiApiMode::Responses && selected.input_capabilities.iter().any(|v| v == "video"),
        supports_reasoning_effort: mode != OpenAiApiMode::ChatCompletions
            || selected.compatibility_version != "native-default-v1",
        context_limit: selected.context_limit,
        max_output_tokens: selected.max_output_tokens,
    })
}

#[async_trait::async_trait]
impl ManagedCredentialResolver for AccountCredentials {
    fn authoritative_catalog(&self) -> bool {
        true
    }

    async fn authorize_retry(
        &self,
        owner: &str,
        provider: &str,
        model: &str,
        selection: ManagedModelSelection,
    ) -> Result<Box<dyn Send + Sync>, ProviderError> {
        let protocol = match selection.mode {
            OpenAiApiMode::ChatCompletions => "ChatCompletions",
            OpenAiApiMode::Responses => "Responses",
        };
        let (pinned, permit) = self
            .0
            .reserve_pinned_model(owner, provider, model, protocol)
            .await
            .map_err(selection_error)?;
        // A retry reuses a projected request. A newly imposed or reduced
        // gateway limit needs a fresh user turn, not a replay of that body.
        let tightened =
            |current: Option<u64>, previous: Option<u64>| current.is_some_and(|n| previous.is_none_or(|old| n < old));
        if tightened(pinned.context_limit, selection.context_limit)
            || tightened(pinned.max_output_tokens, selection.max_output_tokens)
        {
            return Err(account_error(CloudAccountError::ModelCapabilityUnsupported));
        }
        let caps = pinned.capabilities;
        if caps.supports_tools != selection.supports_tools {
            return Err(openh3_ai_agent::managed::tool_capability_error());
        }
        if caps.image_input != selection.supports_images {
            return Err(ProviderError::Api {
                status: 422,
                message: "Managed image input unavailable".into(),
            });
        }
        if (caps.audio_input, caps.file_input, caps.video_input)
            != (selection.audio_input, selection.file_input, selection.video_input)
        {
            return Err(account_error(CloudAccountError::ModelCapabilityUnsupported));
        }
        Ok(Box::new(permit))
    }

    async fn reserve_dispatch(
        &self,
        owner: &str,
        provider: &str,
        model: &str,
        _previous: OpenAiApiMode,
    ) -> Result<Option<ManagedDispatch>, ProviderError> {
        // Never hold a catalog permit while credentials are rotating.
        let credentials = self
            .0
            .inference_credentials(owner, provider)
            .await
            .map_err(account_error)?;
        let (entry, permit) = self
            .0
            .reserve_model(owner, provider, model)
            .await
            .map_err(selection_error)?;
        let selection = checked_selection(entry)?;
        Ok(Some(ManagedDispatch::new(
            selection,
            ManagedCredentials::new(credentials.endpoint().into(), credentials.key().into())
                .with_supports_tools(selection.supports_tools)
                .with_supports_images(selection.supports_images),
            permit,
        )))
    }
    async fn selection(
        &self,
        owner: &str,
        provider: &str,
        model: &str,
        _previous: Option<OpenAiApiMode>,
    ) -> Result<ManagedModelSelection, ProviderError> {
        checked_selection(
            self.0
                .current_model(owner, provider, model)
                .await
                .map_err(selection_error)?,
        )
    }
    async fn authorize_image(&self, owner: &str, provider: &str, model: &str) -> Result<bool, ProviderError> {
        self.0
            .authorize_model_capabilities(owner, provider, model, None)
            .await
            .map(|caps| caps.supports_tools && caps.image_input)
            .map_err(selection_error)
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
        let caps = self
            .0
            .authorize_model_capabilities(owner, provider, model, Some(protocol))
            .await
            .map_err(selection_error)?;
        Ok(
            ManagedCredentials::new(credentials.endpoint().into(), credentials.key().into())
                .with_supports_tools(caps.supports_tools)
                .with_supports_images(caps.image_input),
        )
    }
}

#[cfg(test)]
#[path = "managed_account_test.rs"]
mod tests;
