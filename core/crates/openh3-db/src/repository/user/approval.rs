use crate::{DbError, models::ApprovalRow};
use async_trait::async_trait;
use sqlx::{SqliteConnection, SqlitePool};

#[derive(Clone)]
pub struct ApprovalDecisionKey {
    pub user: String,
    pub conversation: String,
    pub backend: String,
    pub request: String,
    pub fingerprint: String,
}

#[async_trait]
pub trait IUserApprovalRepository: Send + Sync {
    async fn list(&self, user: &str) -> Result<Vec<ApprovalRow>, DbError>;
    async fn remember(&self, user: &str, scope: &str) -> Result<ApprovalRow, DbError>;
    async fn revoke(&self, user: &str, id: &str) -> Result<bool, DbError>;
    async fn clear(&self, user: &str) -> Result<(), DbError>;
    async fn decision(&self, key: &ApprovalDecisionKey) -> Result<Option<bool>, DbError>;
    async fn record(
        &self,
        key: &ApprovalDecisionKey,
        allowed: bool,
        scope: Option<&str>,
    ) -> Result<Option<ApprovalRow>, DbError>;
}

pub struct SqliteUserApprovalRepository(SqlitePool);

impl SqliteUserApprovalRepository {
    pub fn new(pool: SqlitePool) -> Self {
        Self(pool)
    }
}

async fn insert_grant(conn: &mut SqliteConnection, user: &str, scope: &str) -> Result<ApprovalRow, DbError> {
    // Duplicate decisions retain both their stable management ID and their original timestamp.
    Ok(sqlx::query_as(
        "INSERT INTO user_approvals(id, principal_id, scope, created_at) VALUES(?, ?, ?, ?) \
         ON CONFLICT(principal_id, scope) DO UPDATE SET scope=excluded.scope RETURNING id, scope, created_at",
    )
    .bind(openh3_common::generate_id())
    .bind(user)
    .bind(scope)
    .bind(openh3_common::now_ms())
    .fetch_one(conn)
    .await?)
}

#[async_trait]
impl IUserApprovalRepository for SqliteUserApprovalRepository {
    async fn list(&self, user: &str) -> Result<Vec<ApprovalRow>, DbError> {
        Ok(sqlx::query_as(
            "SELECT id, scope, created_at FROM user_approvals WHERE principal_id=? ORDER BY created_at DESC, id",
        )
        .bind(user)
        .fetch_all(&self.0)
        .await?)
    }

    async fn remember(&self, user: &str, scope: &str) -> Result<ApprovalRow, DbError> {
        insert_grant(&mut *self.0.acquire().await?, user, scope).await
    }

    async fn revoke(&self, user: &str, id: &str) -> Result<bool, DbError> {
        Ok(sqlx::query("DELETE FROM user_approvals WHERE principal_id=? AND id=?")
            .bind(user)
            .bind(id)
            .execute(&self.0)
            .await?
            .rows_affected()
            > 0)
    }

    async fn clear(&self, user: &str) -> Result<(), DbError> {
        sqlx::query("DELETE FROM user_approvals WHERE principal_id=?")
            .bind(user)
            .execute(&self.0)
            .await?;
        Ok(())
    }

    async fn decision(&self, key: &ApprovalDecisionKey) -> Result<Option<bool>, DbError> {
        // A missing receipt may fall back to the caller's user-wide grants. A
        // missing or transferred conversation must never enter that fallback.
        let decision = sqlx::query_scalar::<_, Option<bool>>(
            "SELECT d.allowed FROM conversations c
             LEFT JOIN approval_decisions d
               ON d.conversation_id = c.id AND d.principal_id = c.user_id
              AND d.backend = ? AND d.request_key = ? AND d.fingerprint = ?
             WHERE c.id = ? AND c.user_id = ?",
        )
        .bind(&key.backend)
        .bind(&key.request)
        .bind(&key.fingerprint)
        .bind(&key.conversation)
        .bind(&key.user)
        .fetch_optional(&self.0)
        .await?;
        decision.ok_or_else(|| DbError::NotFound("conversation".into()))
    }

    async fn record(
        &self,
        key: &ApprovalDecisionKey,
        allowed: bool,
        scope: Option<&str>,
    ) -> Result<Option<ApprovalRow>, DbError> {
        let mut tx = self.0.begin_with("BEGIN IMMEDIATE").await?;
        let owns: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM conversations WHERE id=? AND user_id=?)")
            .bind(&key.conversation)
            .bind(&key.user)
            .fetch_one(&mut *tx)
            .await?;
        if !owns {
            return Err(DbError::NotFound("conversation".into()));
        }
        let current: Option<(String, bool, Option<String>)> = sqlx::query_as(
            "SELECT fingerprint, allowed, scope FROM approval_decisions
             WHERE principal_id = ? AND conversation_id = ? AND backend = ? AND request_key = ?",
        )
        .bind(&key.user)
        .bind(&key.conversation)
        .bind(&key.backend)
        .bind(&key.request)
        .fetch_optional(&mut *tx)
        .await?;
        if let Some((fingerprint, previous, previous_scope)) = current
            && fingerprint == key.fingerprint
            && (previous != allowed || previous_scope.as_deref() != scope)
        {
            return Err(DbError::Conflict("permission already resolved".into()));
        }
        let grant = match scope {
            Some(scope) => Some(insert_grant(&mut tx, &key.user, scope).await?),
            None => None,
        };
        sqlx::query(
            "INSERT INTO approval_decisions
             (principal_id, conversation_id, backend, request_key, fingerprint, allowed, scope, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(principal_id, conversation_id, backend, request_key) DO UPDATE SET
                 fingerprint = excluded.fingerprint, allowed = excluded.allowed,
                 scope = excluded.scope, created_at = excluded.created_at",
        )
        .bind(&key.user)
        .bind(&key.conversation)
        .bind(&key.backend)
        .bind(&key.request)
        .bind(&key.fingerprint)
        .bind(allowed)
        .bind(scope)
        .bind(openh3_common::now_ms())
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(grant)
    }
}
