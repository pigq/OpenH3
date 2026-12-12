//! Per-user permission state shared by every running agent and the management API.
use dashmap::DashMap;
use openh3_api_types::SavedApproval;
use openh3_common::approval::ApprovalScope;
use openh3_db::models::{ApprovalRow, McpServerRow};
use openh3_db::{ApprovalDecisionKey, DbError, IMcpServerRepository, IUserApprovalRepository};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    sync::{Arc, RwLock},
};
use tokio::sync::Mutex;

#[derive(Debug, thiserror::Error)]
pub enum ApprovalError {
    #[error("Approval storage unavailable")]
    Storage(#[from] DbError),
    #[error("Approval write interrupted")]
    Interrupted(#[from] tokio::task::JoinError),
    #[error("Invalid approval metadata")]
    Invalid,
}

/// Hash the structured Core request, including its tool identity, independently of object-key order.
pub fn fingerprint(payload: &impl Serialize) -> Result<String, ApprovalError> {
    let mut value = serde_json::to_value(payload).map_err(|_| ApprovalError::Invalid)?;
    value.sort_all_objects();
    let bytes = serde_json::to_vec(&value).map_err(|_| ApprovalError::Invalid)?;
    Ok(hex::encode(Sha256::digest(bytes)))
}

/// Use only the row actually installed into the agent's MCP session. Secrets in its
/// environment, headers and URL contribute to the identity but never enter the grant.
pub fn mcp_server_identity(row: &McpServerRow) -> Option<String> {
    let transport: serde_json::Value = serde_json::from_str(&row.transport_config).ok()?;
    if !transport.is_object()
        || !valid_key(&row.id)
        || !valid_key(&row.name)
        || !matches!(
            row.transport_type.as_str(),
            "stdio" | "http" | "streamable_http" | "sse"
        )
    {
        return None;
    }
    fingerprint(&("mcp-config-v1", &row.id, &row.name, &row.transport_type, transport)).ok()
}

#[derive(Default, Debug)]
struct UserPolicy {
    // Serialize hydration and durable writes without holding the synchronous read lock over I/O.
    mutation: Arc<Mutex<()>>,
    grants: RwLock<Option<HashMap<String, ApprovalScope>>>,
}

impl UserPolicy {
    /// Once accepted, the write must finish both the SQLite transaction and its
    /// live index update even if the confirming HTTP connection disconnects.
    async fn write<T: Send + 'static>(
        &self,
        operation: impl Future<Output = Result<T, ApprovalError>> + Send + 'static,
    ) -> Result<T, ApprovalError> {
        let guard = self.mutation.clone().lock_owned().await;
        tokio::spawn(async move {
            let _guard = guard;
            operation.await
        })
        .await?
    }

    fn update(&self, f: impl FnOnce(&mut HashMap<String, ApprovalScope>)) {
        if let Some(grants) = self.grants.write().unwrap_or_else(|e| e.into_inner()).as_mut() {
            f(grants);
        }
    }
}

pub struct UserApprovalService {
    repo: Arc<dyn IUserApprovalRepository>,
    policies: DashMap<String, Arc<UserPolicy>>,
    events: Option<Arc<dyn openh3_realtime::EventBroadcaster>>,
    mcp_servers: Option<Arc<dyn IMcpServerRepository>>,
}

impl UserApprovalService {
    pub fn new(repo: Arc<dyn IUserApprovalRepository>) -> Self {
        Self {
            repo,
            policies: DashMap::new(),
            events: None,
            mcp_servers: None,
        }
    }

    pub fn with_mcp_server_repo(mut self, repo: Arc<dyn IMcpServerRepository>) -> Self {
        self.mcp_servers = Some(repo);
        self
    }

    pub fn with_events(mut self, events: Arc<dyn openh3_realtime::EventBroadcaster>) -> Self {
        self.events = Some(events);
        self
    }

    fn changed(&self, user: &str) {
        if let Some(bus) = &self.events {
            bus.broadcast(openh3_api_types::WebSocketMessage::new(
                openh3_api_types::APPROVAL_CHANGED_EVENT,
                serde_json::json!({"user_id":user}),
            ));
        }
    }

