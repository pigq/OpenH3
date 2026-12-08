use openh3_common::approval::{ApprovalCategory, ApprovalScope, command_scope};
use openh3_session::SessionEvent;
use serde_json::Value;
use std::collections::HashMap;

#[derive(Default)]
pub(crate) struct ScopeResolver {
    pub backend: String,
    pub configured_servers: HashMap<String, String>,
}

impl ScopeResolver {
    /// Only protocol fields produced by the selected adapter enter this function.
    pub fn scope(&self, event: &SessionEvent, mode: Option<&str>) -> Option<ApprovalScope> {
        if mode.is_some_and(|mode| !matches!(mode, "default" | "auto" | "acceptEdits" | "accept-edits")) {
            return None;
        }
        let SessionEvent::Permission {
            kind: openh3_session::PermissionKind::Tool,
            tool_name: Some(name),
            input: Some(args),
            metadata,
            ..
        } = event
        else {
            return None;
        };
        match self.backend.as_str() {
            "claude" => {
                // @anthropic-ai/claude-agent-sdk 0.3.332 sdk.d.ts SDKControlPermissionRequest:
                // a safety check, explicit ask rule, plugin ask, or escalated access requires a human.
                let guard = metadata.as_ref()?;
                if guard.get("rememberable") != Some(&Value::Bool(true)) {
                    return None;
                }
                if let Some(server) = guard.get("mcp_server") {
                    let server_name = server.get("name")?.as_str()?;
                    if server.get("source")?.as_str()? != "dynamic" || server_name.is_empty() {
                        return None;
                    }
                    let tool_name = name
                        .strip_prefix("mcp__")?
                        .strip_prefix(server_name)?
                        .strip_prefix("__")?;
                    if tool_name.is_empty()
                        || !tool_name
                            .bytes()
                            .all(|c| c.is_ascii_alphanumeric() || b"_-.".contains(&c))
                    {
                        return None;
                    }
                    return Some(ApprovalScope::McpTool {
                        server_id: self.configured_servers.get(server_name)?.clone(),
                        server_name: server_name.to_owned(),
                        tool_name: tool_name.to_owned(),
                    });
                }
                match name.as_str() {
                    "Read" | "Glob" | "Grep" => category(ApprovalCategory::Read),
                    "Edit" | "Write" => category(ApprovalCategory::Edit),
                    "WebFetch" => category(ApprovalCategory::Fetch),
                    "Bash"
                        if !args
                            .get("dangerouslyDisableSandbox")
                            .is_some_and(|v| v != &Value::Bool(false)) =>
                    {
                        command_scope(
                            args.get("command")?.as_str()?,
                            args.get("shell").and_then(Value::as_str),
                        )
                    }
                    _ => None,
                }
            }
            "codex" => {
                // codex-cli 0.170.0 generated CommandExecutionRequestApprovalParams and
                // FileChangeRequestApprovalParams: network, stdin, and expanded permissions
                // are different approvals from a plain executable or an ordinary edit.
                if !args.is_object()
                    || ["additionalPermissions", "networkApprovalContext", "grantRoot"]
                        .iter()
                        .any(|key| args.get(key).is_some_and(|v| !v.is_null()))
                {
                    return None;
                }
                match name.as_str() {
                    "CommandExecution"
                        if args.get("kind").is_none_or(|v| v == "command")
                            && args.get("availableDecisions").is_none_or(|v| {
                                v.is_null() || v.as_array().is_some_and(|a| a.iter().any(|d| d == "accept"))
                            }) =>
                    {
                        command_scope(args.get("command")?.as_str()?, None)
                    }
                    "FileChange" => category(ApprovalCategory::Edit),
                    _ => None,
                }
            }
            "antigravity" => match name.as_str() {
                "view_file" => category(ApprovalCategory::Read),
                "run_command" => command_scope(args.get("CommandLine")?.as_str()?, None),
                // The production hook uses agy's global/plugin MCP config, not the Core catalog.
                _ => None,
            },
            _ => None,
        }
    }
}

fn category(category: ApprovalCategory) -> Option<ApprovalScope> {
    Some(ApprovalScope::Category { category })
}
