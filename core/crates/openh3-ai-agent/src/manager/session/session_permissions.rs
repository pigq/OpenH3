use super::{PERM_ALLOW, PERM_REJECT};
use crate::approval::{ApprovalContext, fingerprint};
use crate::error::AgentError;
use crate::protocol::events::permission::{
    AcpPermissionEventData, AcpPermissionOptionData, AcpPermissionOptionKind, AcpPermissionRequestData,
};
use openh3_common::Confirmation;
use openh3_common::approval::ApprovalScope;
use openh3_session::{PermissionDecision, SessionBackend, SessionEvent};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use uuid::Uuid;

#[path = "permission_scope.rs"]
mod permission_scope;
pub(super) use permission_scope::ScopeResolver;

pub(super) async fn build_policy(
    service: Option<&Arc<crate::approval::UserApprovalService>>,
    user_id: &str,
    conversation_id: &str,
    backend: &str,
    metadata: &openh3_api_types::AgentMetadata,
    configured_servers: HashMap<String, String>,
) -> SessionPermissions {
    let trusted_vendor =
        metadata.agent_source == openh3_api_types::AgentSource::Builtin && metadata.backend.as_deref() == Some(backend);
    let context = match service.filter(|_| trusted_vendor) {
        Some(service) => match service.for_user(user_id, conversation_id, backend).await {
            Ok(context) => Some(context),
            Err(_) => {
                tracing::warn!(
                    conversation_id,
                    "Could not load approval memory; continuing with interactive permissions"
                );
                None
            }
        },
        None => None,
    };
    SessionPermissions::new(
        context,
        ScopeResolver {
            backend: backend.to_owned(),
            configured_servers,
        },
    )
}

pub(super) struct SessionPermissions {
    context: Option<ApprovalContext>,
    resolver: ScopeResolver,
    generation: Uuid,
    by_wire: Mutex<HashMap<String, Arc<Pending>>>,
    // The same visible confirmation may be retried by a second renderer.
    answered: Mutex<std::collections::VecDeque<(String, String)>>,
}

struct Pending {
    event: SessionEvent,
    public_id: String,
    key: String,
    fingerprint: String,
    replayable: bool,
    scope: Option<ApprovalScope>,
    visible: std::sync::atomic::AtomicBool,
    card: AcpPermissionRequestData,
    delivery: tokio::sync::Mutex<Option<String>>,
}

impl SessionPermissions {
    pub fn new(context: Option<ApprovalContext>, resolver: ScopeResolver) -> Self {
        Self {
            context,
            resolver,
            generation: Uuid::new_v4(),
            by_wire: Mutex::default(),
            answered: Mutex::default(),
        }
    }

