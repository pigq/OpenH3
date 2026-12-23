use aion_protocol::events::ToolCategory;
use aion_providers::{LlmProvider, ProviderError};
use aion_tools::Tool;
use aion_types::llm::{LlmEvent, LlmRequest};
use aion_types::tool::{JsonSchema, ToolDef, ToolResult};
use async_trait::async_trait;
use serde_json::{Value, json};
use std::sync::{Arc, RwLock};

/// Exact tools exposed by the engine to the model on its latest request.
pub(super) type CapabilitySnapshot = Arc<RwLock<Vec<ToolDef>>>;
pub(super) struct SessionCapabilities(pub CapabilitySnapshot);

/// Observe the engine's final tool selection instead of duplicating its model,
/// plan-mode and tool-policy filters at the registry boundary.
pub(super) struct CapabilityProvider {
    pub inner: Arc<dyn LlmProvider>,
    pub snapshot: CapabilitySnapshot,
}

#[async_trait]
impl LlmProvider for CapabilityProvider {
    fn is_managed(&self) -> bool {
        self.inner.is_managed()
    }

    fn configure_compaction(&self, config: &mut aion_config::compact::CompactConfig) {
        self.inner.configure_compaction(config);
    }

    async fn authorize_tool(&self, requires_images: bool) -> Result<(), ProviderError> {
        self.inner.authorize_tool(requires_images).await
    }

    async fn stream(&self, request: &LlmRequest) -> Result<tokio::sync::mpsc::Receiver<LlmEvent>, ProviderError> {
        if let Ok(mut tools) = self.snapshot.write() {
            *tools = request.tools.clone();
        }
        tracing::info!(
            tool_count = request.tools.len(),
            local_workflow_resolver = request
                .tools
                .iter()
                .any(|tool| tool.name.ends_with("openh3_comfy_resolve_workflow")),
            local_media_generation = request
                .tools
                .iter()
                .any(|tool| tool.name.ends_with("openh3_comfy_generate")),
            session_capabilities = request
                .tools
                .iter()
                .any(|tool| tool.name == "openh3_session_capabilities"),
            "Observed model-request tool availability"
        );
        self.inner.stream(request).await
    }
}

