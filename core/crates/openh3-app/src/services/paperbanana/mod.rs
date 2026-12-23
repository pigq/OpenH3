//! Native desktop-only Paper Figures tool. Nothing is mounted on HTTP or MCP.
//! An in-memory quote belongs to one assistant instance and can start one child.
use async_trait::async_trait;
use openh3_ai_agent::factory::paperbanana::{PaperBananaFactory, PaperBananaSession};
use openh3_api_types::{CloudAccountModel, CloudMediaKind, CloudMediaMode, CloudMediaModelV2};
use openh3_auth::RateLimiter;
use openh3_db::IConversationRepository;
use openh3_system::provider::cloud_account::{CloudAccountError, CloudAccountService};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::sync::Mutex;
use uuid::Uuid;

mod approval;
mod worker;
use worker::read_input;
#[cfg(test)]
use worker::{Frame, new_output};

#[cfg(test)]
mod integration;
#[cfg(test)]
mod tests;

type Result<T> = std::result::Result<T, &'static str>;
const OWNER: &str = "system_default_user";
const TEXT: &str = "gpt-6.1-sol";

// The worker subtracts its explicit output budget from this planning window.
fn paper_context(model: &CloudAccountModel) -> u64 {
    let output = CloudAccountService::paper_output_limit(model);
    openh3_ai_agent::managed::input_budget(&model.model_id, model.context_limit, output) + output
}
const IMAGE: &str = "nano-banana-2";
const REQUOTE: &str = "PAPERBANANA_QUOTE_EXPIRED_OR_USED";
const SCOPE: &str = "PAPERBANANA_DESKTOP_ASSISTANT_REQUIRED";
const LOGIN: &str = "CLOUD_AUTH_REQUIRED";

#[derive(Clone)]
struct Desktop {
    root: PathBuf,
    approval: Arc<approval::Approval>,
    account: Arc<CloudAccountService>,
    conversations: Arc<dyn IConversationRepository>,
    limiter: Arc<RateLimiter>,
}

pub(super) fn desktop_factory(
    local: bool,
    capability: Option<Arc<str>>,
    account: Arc<CloudAccountService>,
    conversations: Arc<dyn IConversationRepository>,
    limiter: Arc<RateLimiter>,
) -> Option<Arc<dyn PaperBananaFactory>> {
    let root = PathBuf::from(std::env::var_os("OPENH3_PAPERBANANA_ROOT")?);
    let key = capability?;
    (local && root.is_absolute()).then(|| {
        Arc::new(Desktop {
            root,
            approval: Arc::new(approval::Approval::desktop(key)),
            account,
            conversations,
            limiter,
        }) as _
    })
}

impl Desktop {
    async fn permits(&self, conversation: &str) -> bool {
        let Ok(Some(snapshot)) = self.conversations.get_assistant_snapshot(OWNER, conversation).await else {
            return false;
        };
        if snapshot.assistant_id != "paper-figures" || snapshot.assistant_source != "builtin" {
            return false;
        }
        let Ok(Some(row)) = self.conversations.get(OWNER, conversation).await else {
            return false;
        };
        let Ok(Value::Object(extra)) = serde_json::from_str(&row.extra) else {
            return false;
        };
        matches!(row.source.as_deref(), Some("openh3" | "aionui"))
            && row.channel_chat_id.is_none()
            && extra.get("creation_request").is_none_or(Value::is_null)
            && extra.get("cronJobId").is_none_or(Value::is_null)
            && !extra
                .get("disabled_skill_ids")
                .and_then(Value::as_array)
                .is_some_and(|ids| ids.iter().any(|id| id == "paperbanana"))
    }
}

#[async_trait]
impl PaperBananaFactory for Desktop {
    async fn bind(&self, owner: &str, conversation: &str, workspace: &Path) -> Option<Box<dyn PaperBananaSession>> {
        if owner != OWNER || !workspace.is_absolute() || !self.permits(conversation).await {
            return None;
        }
        Some(Box::new(Session {
            desktop: self.clone(),
            conversation: conversation.into(),
            workspace: workspace.to_owned(),
            pending: Mutex::new(None),
        }))
    }
}

