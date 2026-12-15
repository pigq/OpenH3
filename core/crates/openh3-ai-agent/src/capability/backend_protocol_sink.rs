use std::collections::HashMap;
use std::sync::{Arc, RwLock};

use aion_agent::orchestration::ApprovalLookup;
use aion_protocol::events::{ProtocolEvent, ToolCategory, ToolInfo};
use aion_protocol::writer::ProtocolEmitter;
use aion_protocol::{ToolApprovalManager, ToolApprovalResult};
use openh3_common::approval::{
    ApprovalCategory, ApprovalScope, ConfirmationOptionKind, ConfirmationPresentation, command_scope,
};
use openh3_common::{Confirmation, ConfirmationOption, generate_id};
use serde_json::{Value, json};
use tokio::sync::{Mutex, broadcast};

use crate::approval::{ApprovalContext, fingerprint};
use crate::error::AgentError;
use crate::protocol::events::{AcpPermissionEventData, AgentStreamEvent, ToolCallEventData, ToolCallStatus};
use crate::services::document::ReadDocument;

#[derive(Clone)]
struct Pending {
    card: Confirmation,
    request: String,
    fingerprint: String,
    answering: bool,
    cancelled: bool,
}

/// The mapping keys are actual registration names. Its values are bound to the configuration
/// row that supplied the connected server and to the original tool name held by its proxy.
pub(crate) type McpApprovalOrigins = HashMap<String, ApprovalScope>;

pub struct BackendProtocolSink {
    event_tx: broadcast::Sender<AgentStreamEvent>,
    pending: RwLock<HashMap<String, Pending>>,
    answers: Mutex<()>,
    manager: Arc<ToolApprovalManager>,
    context: Option<ApprovalContext>,
    origins: McpApprovalOrigins,
    instance: String,
}

impl BackendProtocolSink {
    pub fn new(
        event_tx: broadcast::Sender<AgentStreamEvent>,
        manager: Arc<ToolApprovalManager>,
        context: Option<ApprovalContext>,
        origins: McpApprovalOrigins,
    ) -> Self {
        Self {
            event_tx,
            pending: RwLock::new(HashMap::new()),
            answers: Mutex::new(()),
            manager,
            context,
            origins,
            instance: generate_id(),
        }
    }

    fn scope(&self, tool: &ToolInfo) -> Option<ApprovalScope> {
        let category = |category| Some(ApprovalScope::Category { category });
        match (tool.category, tool.name.as_str()) {
            (ToolCategory::Info, "Read" | ReadDocument::NAME | "Glob" | "Grep" | "ViewImage") => {
                category(ApprovalCategory::Read)
            }
            (ToolCategory::Edit, "Write" | "Edit") => category(ApprovalCategory::Edit),
            (ToolCategory::Exec, "ExecCommand") => {
                let shell = match tool.args.get("shell") {
                    None | Some(Value::Null) => None,
                    Some(Value::String(shell)) => Some(shell.as_str()),
                    Some(_) => return None,
                };
                command_scope(tool.args.get("cmd")?.as_str()?, shell)
            }
            (ToolCategory::Mcp, name) => self.origins.get(name).cloned(),
            _ => None,
        }
    }