    pub fn recover(&self, wire_id: &str) -> Option<Confirmation> {
        self.by_wire
            .lock()
            .unwrap()
            .get(wire_id)
            .filter(|p| p.visible.load(std::sync::atomic::Ordering::Acquire))
            .map(|p| {
                let mut confirmation = p.card.to_confirmation();
                // A recovered Confirmation has no raw_input field. Preserve the actual
                // command/path for human review as well as any SDK-provided disclosure.
                if let Some(raw) = &p.card.tool_call.raw_input {
                    let args = raw.as_object();
                    for key in ["command", "CommandLine", "file_path", "AbsolutePath", "url"] {
                        if let Some(value) = args.and_then(|a| a.get(key)).and_then(|v| v.as_str())
                            && !value.is_empty()
                            && confirmation.description != value
                        {
                            if !confirmation.description.is_empty() {
                                confirmation.description.push('\n');
                            }
                            // Escape control characters in the display only; never alter the input sent to the agent.
                            for ch in value.chars() {
                                if ch.is_control() || matches!(ch,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}') {
                                    confirmation.description.extend(ch.escape_default());
                                } else {
                                    confirmation.description.push(ch);
                                }
                            }
                        }
                    }
                }
                confirmation
            })
    }

    pub fn remove(&self, wire_id: &str) -> Option<String> {
        self.by_wire
            .lock()
            .unwrap()
            .remove(wire_id)
            .filter(|p| p.visible.load(std::sync::atomic::Ordering::Acquire))
            .map(|p| p.public_id.clone())
    }

    pub async fn receive(
        &self,
        event: &SessionEvent,
        conversation_id: &str,
        backend: &dyn SessionBackend,
        mode: Option<&str>,
        mut card: AcpPermissionRequestData,
    ) -> Option<AcpPermissionEventData> {
        let SessionEvent::Permission {
            request_id,
            tool_name,
            input,
            metadata,
            ..
        } = event
        else {
            return None;
        };
        let scope = self
            .context
            .as_ref()
            .and_then(|_| self.resolver.scope(event, mode))
            .filter(ApprovalScope::is_valid);
        let digest = fingerprint(&(tool_name, input, metadata, mode, &scope)).ok()?;
        let prior = self.by_wire.lock().unwrap().get(request_id).cloned();
        if let Some(prior) = prior
            && prior.fingerprint == digest
        {
            // REST recovery reads this same entry when a renderer reconnects.
            return None;
        }
        let public_id = Uuid::new_v4().to_string();
        let stable_key = match self.resolver.backend.as_str() {
            "claude" => metadata
                .as_ref()
                .and_then(|m| m.get("tool_use_id"))
                .and_then(|id| id.as_str())
                .filter(|tool_id| !tool_id.is_empty())
                .and_then(|tool_id| {
                    let unknown_server = (tool_name.as_deref().is_some_and(|n| n.starts_with("mcp__"))
                        || metadata.as_ref().is_some_and(|m| m.get("mcp_server").is_some()))
                        && !matches!(scope, Some(ApprovalScope::McpTool { .. }));
                    // The provider can repeat a tool_use_id in another assistant message.
                    // Only the CLI's control-request correlation id identifies the same outstanding callback.
                    fingerprint(&(
                        "can_use_tool",
                        request_id,
                        tool_id,
                        unknown_server.then_some(self.generation),
                    ))
                    .ok()
                }),
            "codex" => input.as_ref().and_then(|i| {
                let identity = (
                    i.get("threadId")?.as_str()?,
                    i.get("turnId")?.as_str()?,
                    i.get("itemId")?.as_str()?,
                    i.get("approvalId"),
                    request_id,
                );
                fingerprint(&identity).ok()
            }),
            "antigravity" => fingerprint(&(self.generation, request_id)).ok(),
            _ => None,
        };
        // A completed one-time human answer may be re-delivered to its exact callback.
        // This receipt does not authorize another operation or another request id.
        let replayable = stable_key.is_some();
        let key = stable_key.unwrap_or_else(|| public_id.clone());
        card.tool_call.tool_call_id.clone_from(&public_id);
        if self.resolver.backend == "antigravity"
            && tool_name.as_deref() == Some("call_mcp_tool")
            && let Some(args) = input
            && let (Some(server), Some(tool)) = (args["ServerName"].as_str(), args["ToolName"].as_str())
        {
            card.tool_call.title = Some(format!("{server}/{tool}"));
        }
        card.options = super::default_permission_options();
        configure_options(&mut card.options, scope.as_ref());
        if self.resolver.backend == "claude"
            && let Some(guard) = metadata
        {
            if let Some(title) = guard["title"].as_str() {
                card.tool_call.title = Some(title.to_owned());
            }
            let description = ["description", "decision_reason"]
                .iter()
                .filter_map(|key| guard[*key].as_str())
                .collect::<Vec<_>>()
                .join("\n");
            if !description.is_empty() {
                card.tool_call.description = Some(description);
            }
            let requires_interaction = guard["requires_user_interaction"] == true;
            if requires_interaction {
                card.options
                    .retain(|o| matches!(o.kind, AcpPermissionOptionKind::RejectOnce));
            }
            if requires_interaction || guard["default_to_no"] == true {
                for option in &mut card.options {
                    let params = option.params.get_or_insert_with(Default::default);
                    params.insert("manualInteraction".into(), "true".into());
                    if requires_interaction {
                        params.insert(
                            "persistenceUnavailable".into(),
                            "messages.permissionRequiresNamedCliInteraction".into(),
                        );
                        params.insert("agentName".into(), "Claude Code".into());
                    }
                }
            }
        }
        // A Codex command's optional ordered decision set can explicitly omit
        // one-shot acceptance. Neither a fresh click nor a receipt may invent it.
        if self.resolver.backend == "codex"
            && tool_name.as_deref() == Some("CommandExecution")
            && let Some(offered) = input
                .as_ref()
                .and_then(|args| args.get("availableDecisions"))
                .and_then(|v| v.as_array())
            && !offered.iter().any(|d| d == "accept")
        {
            card.options
                .retain(|o| matches!(o.kind, AcpPermissionOptionKind::RejectOnce));
            if let Some(reject) = card.options.first_mut() {
                reject.persistence_unavailable();
            }
        }
        let pending = Arc::new(Pending {
            event: event.clone(),
            public_id,
            key,
            fingerprint: digest,
            replayable,
            visible: std::sync::atomic::AtomicBool::new(false),
            scope,
            card,
            delivery: tokio::sync::Mutex::new(None),
        });
        let _delivery = pending.delivery.lock().await;
        self.by_wire
            .lock()
            .unwrap()
            .insert(request_id.clone(), Arc::clone(&pending));
        if let Some(context) = &self.context {
            // This lookup also checks that the live context still owns the conversation.
            // Even a request without a durable correlation id needs that check before
            // consulting a cached tool grant.
            let answer = context
                .prior_decision(&pending.key, &pending.fingerprint)
                .await
                .ok()
                .and_then(|prior| {
                    prior.filter(|_| pending.replayable).or_else(|| {
                        pending
                            .scope
                            .as_ref()
                            .filter(|scope| context.is_approved(scope))
                            .map(|_| true)
                    })
                });
            if let Some(allowed) = answer
                && (!allowed
                    || pending
                        .card
                        .options
                        .iter()
                        .any(|o| matches!(o.kind, AcpPermissionOptionKind::AllowOnce)))
                && backend.permission_is_current(&pending.event)
                && self
                    .deliver(
                        conversation_id,
                        backend,
                        request_id,
                        &pending,
                        allowed,
                        if allowed { PERM_ALLOW } else { PERM_REJECT },
                    )
                    .await
                    .is_ok()
            {
                return None;
            }
        }
        pending.visible.store(true, std::sync::atomic::Ordering::Release);
        Some(AcpPermissionEventData::Request(pending.card.clone()))
    }

    pub async fn answer(
        &self,
        conversation_id: &str,
        backend: &dyn SessionBackend,
        call_id: &str,
        picked: &str,
    ) -> Result<(), AgentError> {
        let resolved = || {
            self.answered
                .lock()
                .unwrap()
                .iter()
                .any(|(id, option)| id == call_id && option == picked)
        };
        let existing = self
            .by_wire
            .lock()
            .unwrap()
            .iter()
            .find(|(_, p)| p.public_id == call_id)
            .map(|(id, p)| (id.clone(), Arc::clone(p)));
        let Some((wire_id, pending)) = existing else {
            return if resolved() {
                Ok(())
            } else {
                Err(AgentError::bad_request("Permission is no longer pending"))
            };
        };
        let mut delivery = pending.delivery.lock().await;
        if resolved() {
            return Ok(());
        }
        if !backend.permission_is_current(&pending.event)
            || !self
                .by_wire
                .lock()
                .unwrap()
                .get(&wire_id)
                .is_some_and(|p| Arc::ptr_eq(&pending, p))
        {
            return Err(AgentError::bad_request("Permission is no longer pending"));
        }
        let option = pending
            .card
            .options
            .iter()
            .find(|o| o.option_id == picked)
            .ok_or_else(|| AgentError::bad_request("Option was not offered for this permission"))?;
        let allowed = !matches!(
            option.kind,
            AcpPermissionOptionKind::RejectOnce | AcpPermissionOptionKind::RejectAlways
        );
        if delivery.as_ref().is_some_and(|earlier| earlier != picked) {
            return Err(AgentError::conflict("This request already has a different decision"));
        }
        if delivery.is_none()
            && (pending.replayable || option.approval_scope.is_some())
            && let Some(ctx) = &self.context
        {
            ctx.record_decision(
                &pending.key,
                &pending.fingerprint,
                allowed,
                option.approval_scope.as_ref(),
            )
            .await
            .map_err(|_| AgentError::internal("Could not save the permission decision"))?;
        }
        *delivery = Some(picked.to_owned());
        self.deliver(conversation_id, backend, &wire_id, &pending, allowed, picked)
            .await
    }

    async fn deliver(
        &self,
        conversation_id: &str,
        backend: &dyn SessionBackend,
        wire_id: &str,
        pending: &Pending,
        allowed: bool,
        picked: &str,
    ) -> Result<(), AgentError> {
        let decision = if allowed {
            PermissionDecision::Approved
        } else {
            PermissionDecision::Denied
        };
        let result = backend
            .answer_current_permission(&pending.event, decision)
            .await
            .map_err(|e| AgentError::bad_gateway(e.to_string()))?;
        if !result.accepted {
            return Err(AgentError::bad_gateway("Backend rejected permission answer"));
        }
        tracing::info!(conversation_id,request_id=%pending.public_id,"Delivered permission answer to backend");
        let mut open = self.by_wire.lock().unwrap();
        if open
            .get(wire_id)
            .is_some_and(|active| active.public_id == pending.public_id)
        {
            open.remove(wire_id);
        }
        drop(open);
        let mut answered = self.answered.lock().unwrap();
        if answered.len() == 128 {
            answered.pop_front();
        }
        answered.push_back((pending.public_id.clone(), picked.to_owned()));
        Ok(())
    }
}

fn configure_options(options: &mut Vec<AcpPermissionOptionData>, scope: Option<&ApprovalScope>) {
    options.retain(|o| !matches!(o.kind, AcpPermissionOptionKind::AllowAlways));
    let Some(scope) = scope else {
        if let Some(option) = options.first_mut() {
            option.persistence_unavailable();
        }
        return;
    };
    let tool_option = matches!(scope, ApprovalScope::McpTool { .. });
    let id = if tool_option {
        "proceed_always_tool"
    } else {
        "allow_always"
    };
    options.insert(1, AcpPermissionOptionData::remember(id, scope.clone()));
    if let ApprovalScope::McpTool {
        server_id, server_name, ..
    } = scope
    {
        options.insert(
            2,
            AcpPermissionOptionData::remember(
                "proceed_always_server",
                ApprovalScope::McpServer {
                    server_id: server_id.clone(),
                    server_name: server_name.clone(),
                },
            ),
        );
    }
}

#[cfg(test)]
#[path = "session_permission_tests.rs"]
mod tests;
