use super::validation::*;
use super::*;
use openh3_db::{CloudAccountModelAdmission, CloudAccountModelCapabilities, SaveCloudCatalog};

impl Stored {
    fn catalog<'a>(&'a self, models: &'a [CloudAccountModelAdmission]) -> SaveCloudCatalog<'a> {
        SaveCloudCatalog {
            owner: &self.owner,
            issuer: &self.issuer,
            generation: self.generation,
            subject: &self.account.id,
            provider_id: &self.provider_id,
            models,
        }
    }
}
impl CloudAccountService {
    pub async fn wallet(&self, owner: &str) -> Result<CloudAccountWalletResponse> {
        let s = self.connected(owner).await?;
        let response = self
            .gateway()?
            .get::<Wallet>("wallet", Some(&s.credentials.access_token))
            .await;
        let wallet = self.invalidate_auth(&s, response).await?.0;
        validate_wallet(&wallet)?;
        self.check_generation(owner, s.generation).await?;
        Ok(wallet)
    }
    pub async fn usage(&self, owner: &str, query: CloudAccountUsageQuery) -> Result<CloudAccountUsageResponse> {
        if !(1..=1_000_000).contains(&query.page)
            || !(1..=100).contains(&query.page_size)
            || query.start_time < 0
            || query.end_time < 0
            || query.end_time != 0 && query.end_time < query.start_time
            || query.model.len() > 256
            || query.device_id.len() > 64
        {
            return Err(Error::Input);
        }
        let s = self.connected(owner).await?;
        let response = self
            .gateway()?
            .post::<Usage>("usage", &query, Some(&s.credentials.access_token))
            .await;
        let usage = self.invalidate_auth(&s, response).await?.0;
        validate_usage(&usage, &query)?;
        self.check_generation(owner, s.generation).await?;
        Ok(usage)
    }
    /// Refresh local admission only. The gateway rechecks policy and prices on
    /// every inference; this observation is never charging authority.
    pub async fn models(&self, owner: &str) -> Result<CloudAccountModelsResponse> {
        let s = self.connected(owner).await?;
        // Capture identity before waiting. A queued request from A cannot read B
        // after logout/login, while responses within one grant commit in order.
        let flight = self
            .catalog_flights
            .lock()
            .await
            .entry(owner.into())
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone();
        let _flight = flight.lock().await;
        // The queue can outlive access expiry or a same-grant rotation. Reload
        // and refresh only the captured grant before authenticated HTTP.
        let s = self.usable_grant(s).await?;
        let gateway = self.gateway()?;
        let mut recovery = recovery::ControlRecovery::new(self, &s, "models").await?;
        let response = loop {
            // Preparation owns its own bounded recovery. Never wrap it in the
            // outer lifetime select or restart it after credential failure.
            let current = self.usable_grant(s.clone()).await?;
            let response = recovery
                .request(
                    self,
                    &s,
                    gateway.get::<Catalog>("models", Some(&current.credentials.access_token)),
                )
                .await;
            match response {
                Ok(catalog) => break Ok(catalog),
                Err(error) => match recovery.retry(self, &s, error).await {
                    Ok(()) => {}
                    Err(error) => break Err(error),
                },
            }
        };
        let catalog = response.and_then(validate_catalog);
        let catalog = match catalog {
            Ok(catalog) => catalog,
            Err(error) => {
                // Authentication invalidation already disabled the provider and
                // advanced this grant; do not mask its error with a second CAS.
                if error == Error::Authentication {
                    return Err(error);
                }
                // A failed read cannot retain stale admission. The CAS may fail
                // after logout/replacement, in which case it never touches B.
                self.repo.replace_catalog(s.catalog(&[])).await?;
                self.check_generation(owner, s.generation).await?;
                return Err(error);
            }
        };
        let selections: Vec<_> = catalog
            .models
            .iter()
            .filter(|m| m.selection_unavailable_reason.is_none())
            .map(|m| CloudAccountModelAdmission {
                model_id: m.model_id.clone(),
                protocol: m.protocol.clone(),
                supports_tools: m.supports_tools,
                input_capabilities: m.input_capabilities.clone(),
            })
            .collect();
        self.repo.replace_catalog(s.catalog(&selections)).await?;
        self.check_generation(owner, s.generation).await?;
        Ok(catalog)
    }
    /// Called for each reused managed invocation, using the model and protocol
    /// already immutably bound to that engine. Never polls the gateway.
    async fn authorized_model_capabilities(
        &self,
        owner: &str,
        provider: &str,
        model: &str,
        protocol: &str,
    ) -> Result<CloudAccountModelCapabilities> {
        let s = self.connected(owner).await?;
        if s.provider_id != provider {
            return Err(Error::Conflict);
        }
        let capabilities = self
            .repo
            .model_capabilities(s.catalog(&[]), model, protocol)
            .await?
            .ok_or(Error::Policy)?;
        self.check_generation(owner, s.generation).await?;
        Ok(capabilities)
    }
    pub async fn authorize_model(&self, owner: &str, provider: &str, model: &str, protocol: &str) -> Result<bool> {
        Ok(self
            .authorized_model_capabilities(owner, provider, model, protocol)
            .await?
            .supports_tools)
    }
    pub async fn authorize_input(
        &self,
        owner: &str,
        provider: &str,
        model: &str,
        protocol: &str,
        input: &str,
    ) -> Result<bool> {
        let capabilities = self
            .authorized_model_capabilities(owner, provider, model, protocol)
            .await?;
        match input {
            "image" => Ok(capabilities.image_input),
            "audio" => Ok(capabilities.audio_input),
            "file" => Ok(capabilities.file_input),
            "video" if protocol == "Responses" => Ok(capabilities.video_input),
            "video" => Ok(false),
            _ => Err(Error::Input),
        }
    }
}