#[async_trait]
impl Tool for SessionCapabilities {
    fn name(&self) -> &str {
        "openh3_session_capabilities"
    }
    fn description(&self) -> &str {
        "Inspect tools and exact schemas available to the current model on this request, after model capability and session policy filtering. Search with an exact tool name, keyword or natural-language query; matching terms are ranked with tool names first. Availability does not grant permission or prove network reachability. If ViewImage is absent, do not claim to see image contents or ask to restore an unexposed tool; report image viewing as unavailable on this request and check model capability settings or tool policy to identify the cause. Never fabricate tool names or bypass a denied permission."
    }
    fn input_schema(&self) -> JsonSchema {
        json!({"type":"object","properties":{"query":{"type":"string"}},"additionalProperties":false})
    }
    fn is_concurrency_safe(&self, _input: &Value) -> bool {
        true
    }
    fn category(&self) -> ToolCategory {
        ToolCategory::Info
    }
    async fn execute(&self, input: Value) -> ToolResult {
        let raw_query = input["query"].as_str().unwrap_or("");
        let mut query = raw_query[..raw_query.floor_char_boundary(256)].trim().to_lowercase();
        query.truncate(query.floor_char_boundary(256));
        let mut terms = Vec::new();
        for term in query.split(|character: char| !character.is_alphanumeric() && character != '_' && character != '-')
        {
            if !term.is_empty() && !terms.contains(&term) {
                terms.push(term);
                if terms.len() == 16 {
                    break;
                }
            }
        }
        let Ok(definitions) = self.0.read() else {
            return ToolResult {
                content: "SESSION_CAPABILITIES_UNAVAILABLE".into(),
                is_error: true,
            };
        };
        let mut ranked: Vec<_> = definitions
            .iter()
            .filter_map(|tool| {
                let name = tool.name.to_lowercase();
                let description = tool.description.to_lowercase();
                let name_match = name.contains(&query);
                let score: usize = terms
                    .iter()
                    .map(|term| usize::from(name.contains(term)) * 4 + usize::from(description.contains(term)))
                    .sum();
                (query.is_empty() || name_match || description.contains(&query) || score > 0)
                    .then_some((tool, (name == query, name_match, score)))
            })
            .collect();
        ranked.sort_by_key(|item| std::cmp::Reverse(item.1));
        let matched_count = ranked.len();
        let matches: Vec<Value> = ranked.into_iter()
            .take(80)
            .map(|(tool, _)| if query.is_empty() { json!({"name":tool.name,"deferred":tool.deferred}) }
                else { json!({"name":tool.name,"description":tool.description,"parameters":tool.input_schema,"deferred":tool.deferred}) })
            .collect();
        ToolResult { content: json!({"scope":"current-model-request", "tools":matches,"availableCount":definitions.len(),"matchedCount":matched_count,"truncated":matched_count > 80,"queryHint":"Use one keyword or exact tool name to narrow results. No search match does not prove that the session has no tools. Queries use at most 256 UTF-8 bytes and 16 distinct terms.","permissionPolicy":"current runtime approvals apply; this tool grants nothing","networkHealth":"not probed","snapshot":"observed on latest model request"}).to_string(), is_error:false }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn reports_observed_tools_and_updated_snapshot_without_inventing_search() {
        let snapshot = Arc::new(RwLock::new(vec![ToolDef {
            name: "ExecCommand".into(),
            description: "shell".into(),
            input_schema: json!({"required":["cmd"]}),
            deferred: false,
        }]));
        let tool = SessionCapabilities(snapshot.clone());
        let result: Value = serde_json::from_str(&tool.execute(json!({"query":"ExecCommand"})).await.content).unwrap();
        assert_eq!(result["tools"][0]["parameters"]["required"][0], "cmd");
        let result: Value = serde_json::from_str(&tool.execute(json!({"query":"web"})).await.content).unwrap();
        assert_eq!(result["tools"], json!([]));
        snapshot.write().unwrap().clear();
        let result: Value = serde_json::from_str(&tool.execute(json!({})).await.content).unwrap();
        assert_eq!(result["availableCount"], 0);
    }

    #[tokio::test]
    async fn natural_language_query_finds_and_prioritizes_workflow_resolver() {
        let mut definitions: Vec<ToolDef> = (0..85)
            .map(|index| ToolDef {
                name: format!("browser_{index}"),
                description: "Browser tools for local pages".into(),
                input_schema: json!({"type":"object"}),
                deferred: false,
            })
            .collect();
        definitions.push(ToolDef {
            name: "openh3_comfy_resolve_workflow".into(),
            description: "Resolve a compatible workflow profile for local ComfyUI video generation".into(),
            input_schema: json!({"required":["input"]}),
            deferred: false,
        });
        let tool = SessionCapabilities(Arc::new(RwLock::new(definitions)));
        let result: Value = serde_json::from_str(
            &tool
                .execute(json!({
                    "query":"local ComfyUI video generation workflow resolve profile status tools"
                }))
                .await
                .content,
        )
        .unwrap();

        assert_eq!(result["tools"][0]["name"], "openh3_comfy_resolve_workflow");
        assert_eq!(result["tools"][0]["parameters"]["required"][0], "input");
        assert_eq!(result["matchedCount"], 86);
        assert_eq!(result["tools"].as_array().unwrap().len(), 80);
        assert_eq!(result["truncated"], true);
    }

    #[tokio::test]
    async fn exact_name_precedes_description_matches_and_empty_query_lists_inventory() {
        let tool = SessionCapabilities(Arc::new(RwLock::new(vec![
            ToolDef {
                name: "browser_help".into(),
                description: "Documentation for openh3_comfy_resolve_workflow".into(),
                input_schema: json!({"type":"object"}),
                deferred: false,
            },
            ToolDef {
                name: "openh3_comfy_resolve_workflow".into(),
                description: "Resolve a workflow".into(),
                input_schema: json!({"type":"object"}),
                deferred: false,
            },
        ])));
        let result: Value = serde_json::from_str(
            &tool
                .execute(json!({
                    "query":"OPENH3_COMFY_RESOLVE_WORKFLOW"
                }))
                .await
                .content,
        )
        .unwrap();
        assert_eq!(result["tools"][0]["name"], "openh3_comfy_resolve_workflow");
        let result: Value = serde_json::from_str(&tool.execute(json!({"query":"   "})).await.content).unwrap();
        assert_eq!(result["matchedCount"], 2);
        assert_eq!(result["truncated"], false);
        assert_eq!(result["tools"][0]["name"], "browser_help");
        assert!(result["tools"][0].get("parameters").is_none());
        let result: Value = serde_json::from_str(&tool.execute(json!({"query":"unavailable"})).await.content).unwrap();
        assert_eq!(result["tools"], json!([]));
        assert_eq!(result["availableCount"], 2);
        assert!(result["queryHint"].as_str().unwrap().contains("exact tool name"));
    }

    #[tokio::test]
    async fn long_query_preserves_utf8_boundary_and_ignores_terms_beyond_limit() {
        let tool = SessionCapabilities(Arc::new(RwLock::new(vec![
            ToolDef {
                name: "openh3_comfy_resolve_workflow".into(),
                description: "Resolve workflows".into(),
                input_schema: json!({"type":"object"}),
                deferred: false,
            },
            ToolDef {
                name: "browser".into(),
                description: "Browser pages".into(),
                input_schema: json!({"type":"object"}),
                deferred: false,
            },
        ])));
        let query = format!("resolve_workflow{}🦀 browser", " ".repeat(239));
        let result: Value = serde_json::from_str(&tool.execute(json!({"query":query})).await.content).unwrap();
        assert_eq!(result["tools"][0]["name"], "openh3_comfy_resolve_workflow");
        assert_eq!(result["matchedCount"], 1);
    }
}
