use crate::{CloudAccountRow, DbError, SqlitePool};

#[derive(Clone, Copy)]
pub struct SaveCloudAccount<'a> {
    pub owner: &'a str,
    pub issuer: &'a str,
    pub generation: i64,
    pub subject: &'a str,
    pub device_id: &'a str,
    pub provider_id: &'a str,
    pub encrypted: &'a str,
    pub state: &'a str,
}

/// Current, grant-bound capabilities for one admitted model.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct CloudModelCapabilities {
    pub supports_tools: bool,
    pub image_input: bool,
    pub audio_input: bool,
    pub file_input: bool,
    pub video_input: bool,
}

impl CloudModelCapabilities {
    fn from_settings(s: &serde_json::Value, mode: &str) -> Option<Self> {
        if s["openai_api_mode"] != mode {
            return None;
        }
        let input = |key: &str| match s[key].as_str()? {
            "supported" => Some(true),
            "unsupported" => Some(false),
            _ => None,
        };
        let video_input = input("video_input")?;
        if video_input && mode != "responses" {
            return None;
        }
        Some(Self {
            supports_tools: s["supports_tools"].as_bool()?,
            image_input: input("image_input")?,
            audio_input: input("audio_input")?,
            file_input: input("file_input")?,
            video_input,
        })
    }
}

/// Service-owned admission snapshot, bound to the exact authenticated grant.
pub struct SaveCloudCatalog<'a> {
    pub owner: &'a str,
    pub issuer: &'a str,
    pub generation: i64,
    pub subject: &'a str,
    pub provider_id: &'a str,
    /// Exact model IDs paired with one verified protocol each. No aliases.
    pub models: &'a [(String, String, CloudModelCapabilities)],
}