    fn policy(&self, user: &str) -> Arc<UserPolicy> {
        self.policies.entry(user.to_owned()).or_default().clone()
    }

    pub async fn for_user(
        self: &Arc<Self>,
        user: &str,
        conversation: &str,
        backend: &str,
    ) -> Result<ApprovalContext, ApprovalError> {
        if ![user, conversation, backend].iter().all(|key| valid_key(key)) {
            return Err(ApprovalError::Invalid);
        }
        let policy = self.policy(user);
        {
            let _write = policy.mutation.lock().await;
            if policy.grants.read().unwrap_or_else(|e| e.into_inner()).is_none() {
                let rows = self.list(user).await?;
                *policy.grants.write().unwrap_or_else(|e| e.into_inner()) =
                    Some(rows.into_iter().map(|r| (r.id, r.scope)).collect());
            }
        }
        Ok(ApprovalContext {
            service: self.clone(),
            policy,
            user: user.into(),
            conversation: conversation.into(),
            backend: backend.into(),
        })
    }

    pub async fn list(&self, user: &str) -> Result<Vec<SavedApproval>, ApprovalError> {
        self.repo.list(user).await?.into_iter().map(saved_approval).collect()
    }

    /// Enrich management rows without coupling policy hydration to MCP availability.
    pub async fn list_for_settings(&self, user: &str) -> Result<Vec<SavedApproval>, ApprovalError> {
        let mut approvals = self.list(user).await?;
        if let Some(repo) = &self.mcp_servers {
            let Ok(servers) = repo.list(user).await else {
                tracing::warn!(user_id = %user, "could not load MCP configuration status for saved approvals");
                return Ok(approvals);
            };
            let identities = servers
                .iter()
                .filter_map(mcp_server_identity)
                .collect::<std::collections::HashSet<_>>();
            for approval in &mut approvals {
                if let ApprovalScope::McpTool { server_id, .. } | ApprovalScope::McpServer { server_id, .. } =
                    &approval.scope
                {
                    approval.current_config_matches = Some(identities.contains(server_id));
                }
            }
        }
        Ok(approvals)
    }

    pub async fn revoke(self: &Arc<Self>, user: &str, id: &str) -> Result<bool, ApprovalError> {
        let policy = self.policy(user);
        let (service, user, id) = (self.clone(), user.to_owned(), id.to_owned());
        policy
            .clone()
            .write(async move {
                let deleted = service.repo.revoke(&user, &id).await?;
                policy.update(|grants| {
                    grants.remove(&id);
                });
                if deleted {
                    service.changed(&user);
                }
                tracing::info!(user_id = %user, deleted, "revoked user approval");
                Ok(deleted)
            })
            .await
    }

    pub async fn clear(self: &Arc<Self>, user: &str) -> Result<(), ApprovalError> {
        let policy = self.policy(user);
        let (service, user) = (self.clone(), user.to_owned());
        policy
            .clone()
            .write(async move {
                service.repo.clear(&user).await?;
                policy.update(HashMap::clear);
                service.changed(&user);
                tracing::info!(user_id = %user, "cleared user approvals");
                Ok(())
            })
            .await
    }
}

#[derive(Clone)]
pub struct ApprovalContext {
    service: Arc<UserApprovalService>,
    policy: Arc<UserPolicy>,
    user: String,
    conversation: String,
    backend: String,
}

// Keep launch details and permission metadata out of agent Debug output.
impl std::fmt::Debug for ApprovalContext {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ApprovalContext")
            .field("conversation", &self.conversation)
            .field("backend", &self.backend)
            .finish_non_exhaustive()
    }
}

impl ApprovalContext {
    pub fn is_approved(&self, scope: &ApprovalScope) -> bool {
        scope.is_valid()
            && !matches!(scope, ApprovalScope::Tool { backend, .. } if backend != &self.backend)
            && self
                .policy
                .grants
                .read()
                .unwrap_or_else(|e| e.into_inner())
                .as_ref()
                .is_some_and(|rows| rows.values().any(|grant| grant.covers(scope)))
    }