struct Session {
    desktop: Desktop,
    conversation: String,
    workspace: PathBuf,
    pending: Mutex<Option<Quote>>,
}

#[derive(Deserialize, Default, Clone, Copy, PartialEq)]
#[serde(rename_all = "snake_case")]
enum Task {
    #[default]
    Diagram,
    Plot,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
enum Action {
    Quote {
        #[serde(default)]
        task: Task,
        #[serde(default)]
        full: bool,
        retrieve: Option<bool>,
        text_model: Option<String>,
        image_model: Option<String>,
    },
    Run {
        quote_id: String,
        content_file: String,
        caption_file: String,
        #[serde(default)]
        allow_plot_code: bool,
    },
}

struct Job {
    task: Task,
    candidates: usize,
    rounds: usize,
    retrieve: bool,
}
impl Job {
    fn new(task: Task, full: bool, retrieve: bool) -> Self {
        Self {
            task,
            candidates: if full { 10 } else { 1 },
            rounds: if full { 3 } else { 2 },
            retrieve,
        }
    }
    fn budget(&self) -> (usize, usize) {
        let revisions = self.candidates * (1 + self.rounds);
        let text = usize::from(self.retrieve) + self.candidates * (2 + self.rounds);
        if self.task == Task::Plot {
            (text + revisions, 0)
        } else {
            (text, revisions)
        }
    }
    fn consent(&self, allow: bool) -> Result<()> {
        if self.task == Task::Plot && !allow {
            return Err("PLOT_CONSENT_REQUIRED");
        }
        Ok(())
    }
}

struct Quote {
    id: String,
    created: Instant,
    binding: String,
    job: Job,
    text: CloudAccountModel,
    image: Option<CloudMediaModelV2>,
}
impl Quote {
    fn max_refs(&self) -> u32 {
        self.image
            .as_ref()
            .filter(|model| model.modes.contains(&CloudMediaMode::ImageEdit))
            .and_then(|model| model.image_input.as_ref())
            .filter(|input| input.mime_types.iter().any(|mime| mime == "image/jpeg"))
            .map_or(0, |input| input.max_count.min(4))
    }
}

fn failure(error: CloudAccountError) -> &'static str {
    use CloudAccountError::*;
    match error {
        Authentication => LOGIN,
        Conflict | MediaAccountChanged => "CLOUD_MEDIA_ACCOUNT_CHANGED",
        MediaQuota => "CLOUD_MEDIA_QUOTA",
        RateLimited { .. } | MediaRateLimited { .. } => "CLOUD_RATE_LIMITED",
        MediaModelUnavailable | MediaCapabilityUnsupported => "CLOUD_MEDIA_MODEL_UNAVAILABLE",
        Input | MediaInputInvalid | MediaReferenceTooLarge => "CLOUD_INPUT_INVALID",
        Policy => "CLOUD_POLICY",
        MediaCatalogV2Unavailable => "CLOUD_MEDIA_CATALOG_V2_UNAVAILABLE",
        Protocol | MediaProtocol => "CLOUD_PROTOCOL",
        _ => "CLOUD_REQUEST_FAILED",
    }
}