#[async_trait::async_trait]
pub trait ICloudAccountRepository: Send + Sync {
    async fn load(&self, owner: &str, issuer: &str) -> Result<Option<CloudAccountRow>, DbError>;
    /// Initialize a missing tombstone; never alter an existing grant or generation.
    async fn ensure_generation(&self, owner: &str, issuer: &str) -> Result<i64, DbError>;
    /// Atomically admit a new attempt only while disconnected or requiring reauth.
    async fn begin_login(&self, owner: &str, issuer: &str) -> Result<i64, DbError>;
    /// Clear locally and return the exact removed snapshot for best-effort revocation.
    async fn disconnect(&self, owner: &str, issuer: &str) -> Result<CloudAccountRow, DbError>;
    /// Clears secrets and disables the old provider before returning a new generation.
    async fn invalidate(&self, owner: &str, issuer: &str, expected: Option<i64>, reauth: bool) -> Result<i64, DbError>;
    /// Must insert a fresh provider and binding in the same transaction.
    async fn save_pending(&self, input: SaveCloudAccount<'_>) -> Result<(), DbError>;
    /// CAS commit of activation or rotation, including the provider enabled flag.
    async fn save_active(&self, input: SaveCloudAccount<'_>) -> Result<(), DbError>;
    async fn replace_catalog(&self, input: SaveCloudCatalog<'_>) -> Result<(), DbError>;
    /// Return all permissions from the same protocol- and grant-bound snapshot.
    async fn model_capabilities(
        &self,
        input: SaveCloudCatalog<'_>,
        model: &str,
        protocol: &str,
    ) -> Result<Option<CloudModelCapabilities>, DbError>;
}

pub struct SqliteCloudAccountRepository {
    pool: SqlitePool,
}
impl SqliteCloudAccountRepository {
    pub fn new(pool: SqlitePool) -> Self {
        Self { pool }
    }
    async fn invalidate_row(
        &self,
        owner: &str,
        issuer: &str,
        expected: Option<i64>,
        reauth: bool,
    ) -> Result<CloudAccountRow, DbError> {
        let mut tx = self.pool.begin().await?;
        // The first write serializes this snapshot and its invalidation with
        // concurrent pending persistence, activation, and credential rotation.
        sqlx::query("INSERT OR IGNORE INTO cloud_accounts(owner, issuer, state) VALUES (?, ?, 'disconnected')")
            .bind(owner)
            .bind(issuer)
            .execute(&mut *tx)
            .await?;
        let row: CloudAccountRow = sqlx::query_as("SELECT * FROM cloud_accounts WHERE owner = ? AND issuer = ?")
            .bind(owner)
            .bind(issuer)
            .fetch_one(&mut *tx)
            .await?;
        if expected.is_some_and(|g| g != row.generation) {
            return Err(conflict());
        }
        if let Some(id) = &row.provider_id {
            sqlx::query(
                "UPDATE providers SET enabled = 0 WHERE id = ? AND user_id = ? AND managed_by = 'cloud_account'",
            )
            .bind(id)
            .bind(owner)
            .execute(&mut *tx)
            .await?;
        }
        sqlx::query("UPDATE cloud_accounts SET generation = generation + 1, subject = NULL, device_id = NULL, provider_id = NULL, encrypted = NULL, state = ? WHERE owner = ? AND issuer = ?")
            .bind(if reauth { "reauth_required" } else { "disconnected" }).bind(owner).bind(issuer).execute(&mut *tx).await?;
        tx.commit().await?;
        Ok(row)
    }
}

fn conflict() -> DbError {
    DbError::Conflict("Cloud account changed".into())
}

#[async_trait::async_trait]
impl ICloudAccountRepository for SqliteCloudAccountRepository {
    async fn replace_catalog(&self, p: SaveCloudCatalog<'_>) -> Result<(), DbError> {
        // Validate everything before opening a write transaction. The service
        // owns capability/pricing validation; this port admits only known modes.
        let mut ids = Vec::with_capacity(p.models.len());
        let mut settings = std::collections::BTreeMap::new();
        for (id, protocol, capabilities) in p.models {
            if id.is_empty() || id.len() > 255 {
                return Err(conflict());
            }
            let mode = match protocol.as_str() {
                "ChatCompletions" if !capabilities.video_input => "chat_completions",
                "Responses" => "responses",
                _ => return Err(conflict()),
            };
            ids.push(id);
            let setting = serde_json::json!({
                "image_input": if capabilities.image_input { "supported" } else { "unsupported" },
                "audio_input": if capabilities.audio_input { "supported" } else { "unsupported" },
                "file_input": if capabilities.file_input { "supported" } else { "unsupported" },
                "video_input": if capabilities.video_input { "supported" } else { "unsupported" },
                "openai_api_mode": mode,
                "supports_tools": capabilities.supports_tools,
            });
            if settings.insert(id, setting).is_some() {
                return Err(conflict());
            }
        }
        let models = serde_json::to_string(&ids).map_err(|_| conflict())?;
        let settings = serde_json::to_string(&settings).map_err(|_| conflict())?;
        let mut tx = self.pool.begin().await?;
        if sqlx::query("UPDATE providers SET models = ?, model_settings = ?, model_enabled = NULL, model_protocols = NULL WHERE id = ? AND user_id = ? AND managed_by = 'cloud_account' AND EXISTS (SELECT 1 FROM cloud_accounts WHERE owner = ? AND issuer = ? AND generation = ? AND subject = ? AND provider_id = providers.id AND state = 'active')")
            .bind(models).bind(settings).bind(p.provider_id).bind(p.owner).bind(p.owner).bind(p.issuer).bind(p.generation).bind(p.subject).execute(&mut *tx).await?.rows_affected() != 1 { return Err(conflict()); }
        tx.commit().await?;
        Ok(())
    }
    async fn model_capabilities(
        &self,
        p: SaveCloudCatalog<'_>,
        model: &str,
        protocol: &str,
    ) -> Result<Option<CloudModelCapabilities>, DbError> {
        let mode = match protocol {
            "ChatCompletions" => "chat_completions",
            "Responses" => "responses",
            _ => return Ok(None),
        };
        // Read one setting per dispatch or retry. Match the literal key so
        // model IDs may contain dots, quotes and brackets.
        let row: Option<(String, String)> = sqlx::query_as(
            "SELECT p.models, item.value
             FROM providers AS p, json_each(p.model_settings) AS item
             WHERE p.id = ? AND p.user_id = ? AND p.managed_by = 'cloud_account' AND p.enabled = 1
                 AND EXISTS (
                     SELECT 1 FROM cloud_accounts
                     WHERE owner = ? AND issuer = ? AND generation = ? AND subject = ?
                         AND provider_id = p.id AND state = 'active'
                 )
                 AND item.key = ?
             GROUP BY p.id
             HAVING COUNT(*) = 1 AND item.type = 'object'",
        )
        .bind(p.provider_id)
        .bind(p.owner)
        .bind(p.owner)
        .bind(p.issuer)
        .bind(p.generation)
        .bind(p.subject)
        .bind(model)
        .fetch_optional(&self.pool)
        .await?;
        let Some((models, settings)) = row else {
            return Ok(None);
        };
        let models: Vec<String> = serde_json::from_str(&models).map_err(|_| conflict())?;
        if models.iter().filter(|id| id.as_str() == model).count() != 1 {
            return Ok(None);
        }
        let settings: serde_json::Value = serde_json::from_str(&settings).map_err(|_| conflict())?;
        Ok(CloudModelCapabilities::from_settings(&settings, mode))
    }
    async fn load(&self, owner: &str, issuer: &str) -> Result<Option<CloudAccountRow>, DbError> {
        Ok(
            sqlx::query_as("SELECT * FROM cloud_accounts WHERE owner = ? AND issuer = ?")
                .bind(owner)
                .bind(issuer)
                .fetch_optional(&self.pool)
                .await?,
        )
    }
    async fn ensure_generation(&self, owner: &str, issuer: &str) -> Result<i64, DbError> {
        // Control requests check the grant repeatedly. Do not take SQLite's
        // writer lock for a generation that has already been initialized.
        if let Some(generation) =
            sqlx::query_scalar("SELECT generation FROM cloud_accounts WHERE owner = ? AND issuer = ?")
                .bind(owner)
                .bind(issuer)
                .fetch_optional(&self.pool)
                .await?
        {
            return Ok(generation);
        }
        let mut tx = self.pool.begin().await?;
        sqlx::query("INSERT OR IGNORE INTO cloud_accounts(owner, issuer, state) VALUES (?, ?, 'disconnected')")
            .bind(owner)
            .bind(issuer)
            .execute(&mut *tx)
            .await?;
        let generation = sqlx::query_scalar("SELECT generation FROM cloud_accounts WHERE owner = ? AND issuer = ?")
            .bind(owner)
            .bind(issuer)
            .fetch_one(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(generation)
    }
    async fn begin_login(&self, owner: &str, issuer: &str) -> Result<i64, DbError> {
        let mut tx = self.pool.begin().await?;
        sqlx::query("INSERT OR IGNORE INTO cloud_accounts(owner, issuer, state) VALUES (?, ?, 'disconnected')")
            .bind(owner)
            .bind(issuer)
            .execute(&mut *tx)
            .await?;
        let generation = sqlx::query_scalar("UPDATE cloud_accounts SET generation = generation + 1, state = 'disconnected' WHERE owner = ? AND issuer = ? AND state IN ('disconnected', 'reauth_required') RETURNING generation")
            .bind(owner).bind(issuer).fetch_optional(&mut *tx).await?.ok_or_else(conflict)?;
        tx.commit().await?;
        Ok(generation)
    }
    async fn disconnect(&self, owner: &str, issuer: &str) -> Result<CloudAccountRow, DbError> {
        self.invalidate_row(owner, issuer, None, false).await
    }
    async fn invalidate(&self, owner: &str, issuer: &str, expected: Option<i64>, reauth: bool) -> Result<i64, DbError> {
        Ok(self.invalidate_row(owner, issuer, expected, reauth).await?.generation + 1)
    }
    async fn save_pending(&self, p: SaveCloudAccount<'_>) -> Result<(), DbError> {
        let mut tx = self.pool.begin().await?;
        let changed = sqlx::query(
            "UPDATE cloud_accounts SET subject = ?, device_id = ?, provider_id = ?, encrypted = ?, state = 'pending' WHERE owner = ? AND issuer = ? AND generation = ? AND state = 'disconnected'",
        );
        // Insert first: any failure of the CAS below rolls this fresh provider back.
        sqlx::query("INSERT INTO providers(id, user_id, platform, name, base_url, api_key_encrypted, managed_by, models, enabled, capabilities, model_settings, is_full_url, created_at, updated_at) VALUES (?, ?, 'new-api', 'Cloud account', ?, '', 'cloud_account', '[]', 0, '[]', '{}', 0, ?, ?)")
            .bind(p.provider_id).bind(p.owner).bind(p.issuer).bind(openh3_common::now_ms()).bind(openh3_common::now_ms()).execute(&mut *tx).await?;
        if changed
            .bind(p.subject)
            .bind(p.device_id)
            .bind(p.provider_id)
            .bind(p.encrypted)
            .bind(p.owner)
            .bind(p.issuer)
            .bind(p.generation)
            .execute(&mut *tx)
            .await?
            .rows_affected()
            != 1
        {
            return Err(conflict());
        }
        tx.commit().await?;
        Ok(())
    }
    async fn save_active(&self, p: SaveCloudAccount<'_>) -> Result<(), DbError> {
        let mut tx = self.pool.begin().await?;
        if !matches!(p.state, "pending" | "active") {
            return Err(conflict());
        }
        if sqlx::query("UPDATE cloud_accounts SET encrypted = ?, state = ? WHERE owner = ? AND issuer = ? AND generation = ? AND subject = ? AND device_id = ? AND provider_id = ? AND state IN ('pending','active')")
            .bind(p.encrypted).bind(p.state).bind(p.owner).bind(p.issuer).bind(p.generation).bind(p.subject).bind(p.device_id).bind(p.provider_id).execute(&mut *tx).await?.rows_affected() != 1 { return Err(conflict()); }
        if sqlx::query("UPDATE providers SET enabled = ? WHERE id = ? AND user_id = ? AND managed_by = 'cloud_account'")
            .bind(p.state == "active")
            .bind(p.provider_id)
            .bind(p.owner)
            .execute(&mut *tx)
            .await?
            .rows_affected()
            != 1
        {
            return Err(conflict());
        }
        tx.commit().await?;
        Ok(())
    }
}
