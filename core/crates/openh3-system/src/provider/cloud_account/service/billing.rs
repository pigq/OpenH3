use super::validation::*;
use super::*;
use openh3_db::{CloudModelCapabilities, SaveCloudCatalog};
use std::{sync::atomic::Ordering, time::Duration};
use tokio::time::Instant;

// Keep automatic reads in sync with MODEL_CATALOG_REFRESH_SPACING in the renderer.
const CATALOG_SPACING: Duration = Duration::from_secs(30);
pub(in crate::provider::cloud_account) type CatalogFlight = Arc<Mutex<Option<CatalogObservation>>>;

fn admission_denial(error: Error) -> Error {
    match error {
        Error::Authentication | Error::Conflict | Error::Storage | Error::Input => error,
        _ => Error::Policy,
    }
}

/// Only an in-process, verified observation may authorize a turn. Persisted
/// provider settings remain useful for restoring the user's last selection.
pub(in crate::provider::cloud_account) struct CatalogObservation {
    generation: i64,
    issuer: String,
    subject: String,
    provider_id: String,
    device_id: String,
    completed: u64,
    observed: Instant,
    result: Result<Arc<CloudAccountModelsResponse>>,
}

impl CatalogObservation {
    fn matches(&self, s: &Stored) -> bool {
        self.generation == s.generation
            && self.issuer == s.issuer
            && self.subject == s.account.id
            && self.provider_id == s.provider_id
            && self.device_id == s.credentials.device_id
    }

    fn reuse(&self, started: u64, manual: bool) -> Option<Result<Arc<CloudAccountModelsResponse>>> {
        let age = self.observed.elapsed();
        if let Err(Error::RateLimited { retry_after }) = &self.result {
            let seconds = retry_after.unwrap_or(CATALOG_SPACING.as_secs()).max(1);
            if age.as_secs() < seconds {
                return Some(Err(Error::RateLimited {
                    retry_after: Some(seconds - age.as_secs()),
                }));
            }
        }
        // An explicit request shares a refresh completed while it was
        // waiting, even when the clock has insufficient resolution.
        (self.completed > started || (!manual && age < CATALOG_SPACING)).then(|| self.result.clone())
    }
}

