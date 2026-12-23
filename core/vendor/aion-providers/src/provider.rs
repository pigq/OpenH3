use std::env;
use std::sync::Arc;

use async_trait::async_trait;
use tokio::sync::mpsc;

use aion_config::config::{Config, ProviderType};
use aion_types::llm::{LlmEvent, LlmRequest};

use crate::anthropic;
use crate::bedrock;
use crate::error::ProviderError;
use crate::openai;
use crate::vertex;

/// Unified interface for LLM API providers
#[async_trait]
pub trait LlmProvider: Send + Sync {
    /// Account-managed inference must propagate failures without resubmitting
    /// shortened history or falling through to a second provider call.
    fn is_managed(&self) -> bool {
        false
    }

    /// Apply the current model's context policy to the host's baseline.
    /// Invoked at turn binding and child creation, never per streamed event.
    fn configure_compaction(&self, _config: &mut aion_config::compact::CompactConfig) {}

    /// Optional local revalidation immediately before executing tools. A
    /// managed host can withdraw access while a request awaits approval.
    async fn authorize_tool(&self, _requires_images: bool) -> Result<(), ProviderError> {
        Ok(())
    }

    async fn stream(&self, request: &LlmRequest) -> Result<mpsc::Receiver<LlmEvent>, ProviderError>;
}

/// Create a provider from resolved config
pub fn create_provider(config: &Config) -> Arc<dyn LlmProvider> {
    let compat = config.compat.clone();

    match config.provider {
        ProviderType::Anthropic => Arc::new(
            anthropic::AnthropicProvider::new(&config.api_key, &config.base_url, compat)
                .with_cache(config.prompt_caching),
        ),
        ProviderType::OpenAI => Arc::new(openai::OpenAIProvider::new(&config.api_key, &config.base_url, compat)),
        ProviderType::Bedrock => {
            let bc = config.bedrock.clone().unwrap_or_default();
            let region = bc
                .region
                .clone()
                .or_else(|| env::var("AWS_REGION").ok())
                .or_else(|| env::var("AWS_DEFAULT_REGION").ok())
                .unwrap_or_else(|| "us-east-1".to_string());
            let credentials = bedrock::credentials_from_config(&bc);
            Arc::new(bedrock::BedrockProvider::new(
                &region,
                credentials,
                config.prompt_caching,
                compat,
            ))
        }
        ProviderType::Vertex => {
            let vc = config.vertex.clone().unwrap_or_default();
            let project_id = vc.project_id.clone().unwrap_or_default();
            let region = vc.region.clone().unwrap_or_else(|| "us-central1".to_string());
            let auth = vertex::auth_from_config(&vc);
            Arc::new(vertex::VertexProvider::new(
                &project_id,
                &region,
                auth,
                config.prompt_caching,
                compat,
            ))
        }
    }
}

#[cfg(test)]
#[path = "provider_test.rs"]
mod provider_test;
