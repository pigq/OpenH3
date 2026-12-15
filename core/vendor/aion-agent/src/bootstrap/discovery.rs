//! The search result selects definitions for the next request. We never repeat a
//! large schema in tool output or interpret arbitrary tool output as a selection.
use std::collections::VecDeque;
use std::sync::{Arc, RwLock};

use aion_protocol::events::ToolCategory;
use aion_tools::{Tool, registry::ToolRegistry};
use aion_types::tool::ToolResult;
use async_trait::async_trait;
use serde_json::{Value, json};

const PAGE: usize = 6;
const ACTIVE: usize = PAGE * 2;

struct Entry {
    name: String,
    lower: String,
    description: String,
}

#[derive(Default)]
struct Index {
    entries: Vec<Entry>,
    selected: VecDeque<String>,
}

#[derive(Clone, Default)]
pub(crate) struct Discovery(Arc<RwLock<Index>>);

impl Discovery {
    /// Index metadata only at bootstrap or after a change of policy.
    pub fn refresh(&self, registry: &ToolRegistry, allowed: impl Fn(&dyn Tool) -> bool) {
        let mut index = self.0.write().unwrap_or_else(|e| e.into_inner());
        index.entries = registry
            .tool_names()
            .into_iter()
            .filter_map(|name| {
                let tool = registry.get(&name)?;
                allowed(tool).then(|| Entry {
                    lower: name.to_lowercase(),
                    name,
                    description: tool.description().to_lowercase(),
                })
            })
            .collect();
        index.selected.clear();
    }

    pub fn reset(&self) {
        self.0.write().unwrap_or_else(|e| e.into_inner()).selected.clear();
    }

    pub fn selected(&self) -> VecDeque<String> {
        self.0.read().unwrap_or_else(|e| e.into_inner()).selected.clone()
    }
}

#[async_trait]
impl Tool for Discovery {
    fn name(&self) -> &str {
        "ToolSearch"
    }
    fn description(&self) -> &str {
        "Find on-demand tools using an exact name or short keyword (e.g. image, video, browser, install). Use * to list available names. Up to six matched schemas load on the next model request for this task. No tool executes and no permission changes."
    }
    fn input_schema(&self) -> Value {
        json!({"type":"object","required":["query"],"additionalProperties":false,
            "properties":{"query":{"type":"string","minLength":1,"maxLength":256},
                "offset":{"type":"integer","minimum":0}}})
    }
    fn category(&self) -> ToolCategory {
        ToolCategory::Info
    }
    fn is_concurrency_safe(&self, _: &Value) -> bool {
        true
    }
    async fn execute(&self, input: Value) -> ToolResult {
        let Some(query) = input["query"]
            .as_str()
            .map(str::trim)
            .filter(|q| !q.is_empty() && q.chars().count() <= 256)
        else {
            return ToolResult {
                content: "Expected a query of 1 to 256 characters.".into(),
                is_error: true,
            };
        };
        let query = query.to_lowercase();
        let offset = input["offset"].as_u64().unwrap_or(0) as usize;
        let mut index = self.0.write().unwrap_or_else(|e| e.into_inner());
        let listing = query == "*";
        let mut ranked: Vec<_> = index
            .entries
            .iter()
            .filter_map(|entry| {
                let exact = entry.lower == query;
                let score: usize = query
                    .split_whitespace()
                    .take(12)
                    .map(|term| {
                        usize::from(entry.lower.contains(term)) * 4 + usize::from(entry.description.contains(term))
                    })
                    .sum();
                (listing || score > 0).then_some((&entry.name, (exact, entry.lower.contains(&query), score)))
            })
            .collect();
        ranked.sort_by(|(a, left), (b, right)| right.cmp(left).then(a.cmp(b)));
        if ranked.first().is_some_and(|(_, score)| score.0) {
            ranked.truncate(1);
        }
        let total = ranked.len();
        let matches: Vec<_> = ranked
            .into_iter()
            .skip(offset)
            .take(if listing { 50 } else { PAGE })
            .map(|(name, _)| name.clone())
            .collect();
        if matches.is_empty() {
            return ToolResult {
                content: "No deferred tools matching this query. Try another keyword or list names with *.".into(),
                is_error: false,
            };
        }
        if !listing {
            for name in &matches {
                index.selected.retain(|n| n != name);
                index.selected.push_front(name.clone());
                index.selected.truncate(ACTIVE);
            }
        }
        let next = offset + matches.len();
        ToolResult {
            content: json!({"names":matches,"loaded":!listing,"nextOffset":(next<total).then_some(next)}).to_string(),
            is_error: false,
        }
    }
}