impl Stored {
    fn catalog<'a>(&'a self, models: &'a [(String, String, CloudModelCapabilities)]) -> SaveCloudCatalog<'a> {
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
    /// Manual refresh. Concurrent requests share one result, including errors.
    pub async fn models(&self, owner: &str) -> Result<CloudAccountModelsResponse> {
        self.catalog_for_owner(owner, true).await
    }

    /// Automatic refresh for activation, session restoration and focus changes.
    pub async fn fresh_models(&self, owner: &str) -> Result<CloudAccountModelsResponse> {
        self.catalog_for_owner(owner, false).await
    }

    async fn catalog_flight(&self, owner: &str) -> CatalogFlight {
        self.catalog_flights
            .lock()
            .await
            .entry(owner.into())
            .or_default()
            .clone()
    }

    async fn catalog_for_owner(&self, owner: &str, manual: bool) -> Result<CloudAccountModelsResponse> {
        let started = self.catalog_sequence.load(Ordering::Relaxed);
        let original = self.read(owner).await?.ok_or(Error::Authentication)?;
        // A pending login has no inference lifetime yet. Complete or reject
        // that exact activation before accessing the owner's current cache.
        let original = if original.inference_key.is_none() {
            self.usable_grant(original).await?
        } else {
            original
        };
        let flight = self.catalog_flight(owner).await;
        let mut slot = flight.lock().await;
        let catalog = self.catalog_snapshot(&original, &mut slot, started, manual).await?;
        drop(slot);
        Ok((*catalog).clone())
    }

    async fn check_catalog_lifetime(&self, s: &Stored) -> Result<()> {
        let binding = self.inference_binding_for_grant(s).await?;
        if *binding.lifetime.borrow() {
            return Err(Error::Authentication);
        }
        if s.credentials.session_expires_at <= now() {
            return self.invalidate_auth(s, Err(Error::Authentication)).await;
        }
        Ok(())
    }

    async fn catalog_snapshot(
        &self,
        s: &Stored,
        slot: &mut Option<CatalogObservation>,
        started: u64,
        manual: bool,
    ) -> Result<Arc<CloudAccountModelsResponse>> {
        // Check indexed identity before touching the shared slot. The SQL
        // row may still be active if durable invalidation failed.
        self.check_catalog_lifetime(s).await?;
        if let Some(observation) = slot.as_ref().filter(|entry| entry.matches(s))
            && let Some(result) = observation.reuse(started, manual)
        {
            return result;
        }
        // Drop the previous admission before any await. Cancellation, a
        // malformed response or a failed DB write must never revive it.
        *slot = None;
        let result = self.refresh_catalog(s).await.map(Arc::new);
        *slot = Some(CatalogObservation {
            generation: s.generation,
            issuer: s.issuer.clone(),
            subject: s.account.id.clone(),
            provider_id: s.provider_id.clone(),
            device_id: s.credentials.device_id.clone(),
            completed: self.catalog_sequence.fetch_add(1, Ordering::Relaxed) + 1,
            observed: Instant::now(),
            result: result.clone(),
        });
        result
    }

    async fn refresh_catalog(&self, s: &Stored) -> Result<CloudAccountModelsResponse> {
        // Reload credentials after waiting for the catalog mutex. Include
        // rate limits from this prerequisite in the shared flight result.
        let s = &self.usable_grant(s.clone()).await?;
        let gateway = self.gateway()?;
        let mut recovery = recovery::ControlRecovery::new(self, s, "models").await?;
        let mut negotiate_limits = true;
        let response = loop {
            // Preparation owns its own bounded recovery. Never wrap it in the
            // outer lifetime select or restart it after credential failure.
            let current = match self.usable_grant(s.clone()).await {
                Ok(current) => current,
                Err(error) => break Err(error),
            };
            let response = recovery
                .request(
                    self,
                    s,
                    gateway.catalog(&current.credentials.access_token, negotiate_limits),
                )
                .await;
            match response {
                // A proxy may strip only the response header. One compatibility
                // read under this grant is allowed only for a uniformly absent pair.
                Ok((catalog, false))
                    if negotiate_limits
                        && !catalog.models.is_empty()
                        && catalog
                            .models
                            .iter()
                            .all(|m| m.context_limit.is_none() && m.max_output_tokens.is_none()) =>
                {
                    tracing::warn!("Missing client limits acknowledgment, requesting compatibility catalog");
                    negotiate_limits = false;
                }
                Ok((catalog, echoed)) => break validate_catalog(catalog, echoed),
                Err(error) if !negotiate_limits => break Err(error),
                Err(error) => match recovery.retry(self, s, error).await {
                    Ok(()) => {}
                    Err(error) => break Err(error),
                },
            }
        };
        let catalog = match response {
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
                self.check_generation(&s.owner, s.generation).await?;
                return Err(error);
            }
        };
        let selections: Vec<_> = catalog
            .models
            .iter()
            .filter(|m| m.selection_unavailable_reason.is_none())
            .map(|m| Ok((m.model_id.clone(), m.protocol.clone(), model_capabilities(m)?)))
            .collect::<Result<_>>()?;
        self.repo.replace_catalog(s.catalog(&selections)).await?;
        self.check_catalog_lifetime(s).await?;
        Ok(catalog)
    }

    async fn model_grant(&self, owner: &str, provider: &str, model: &str) -> Result<Stored> {
        if !valid_model_id(model) {
            return Err(Error::Input);
        }
        let s = self.read(owner).await?.ok_or(Error::Authentication)?;
        if s.provider_id != provider {
            return Err(Error::Conflict);
        }
        Ok(s)
    }

    async fn admitted_capabilities(
        &self,
        s: &Stored,
        model: &CloudAccountModel,
    ) -> Result<Option<CloudModelCapabilities>> {
        let verified = model_capabilities(model)?;
        let capabilities = self
            .repo
            .model_capabilities(s.catalog(&[]), &model.model_id, &model.protocol)
            .await?;
        self.check_catalog_lifetime(s).await?;
        Ok(capabilities.filter(|caps| *caps == verified))
    }

    /// At a turn boundary, resolve the latest verified metadata under the
    /// original grant. A cold process must refresh before trusting SQLite.
    pub async fn current_model(&self, owner: &str, provider: &str, model: &str) -> Result<CloudAccountModel> {
        let (entry, _reservation) = self.reserve_model(owner, provider, model).await?;
        Ok(entry)
    }

    /// Freeze only this grant's catalog while handing off a verified selection
    /// for dispatch. Drop before waiting on HTTP or re-entering catalog APIs.
    /// Grant cancellation is independent and must still be observed at dispatch.
    pub async fn reserve_model(
        &self,
        owner: &str,
        provider: &str,
        model: &str,
    ) -> Result<(CloudAccountModel, impl Send + Sync + 'static + use<>)> {
        let started = self.catalog_sequence.load(Ordering::Relaxed);
        let s = self.model_grant(owner, provider, model).await?;
        let flight = self.catalog_flight(owner).await;
        let mut slot = flight.lock_owned().await;
        let mut catalog = self.catalog_snapshot(&s, &mut slot, started, false).await?;
        loop {
            let verified = verified_model(&catalog, model)?;
            if self.admitted_capabilities(&s, verified).await?.is_some() {
                return Ok((verified.clone(), slot));
            }
            // Only a previously cached snapshot can trigger a second lookup.
            // A request that already shared or performed a refresh must stop.
            if slot.as_ref().is_none_or(|entry| entry.completed > started) {
                return Err(Error::Policy);
            }
            tracing::warn!("Refreshing managed catalog after local admission mismatch");
            catalog = self.catalog_snapshot(&s, &mut slot, started, true).await?;
        }
    }