    fn request(&self, msg_id: &str, call_id: &str, occurrence: &str, tool: &ToolInfo) -> Result<Pending, AgentError> {
        let scope = self.scope(tool);
        let unstable_origin = (tool.category == ToolCategory::Mcp && scope.is_none()).then_some(&self.instance);
        let digest = fingerprint(&(
            msg_id,
            call_id,
            &tool.name,
            tool.category,
            &tool.args,
            &scope,
            unstable_origin,
        ))
        .map_err(|e| AgentError::internal(e.to_string()))?;
        let request = fingerprint(&(msg_id, occurrence, call_id)).map_err(|e| AgentError::internal(e.to_string()))?;
        let scope = scope.filter(|s| self.context.is_some() && s.is_valid());
        let mut options = vec![simple_option(
            "proceed_once",
            "messages.confirmation.yesAllowOnce",
            ConfirmationOptionKind::AllowOnce,
        )];
        if let Some(scope) = scope {
            if let ApprovalScope::McpTool {
                server_id, server_name, ..
            } = &scope
            {
                let server = ApprovalScope::McpServer {
                    server_id: server_id.clone(),
                    server_name: server_name.clone(),
                };
                options.push(always_option("proceed_always_tool", scope));
                options.push(always_option("proceed_always_server", server));
            } else {
                options.push(always_option("proceed_always", scope));
            }
        }
        options.push(simple_option(
            "cancel",
            "messages.confirmation.no",
            ConfirmationOptionKind::RejectOnce,
        ));
        if !options
            .iter()
            .any(|option| option.kind == Some(ConfirmationOptionKind::AllowAlways))
        {
            options[0].params = Some(HashMap::from([(
                "persistenceUnavailable".into(),
                "messages.permissionPersistenceUnavailable".into(),
            )]));
        }
        let presentation = self.presentation(tool);
        let card = Confirmation {
            id: generate_id(),
            call_id: call_id.to_owned(),
            title: Some(presentation.title_key.clone()),
            presentation: Some(presentation),
            action: Some(tool.name.clone()),
            description: tool.description.clone(),
            questions: None,
            command_type: Some(tool.category.to_string()),
            options,
        };
        Ok(Pending {
            card,
            request,
            fingerprint: digest,
            answering: false,
            cancelled: false,
        })
    }

    fn presentation(&self, tool: &ToolInfo) -> ConfirmationPresentation {
        let input = serde_json::to_string_pretty(&tool.args).expect("JSON values serialize");
        let text = |key: &str| {
            tool.args
                .get(key)
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
        };
        let known = match (tool.category, tool.name.as_str()) {
            (ToolCategory::Exec, "ExecCommand") => text("cmd").map(|target| ("run", "execute", target)),
            (ToolCategory::Info, "Read" | ReadDocument::NAME) => {
                text("file_path").map(|target| ("read", "read", target))
            }
            (ToolCategory::Info, "ViewImage") => text("file_path").map(|target| ("image", "read", target)),
            (ToolCategory::Edit, "Write" | "Edit") => text("file_path").map(|target| ("edit", "edit", target)),
            (ToolCategory::Info, "Glob") => text("pattern").map(|target| ("glob", "read", target)),
            (ToolCategory::Info, "Grep") => text("pattern").map(|target| ("grep", "read", target)),
            _ => None,
        };
        let (key, operation, target, detail, label) = if let Some((key, operation, target)) = known {
            // The full command/path/pattern is literal and copyable. Keep every
            // other argument alongside it, including shell, ranges and edits.
            let primary_key = if key == "run" {
                "cmd"
            } else if matches!(key, "glob" | "grep") {
                "pattern"
            } else {
                "file_path"
            };
            let mut extra = tool.args.as_object().cloned().unwrap_or_default();
            extra.remove(primary_key);
            let detail = if extra.is_empty() {
                target.to_owned()
            } else {
                format!(
                    "{target}\n\n{}",
                    serde_json::to_string_pretty(&extra).expect("JSON values serialize")
                )
            };
            (
                key,
                operation,
                target.to_owned(),
                detail,
                if key == "run" {
                    "messages.command"
                } else {
                    "messages.requestDetails"
                },
            )
        } else if tool.category == ToolCategory::Mcp
            && let Some(ApprovalScope::McpTool {
                server_name, tool_name, ..
            }) = self.origins.get(&tool.name)
        {
            let target = format!("{server_name} / {tool_name}");
            (
                "tool",
                "tool",
                target.clone(),
                format!("{target}\n{input}"),
                "messages.requestDetails",
            )
        } else {
            // Category/name heuristics must not turn an unknown action into a
            // recognized command or conceal input when no persistent scope exists.
            ("tool", "tool", tool.name.clone(), input, "messages.requestDetails")
        };
        let concise_target = if target.chars().count() > 120 && detail.contains(&target) {
            format!("{}…", target.chars().take(120).collect::<String>())
        } else {
            target
        };
        ConfirmationPresentation {
            title_key: format!("messages.permissionTitle.{key}"),
            title_params: HashMap::from([("target".into(), concise_target)]),
            operation: operation.into(),
            detail,
            detail_label_key: label.into(),
        }
    }

