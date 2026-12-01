//! Recovery is restricted to control-plane operations on an existing grant.
use super::*;
use std::{
    future::Future,
    time::{Duration, SystemTime},
};
use tokio::{sync::watch, time::Instant};

const CONTROL_BACKOFFS: [Duration; 5] = [
    Duration::from_secs(1),
    Duration::from_secs(2),
    Duration::from_secs(4),
    Duration::from_secs(8),
    Duration::from_secs(15),
];
const CONTROL_RECOVERY_BUDGET: Duration = Duration::from_secs(60);
// Stay inside the gateway's 30-second refresh replay grace window, measured
// before the first token POST. An ambiguous 20-second timeout is not replayed.
const TOKEN_RECOVERY_BUDGET: Duration = Duration::from_secs(20);

pub(super) struct ControlRecovery {
    lifetime: watch::Receiver<bool>,
    deadline: Instant,
    session_deadline: Instant,
    operation: &'static str,
    retries: usize,
    last_error: Error,
}

impl ControlRecovery {
    pub(super) async fn new(service: &CloudAccountService, stored: &Stored, operation: &'static str) -> Result<Self> {
        let binding = service.inference_binding_for_grant(stored).await?;
        let started = Instant::now();
        let remaining = u64::try_from(stored.credentials.session_expires_at)
            .ok()
            .and_then(|seconds| SystemTime::UNIX_EPOCH.checked_add(Duration::from_secs(seconds)))
            .and_then(|expiry| expiry.duration_since(SystemTime::now()).ok())
            .filter(|remaining| !remaining.is_zero());
        let Some(remaining) = remaining else {
            return service.invalidate_auth(stored, Err(Error::Authentication)).await;
        };
        Ok(Self {
            lifetime: binding.lifetime,
            deadline: started
                + if operation == "token" {
                    TOKEN_RECOVERY_BUDGET
                } else {
                    CONTROL_RECOVERY_BUDGET
                },
            session_deadline: started + remaining,
            operation,
            retries: 0,
            last_error: Error::Transport,
        })
    }

    /// Only the HTTP request runs under this select. Credential preparation
    /// stays outside it so native authentication invalidation can finish its CAS.
    pub(super) async fn request<T>(
        &mut self,
        service: &CloudAccountService,
        stored: &Stored,
        action: impl Future<Output = Result<T>>,
    ) -> Result<T> {
        service.check_generation(&stored.owner, stored.generation).await?;
        let result = tokio::select! {
            biased;
            _ = async { let _ = self.lifetime.wait_for(|invalid| *invalid).await; } => Err(Error::Conflict),
            _ = tokio::time::sleep_until(self.session_deadline) => Err(Error::Authentication),
            _ = tokio::time::sleep_until(self.deadline) => Err(std::mem::replace(&mut self.last_error, Error::Transport)),
            result = action => result,
        };
        // Invalidation must run outside the lifetime select: it signals that
        // same lifetime before awaiting durable persistence.
        let result = if stored.credentials.session_expires_at <= now() {
            Err(Error::Authentication)
        } else {
            result
        };
        let value = service.invalidate_auth(stored, result).await?;
        service.check_generation(&stored.owner, stored.generation).await?;
        Ok(value)
    }

    pub(super) async fn retry(&mut self, service: &CloudAccountService, stored: &Stored, error: Error) -> Result<()> {
        let Some(backoff) = CONTROL_BACKOFFS.get(self.retries) else {
            return Err(error);
        };
        let (delay, class) = match &error {
            Error::Transport => (*backoff, "transport"),
            Error::RateLimited { retry_after } => (
                (*backoff).max(Duration::from_secs(retry_after.unwrap_or_default())),
                "rate_limited",
            ),
            _ => return Err(error),
        };
        if Instant::now()
            .checked_add(delay)
            .is_none_or(|next| next >= self.deadline)
        {
            return Err(error);
        }
        self.retries += 1;
        tracing::warn!(
            operation = self.operation,
            attempt = self.retries,
            max_retries = CONTROL_BACKOFFS.len(),
            error_class = class,
            "Retrying cloud account control request",
        );
        self.last_error = error;
        let result = tokio::select! {
            biased;
            _ = async { let _ = self.lifetime.wait_for(|invalid| *invalid).await; } => Err(Error::Conflict),
            _ = tokio::time::sleep_until(self.session_deadline) => Err(Error::Authentication),
            _ = tokio::time::sleep(delay) => Ok(()),
        };
        service.invalidate_auth(stored, result).await
    }
}

impl CloudAccountService {
    /// No login, activation, paid inference, or other mutation uses this helper.
    pub(in crate::provider::cloud_account) async fn recover_control<T, F, Fut>(
        &self,
        stored: &Stored,
        operation: &'static str,
        mut action: F,
    ) -> Result<T>
    where
        F: FnMut() -> Fut,
        Fut: Future<Output = Result<T>>,
    {
        let mut recovery = ControlRecovery::new(self, stored, operation).await?;
        loop {
            match recovery.request(self, stored, action()).await {
                Ok(value) => return Ok(value),
                Err(error) => recovery.retry(self, stored, error).await?,
            }
        }
    }
}