    /// Recheck permission after a pending approval without changing the
    /// running turn's protocol or performing any authenticated network IO.
    pub async fn authorize_current_tools(&self, owner: &str, provider: &str, model: &str) -> Result<bool> {
        self.authorize_model_capabilities(owner, provider, model, None)
            .await
            .map(|caps| caps.supports_tools)
    }

    /// Preserve the generic denial used by existing non-interactive callers.
    pub async fn authorize_model(&self, owner: &str, provider: &str, model: &str, protocol: &str) -> Result<bool> {
        self.authorize_pinned_model(owner, provider, model, protocol)
            .await
            .map_err(admission_denial)
    }

    /// Check media against the same local, protocol-pinned admission as tools.
    pub async fn authorize_input(
        &self,
        owner: &str,
        provider: &str,
        model: &str,
        protocol: &str,
        input: &str,
    ) -> Result<bool> {
        let caps = self
            .authorize_model_capabilities(owner, provider, model, Some(protocol))
            .await
            .map_err(admission_denial)?;
        match input {
            "image" => Ok(caps.image_input),
            "audio" => Ok(caps.audio_input),
            "file" => Ok(caps.file_input),
            "video" => Ok(caps.video_input),
            _ => Err(Error::Input),
        }
    }

    /// Check the protocol-pinned binding between tool invocations. A changed
    /// protocol cannot be used until a safe turn boundary.
    pub async fn authorize_pinned_model(
        &self,
        owner: &str,
        provider: &str,
        model: &str,
        protocol: &str,
    ) -> Result<bool> {
        self.authorize_model_capabilities(owner, provider, model, Some(protocol))
            .await
            .map(|caps| caps.supports_tools)
    }

    /// Check image permission without polling the gateway or changing the selected model.
    pub async fn authorize_image_input(
        &self,
        owner: &str,
        provider: &str,
        model: &str,
        protocol: Option<&str>,
    ) -> Result<bool> {
        self.authorize_model_capabilities(owner, provider, model, protocol)
            .await
            .map(|caps| caps.image_input)
    }

    /// Hold the existing local admission through the start of a retry.
    /// Drop before waiting on HTTP. Never refresh or switch protocol here.
    pub async fn reserve_pinned_model(
        &self,
        owner: &str,
        provider: &str,
        model: &str,
        protocol: &str,
    ) -> Result<(PinnedCloudModel, impl Send + Sync + 'static + use<>)> {
        self.reserve_local_capabilities(owner, provider, model, Some(protocol))
            .await
    }

    /// Recheck all capabilities against one local observation and its persisted admission.
    pub async fn authorize_model_capabilities(
        &self,
        owner: &str,
        provider: &str,
        model: &str,
        protocol: Option<&str>,
    ) -> Result<CloudModelCapabilities> {
        let (pinned, _reservation) = self
            .reserve_local_capabilities(owner, provider, model, protocol)
            .await?;
        Ok(pinned.capabilities)
    }

    async fn reserve_local_capabilities(
        &self,
        owner: &str,
        provider: &str,
        model: &str,
        protocol: Option<&str>,
    ) -> Result<(PinnedCloudModel, impl Send + Sync + 'static + use<>)> {
        let s = self.model_grant(owner, provider, model).await?;
        let flight = self.catalog_flight(owner).await;
        let slot = flight.lock_owned().await;
        if s.credentials.session_expires_at <= now() {
            return self.invalidate_auth(&s, Err(Error::Authentication)).await;
        }
        let entry = slot
            .as_ref()
            .filter(|entry| entry.matches(&s))
            .ok_or(Error::CatalogUnavailable)
            .and_then(|entry| entry.result.as_ref().map_err(Clone::clone))
            .and_then(|catalog| verified_model(catalog, model))?;
        if protocol.is_some_and(|mode| mode != entry.protocol) {
            return Err(Error::ModelUnsupported);
        }
        let pinned = PinnedCloudModel {
            capabilities: self.admitted_capabilities(&s, entry).await?.ok_or(Error::Policy)?,
            context_limit: entry.context_limit,
            max_output_tokens: entry.max_output_tokens,
        };
        Ok((pinned, slot))
    }
}
