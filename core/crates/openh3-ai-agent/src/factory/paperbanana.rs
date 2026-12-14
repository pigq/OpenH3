//! Only the desktop composition root can supply a live, conversation-bound runner.
use aion_protocol::events::ToolCategory;
use aion_tools::Tool;
use aion_types::tool::{JsonSchema, ToolResult};
use async_trait::async_trait;
use serde_json::{Value, json};
use std::path::Path;

#[async_trait]
pub trait PaperBananaFactory: Send + Sync {
    async fn bind(&self, owner: &str, conversation: &str, workspace: &Path) -> Option<Box<dyn PaperBananaSession>>;
}

#[async_trait]
pub trait PaperBananaSession: Send + Sync {
    async fn invoke(&self, input: Value) -> Result<Value, &'static str>;
}

pub(super) struct PaperBananaTool(pub Box<dyn PaperBananaSession>);

#[async_trait]
impl Tool for PaperBananaTool {
    fn name(&self) -> &str {
        "openh3_paperbanana"
    }
    fn description(&self) -> &str {
        "Paper Figures only. Follow the paperbanana skill. Use action=quote for account availability, model prices and a single-use quote_id before setup. Use action=run with that quote_id and two UTF-8 workspace file paths. Paid. Never automatically retry. Plot runs execute unsandboxed generated Python and require explicit user consent each time."
    }
    fn input_schema(&self) -> JsonSchema {
        json!({"type":"object","additionalProperties":false,"required":["action"],"properties":{
            "action":{"type":"string","enum":["quote","run"]},
            "task":{"type":"string","enum":["diagram","plot"],"description":"Quote only. Default diagram."},
            "full":{"type":"boolean","description":"Quote only. Default false (one candidate)."},
            "retrieve":{"type":"boolean","description":"Quote only. Default true. Disable only on explicit request."},
            "text_model":{"type":"string","description":"Quote only. Optional exact account ID."},
            "image_model":{"type":"string","description":"Quote only. Optional exact account ID for diagrams."},
            "quote_id":{"type":"string","description":"Run only. Use once, within 30 minutes."},
            "content_file":{"type":"string","description":"Run only. Workspace-relative UTF-8 text file."},
            "caption_file":{"type":"string","description":"Run only. Workspace-relative UTF-8 text file."},
            "allow_plot_code":{"type":"boolean","description":"Run only. True only after explicit plot permission."}
        }})
    }
    fn is_concurrency_safe(&self, _: &Value) -> bool {
        false
    }
    fn category(&self) -> ToolCategory {
        ToolCategory::Exec
    }
    async fn execute(&self, input: Value) -> ToolResult {
        match self.0.invoke(input).await {
            Ok(value) => ToolResult {
                content: value.to_string(),
                is_error: false,
            },
            Err(code) => ToolResult {
                content: code.to_owned(),
                is_error: true,
            },
        }
    }
}