    pub async fn remember(&self, scope: &ApprovalScope) -> Result<(), ApprovalError> {
        let encoded = self.encode(scope)?;
        let (context, scope) = (self.clone(), scope.clone());
        self.policy
            .write(async move {
                let row = context.service.repo.remember(&context.user, &encoded).await?;
                context.publish(row, &scope);
                Ok(())
            })
            .await
    }

    fn publish(&self, row: ApprovalRow, scope: &ApprovalScope) {
        self.policy.update(|grants| {
            grants.insert(row.id, scope.clone());
        });
        self.service.changed(&self.user);
        tracing::info!(user_id = %self.user, backend = %self.backend, "saved user approval");
    }

    fn encode(&self, scope: &ApprovalScope) -> Result<String, ApprovalError> {
        if !scope.is_valid() || matches!(scope, ApprovalScope::Tool { backend, .. } if backend != &self.backend) {
            return Err(ApprovalError::Invalid);
        }
        serde_json::to_string(scope).map_err(|_| ApprovalError::Invalid)
    }

    fn decision_key(&self, request: &str, fingerprint: &str) -> Result<ApprovalDecisionKey, ApprovalError> {
        if !valid_key(request)
            || fingerprint.len() != 64
            || !fingerprint
                .bytes()
                .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
        {
            return Err(ApprovalError::Invalid);
        }
        Ok(ApprovalDecisionKey {
            user: self.user.clone(),
            conversation: self.conversation.clone(),
            backend: self.backend.clone(),
            request: hex::encode(Sha256::digest(request.as_bytes())),
            fingerprint: fingerprint.to_owned(),
        })
    }

    /// Only an owned conversation can receive an empty receipt or fall back to its user's grants.
    pub async fn prior_decision(&self, request: &str, fingerprint: &str) -> Result<Option<bool>, ApprovalError> {
        let key = self.decision_key(request, fingerprint)?;
        let _write = self.policy.mutation.lock().await;
        Ok(self.service.repo.decision(&key).await?)
    }

    pub async fn record_decision(
        &self,
        request: &str,
        fingerprint: &str,
        allowed: bool,
        scope: Option<&ApprovalScope>,
    ) -> Result<(), ApprovalError> {
        let key = self.decision_key(request, fingerprint)?;
        if !allowed && scope.is_some() {
            return Err(ApprovalError::Invalid);
        }
        let encoded = scope.map(|s| self.encode(s)).transpose()?;
        let (context, scope) = (self.clone(), scope.cloned());
        self.policy
            .write(async move {
                let row = context.service.repo.record(&key, allowed, encoded.as_deref()).await?;
                if let (Some(row), Some(scope)) = (row, scope) {
                    context.publish(row, &scope);
                }
                Ok(())
            })
            .await
    }
}

fn valid_key(key: &str) -> bool {
    !key.is_empty() && key.len() <= 512 && key.trim() == key && !key.chars().any(char::is_control)
}

fn saved_approval(row: ApprovalRow) -> Result<SavedApproval, ApprovalError> {
    let scope: ApprovalScope = serde_json::from_str(&row.scope).map_err(|_| ApprovalError::Invalid)?;
    if !scope.is_valid() {
        return Err(ApprovalError::Invalid);
    }
    Ok(SavedApproval {
        id: row.id,
        label: scope.label().into(),
        params: scope.params(),
        scope,
        created_at: row.created_at,
        current_config_matches: None,
    })
}

#[cfg(test)]
pub(crate) async fn test_service(conversation_id: &str) -> Arc<UserApprovalService> {
    let db = openh3_db::init_database_memory().await.unwrap();
    sqlx::query("INSERT INTO conversations(id,user_id,name,type,created_at,updated_at) VALUES(?,'system_default_user','test','acp',0,0)")
        .bind(conversation_id).execute(db.pool()).await.unwrap();
    Arc::new(UserApprovalService::new(Arc::new(
        openh3_db::SqliteUserApprovalRepository::new(db.pool().clone()),
    )))
}

#[cfg(test)]
mod tests;