#[async_trait]
impl PaperBananaSession for Session {
    async fn invoke(&self, input: Value) -> Result<Value> {
        if !self.desktop.permits(&self.conversation).await {
            return Err(SCOPE);
        }
        let mut pending = self.pending.try_lock().map_err(|_| "PAPERBANANA_BUSY")?;
        match serde_json::from_value(input).map_err(|_| "PAPERBANANA_INVALID_INPUT")? {
            Action::Quote {
                task,
                full,
                retrieve,
                text_model,
                image_model,
            } => {
                *pending = None;
                let job = Job::new(task, full, retrieve.unwrap_or(true));
                let (quote, view) = self.quote(job, text_model, image_model).await?;
                *pending = quote;
                Ok(view)
            }
            Action::Run {
                quote_id,
                content_file,
                caption_file,
                allow_plot_code,
            } => {
                let quote = pending
                    .take()
                    .filter(|q| q.id == quote_id && q.created.elapsed() < Duration::from_secs(1800))
                    .ok_or(REQUOTE)?;
                quote.job.consent(allow_plot_code)?;
                self.check_binding(&quote.binding).await?;
                let content = read_input(&self.workspace, &content_file, 96 * 1024).await?;
                let caption = read_input(&self.workspace, &caption_file, 8192).await?;
                // The general agent approval policy (including auto-approve) cannot grant
                // this permission. Inputs, account and budget are fixed before asking.
                self.desktop
                    .approval
                    .confirm(&quote, content.len() + caption.len())
                    .await?;
                if quote.created.elapsed() >= Duration::from_secs(1800) {
                    return Err(REQUOTE);
                }
                self.check_binding(&quote.binding).await?;
                if !self.desktop.permits(&self.conversation).await {
                    return Err(SCOPE);
                }
                self.run(quote, content, caption).await
            }
        }
    }
}

impl Session {
    async fn check_binding(&self, binding: &str) -> Result<()> {
        if self
            .desktop
            .account
            .media_session(OWNER)
            .await
            .map_err(failure)?
            .binding
            != binding
        {
            return Err("CLOUD_MEDIA_ACCOUNT_CHANGED");
        }
        Ok(())
    }

    async fn quote(
        &self,
        job: Job,
        text_model: Option<String>,
        image_model: Option<String>,
    ) -> Result<(Option<Quote>, Value)> {
        let service = &self.desktop.account;
        let binding = service.media_session(OWNER).await.map_err(failure)?.binding;
        let texts = service.paper_models(OWNER, &binding).await.map_err(failure)?;
        let images: Vec<_> = if job.task == Task::Diagram {
            service
                .media_models_v2(OWNER)
                .await
                .map_err(failure)?
                .models
                .into_iter()
                .filter(|m| m.kind == CloudMediaKind::Image && m.modes.contains(&CloudMediaMode::TextToImage))
                .collect()
        } else {
            if image_model.is_some() {
                return Err("PLOT_TEXT_ONLY");
            }
            Vec::new()
        };
        self.check_binding(&binding).await?;
        let text = texts
            .iter()
            .find(|m| m.model_id == text_model.as_deref().unwrap_or(TEXT));
        let image = images
            .iter()
            .find(|m| m.model_id == image_model.as_deref().unwrap_or(IMAGE));
        let (text_calls, image_calls) = job.budget();
        // Omit gateway evidence, credentials, internal identity and device fields.
        let mut view = json!({
            "text_models":texts.iter().map(|m| &m.model_id).collect::<Vec<_>>(),
            "image_models":images.iter().map(|m| json!({"id":m.model_id, "price":m.price, "modes":m.modes})).collect::<Vec<_>>(),
            "max_text_calls":text_calls, "max_image_calls":image_calls,
            "text":text.map(|m| json!({"id":m.model_id, "quotes":m.quotes, "context":paper_context(m), "max_output":CloudAccountService::paper_output_limit(m)})),
            "image":image.map(|m| json!({"id":m.model_id, "price":m.price, "sizes":m.sizes, "ratios":m.ratios})),
            "estimate_only":true,
        });
        let Some(text) = text.filter(|_| job.task == Task::Plot || image.is_some()) else {
            view["error"] = "PAPERBANANA_MODEL_UNAVAILABLE".into();
            return Ok((None, view));
        };
        let quote = Quote {
            id: Uuid::now_v7().to_string(),
            created: Instant::now(),
            job,
            binding,
            text: text.clone(),
            image: image.cloned(),
        };
        view["quote_id"] = quote.id.clone().into();
        view["max_style_references"] = quote.max_refs().into();
        Ok((Some(quote), view))
    }
}
