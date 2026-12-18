//! Local invocation lifetime. This gate is never held over a gateway request or refresh flight.
use super::service::Stored;
use super::{CloudAccountError as Error, CloudAccountService, Result};
use tokio::sync::watch;

/// Original authenticated grant identity and its cancellation signal, captured together.
pub struct CloudAccountInferenceBinding {
    pub lifetime: watch::Receiver<bool>,
    pub owner: String,
    pub issuer: String,
    pub subject: String,
    pub provider_id: String,
    pub generation: i64,
}

impl CloudAccountService {
    /// Subscribe to the original grant without refreshing it. Registration and
    /// local invalidation share a gate so logout cannot lose a new subscriber.
    pub async fn inference_lifetime(&self, owner: &str, provider_id: &str) -> Result<watch::Receiver<bool>> {
        Ok(self.inference_binding(owner, provider_id).await?.lifetime)
    }

    pub async fn inference_binding(&self, owner: &str, provider_id: &str) -> Result<CloudAccountInferenceBinding> {
        self.inference_binding_expected(owner, provider_id, None).await
    }

    pub(super) async fn inference_binding_for_grant(&self, stored: &Stored) -> Result<CloudAccountInferenceBinding> {
        self.inference_binding_expected(&stored.owner, &stored.provider_id, Some(stored))
            .await
    }

    async fn inference_binding_expected(
        &self,
        owner: &str,
        provider_id: &str,
        expected: Option<&Stored>,
    ) -> Result<CloudAccountInferenceBinding> {
        let mut lifetimes = self.lifetimes.lock().await;
        let row = self
            .repo
            .load(owner, self.gateway()?.issuer())
            .await?
            .ok_or(Error::Authentication)?;
        // An old caller may observe a replacement row. Compare its indexed
        // identity before decoding: invalid storage must not let A invalidate B.
        if expected.is_some_and(|stored| {
            row.owner != stored.owner
                || row.issuer != stored.issuer
                || row.generation != stored.generation
                || row.subject.as_ref() != Some(&stored.account.id)
                || row.provider_id.as_ref() != Some(&stored.provider_id)
                || row.device_id.as_ref() != Some(&stored.credentials.device_id)
        }) {
            return Err(Error::Conflict);
        }
        if row.encrypted.is_none() && matches!(row.state.as_str(), "disconnected" | "reauth_required") {
            return Err(Error::Authentication);
        }
        if row.provider_id.as_deref() != Some(provider_id) {
            return Err(Error::Conflict);
        }
        let stored = match self.decode(&row) {
            Ok(stored) => stored,
            Err(error) => {
                drop(lifetimes);
                self.invalidate_local(owner, &row.issuer, row.generation, true).await?;
                return Err(error);
            }
        };
        if stored.provider_id != provider_id || stored.inference_key.is_none() {
            return Err(Error::Conflict);
        }
        Ok(CloudAccountInferenceBinding {
            lifetime: lifetimes
                .entry((owner.into(), stored.generation))
                .or_insert_with(|| watch::channel(false).0)
                .subscribe(),
            owner: stored.owner,
            issuer: stored.issuer,
            subject: stored.account.id,
            provider_id: stored.provider_id,
            generation: stored.generation,
        })
    }

    pub(super) async fn invalidate_local(
        &self,
        owner: &str,
        issuer: &str,
        generation: i64,
        reauth: bool,
    ) -> Result<()> {
        let mut lifetimes = self.lifetimes.lock().await;
        let owner = owner.to_owned();
        let issuer = issuer.to_owned();
        let repo = self.repo.clone();
        let lifetime_map = self.lifetimes.clone();
        let task_owner = owner.clone();
        // Start durable work before signalling the lifetime. A managed provider
        // may drop this resolver immediately when that signal becomes true.
        let persistence = tokio::spawn(async move {
            if let Err(error) = repo.invalidate(&task_owner, &issuer, Some(generation), reauth).await {
                if !matches!(error, openh3_db::DbError::Conflict(_)) {
                    tracing::error!(
                        generation,
                        "Cloud account credential invalidation could not be persisted"
                    );
                }
                return Err(error);
            }
            lifetime_map.lock().await.remove(&(task_owner, generation));
            Ok::<(), openh3_db::DbError>(())
        });
        // Cancel even if persistence fails; never target a replacement generation.
        lifetimes
            .entry((owner, generation))
            .or_insert_with(|| watch::channel(true).0)
            .send_replace(true);
        drop(lifetimes);
        // On storage failure or task panic retain the cancelled entry: otherwise
        // unchanged SQL storage could acquire a new, uncancelled lifetime.
        persistence.await.map_err(|_| Error::Storage)?.map_err(Error::from)
    }

    pub(super) async fn disconnect_local(&self, owner: &str, issuer: &str) -> Result<openh3_db::CloudAccountRow> {
        let mut lifetimes = self.lifetimes.lock().await;
        let row = self.repo.disconnect(owner, issuer).await?;
        if let Some(sender) = lifetimes.remove(&(owner.into(), row.generation)) {
            sender.send_replace(true);
        }
        // Only detach the map entry. Never wait for a catalog refresh to
        // finish during logout. In-flight readers still have their own CAS.
        self.catalog_flights.lock().await.remove(owner);
        Ok(row)
    }
}