    pub fn confirmations(&self) -> Vec<Confirmation> {
        self.pending
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .values()
            .filter(|row| !row.cancelled)
            .map(|row| row.card.clone())
            .collect()
    }

    /// Invalidate cards synchronously, leaving the approval channel open
    /// until the turn has observed Stop and dropped the engine future.
    pub(crate) fn cancel_pending(&self) {
        for row in self.pending.write().unwrap_or_else(|e| e.into_inner()).values_mut() {
            row.cancelled = true;
        }
    }

    pub fn clear(&self) {
        let mut pending = self.pending.write().unwrap_or_else(|e| e.into_inner());
        // Once a validated user selection is claimed, it precedes cancellation. Let
        // its durable write finish; cancelling the engine drops its execution receiver.
        pending.retain(|call, row| {
            if row.answering {
                row.cancelled = true;
                true
            } else {
                self.manager.drop_pending(call);
                false
            }
        });
    }

    pub async fn confirm(&self, msg_id: &str, call_id: &str, data: &Value) -> Result<(), AgentError> {
        let _answer = self.answers.lock().await;
        let (request, allowed, scope) = {
            let mut pending = self.pending.write().unwrap_or_else(|e| e.into_inner());
            let Some(row) = pending.get_mut(call_id) else {
                return Ok(());
            }; // A retry after successful delivery.
            if row.cancelled {
                return Err(AgentError::conflict("Tool request is no longer pending"));
            }
            let current_request = match data.get("confirmation_id") {
                Some(id) => id.as_str() == Some(row.card.id.as_str()),
                None => msg_id.strip_prefix("confirmation:") == Some(row.card.id.as_str()),
            };
            if !current_request {
                return Err(AgentError::conflict("This tool request has changed"));
            }
            let option = row
                .card
                .options
                .iter()
                .find(|option| Some(&option.value) == data.get("value"))
                .ok_or_else(|| AgentError::bad_request("Option was not offered for this tool request"))?;
            let allowed = matches!(
                option.kind,
                Some(ConfirmationOptionKind::AllowAlways | ConfirmationOptionKind::AllowOnce)
            );
            let scope = option.approval_scope.clone();
            row.answering = true;
            (row.clone(), allowed, scope)
        };
        // If the caller goes away during I/O, leave the original card retryable.
        let mut claim = AnswerClaim {
            sink: self,
            call_id,
            card_id: &request.card.id,
        };
        if let Some(ctx) = &self.context {
            ctx.record_decision(&request.request, &request.fingerprint, allowed, scope.as_ref())
                .await
                .map_err(|e| AgentError::internal(e.to_string()))?;
        }
        let mut pending = self.pending.write().unwrap_or_else(|e| e.into_inner());
        if pending.get(call_id).is_none_or(|p| p.card.id != request.card.id) {
            return Err(AgentError::conflict("Tool request is no longer pending"));
        }
        // Upstream Always records a whole category in a process-local set. Only release
        // this waiter; subsequent requests must look up the current owner's live grants.
        if request.cancelled || pending[call_id].cancelled {
            self.manager.drop_pending(call_id);
        } else {
            self.manager.resolve(call_id, answer(allowed));
        }
        pending.remove(call_id);
        claim.card_id = "";
        Ok(())
    }

    pub fn approved(&self, scope: &ApprovalScope) -> bool {
        self.context.as_ref().is_some_and(|c| c.is_approved(scope))
    }
}

struct AnswerClaim<'a> {
    sink: &'a BackendProtocolSink,
    call_id: &'a str,
    card_id: &'a str,
}

impl Drop for AnswerClaim<'_> {
    fn drop(&mut self) {
        if !self.card_id.is_empty() {
            let mut rows = self.sink.pending.write().unwrap_or_else(|e| e.into_inner());
            if let Some(row) = rows.get_mut(self.call_id)
                && row.card.id == self.card_id
            {
                if row.cancelled {
                    self.sink.manager.drop_pending(self.call_id);
                    rows.remove(self.call_id);
                } else {
                    row.answering = false;
                }
            }
        }
    }
}

fn answer(allowed: bool) -> ToolApprovalResult {
    if allowed {
        ToolApprovalResult::Approved
    } else {
        ToolApprovalResult::Denied {
            reason: "User denied the tool request".into(),
        }
    }
}

fn simple_option(value: &str, label: &str, kind: ConfirmationOptionKind) -> ConfirmationOption {
    ConfirmationOption {
        label: label.into(),
        value: json!(value),
        params: None,
        kind: Some(kind),
        approval_scope: None,
    }
}

fn always_option(value: &str, scope: ApprovalScope) -> ConfirmationOption {
    ConfirmationOption {
        label: scope.label().into(),
        value: json!(value),
        params: Some(scope.params()),
        kind: Some(ConfirmationOptionKind::AllowAlways),
        approval_scope: Some(scope),
    }
}

#[async_trait::async_trait]
impl ApprovalLookup for BackendProtocolSink {
    async fn decision(
        &self,
        msg_id: &str,
        call_id: &str,
        occurrence: &str,
        tool: &ToolInfo,
    ) -> Option<ToolApprovalResult> {
        let ctx = self.context.as_ref()?;
        let request = self.request(msg_id, call_id, occurrence, tool).ok()?;
        match ctx.prior_decision(&request.request, &request.fingerprint).await {
            Ok(Some(allowed)) => Some(answer(allowed)),
            Ok(None) => self
                .scope(tool)
                .filter(|scope| ctx.is_approved(scope))
                .map(|_| answer(true)),
            Err(crate::approval::ApprovalError::Storage(openh3_db::DbError::NotFound(_))) => {
                tracing::info!("Native permission denied after conversation ownership changed");
                Some(ToolApprovalResult::Denied {
                    reason: "Conversation is no longer available to this account".into(),
                })
            }
            Err(_) => {
                tracing::warn!("Native approval receipt lookup failed; requesting confirmation");
                None
            }
        }
    }
    fn emit_request(&self, msg_id: &str, call_id: &str, occurrence: &str, tool: &ToolInfo) -> std::io::Result<()> {
        let request = self
            .request(msg_id, call_id, occurrence, tool)
            .map_err(std::io::Error::other)?;
        let mut pending = self.pending.write().unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = pending.get(call_id) {
            return if existing.request == request.request && existing.fingerprint == request.fingerprint {
                Ok(())
            } else {
                Err(std::io::Error::other("Conflicting pending tool request"))
            };
        }
        let card = request.card.clone();
        pending.insert(call_id.to_owned(), request);
        let _ = self
            .event_tx
            .send(AgentStreamEvent::AcpPermission(AcpPermissionEventData::Confirmation(
                card,
            )));
        Ok(())
    }
}

impl ProtocolEmitter for BackendProtocolSink {
    fn emit(&self, event: &ProtocolEvent) -> std::io::Result<()> {
        match event {
            ProtocolEvent::ToolRequest { msg_id, call_id, tool } => {
                return self.emit_request(msg_id, call_id, "protocol", tool);
            }
            ProtocolEvent::ToolCancelled { call_id, reason, .. } => {
                self.pending.write().unwrap_or_else(|e| e.into_inner()).remove(call_id);
                let _ = self.event_tx.send(AgentStreamEvent::ToolCall(ToolCallEventData {
                    call_id: call_id.clone(),
                    name: format!("cancelled: {reason}"),
                    args: Value::Null,
                    status: ToolCallStatus::Error,
                    input: None,
                    output: None,
                    description: None,
                    parent_call_id: None,
                }));
            }
            _ => {}
        }
        Ok(())
    }
}

#[cfg(test)]
#[path = "backend_protocol_sink_test.rs"]
mod tests;
