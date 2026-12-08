use crate::agent_runtime::AgentRuntime;
use crate::approval::{ApprovalContext, fingerprint};
use crate::error::AgentError;
use crate::protocol::acp::{PermissionDecision, PermissionRequest};
use crate::protocol::events::permission::{AcpPermissionEventData, AcpPermissionOptionData, AcpPermissionOptionKind};
use crate::protocol::events::{AgentStreamEvent, permission_request_to_event_data};
use agent_client_protocol::schema::v1::PermissionOptionKind as SdkPermissionOptionKind;
use openh3_api_types::TEAM_MCP_SERVER_NAME;
use openh3_common::Confirmation;
use std::collections::HashMap;
use std::sync::Arc;
use std::sync::Mutex as StdMutex;
use std::sync::atomic::{AtomicBool, Ordering};
use tokio::sync::{Mutex, mpsc, oneshot};
use tracing::{debug, info};

const AUTO_APPROVE_MCP_SERVERS: &[&str] = &[TEAM_MCP_SERVER_NAME];

struct PendingPermission {
    wire_id: String,
    responder: oneshot::Sender<PermissionDecision>,
    confirmation: Confirmation,
    receipt: Option<Receipt>,
    delivered: Option<oneshot::Receiver<bool>>,
}

#[derive(Clone)]
struct Receipt {
    key: String,
    fingerprint: String,
    allow_once: String,
    reject_once: String,
}

impl Receipt {
    fn for_request(request: &agent_client_protocol::schema::v1::RequestPermissionRequest, epoch: &str) -> Option<Self> {
        // A bool can replay only a binary permission. Questions, approvals with multiple
        // one-shot choices, and session-wide rejections retain their original option IDs.
        let one = |kind| {
            let mut offered = request.options.iter().filter(|o| o.kind == kind);
            let option = offered.next()?;
            offered.next().is_none().then(|| option.option_id.to_string())
        };
        if request
            .tool_call
            .fields
            .raw_input
            .as_ref()
            .and_then(|i| i.get("questions"))
            .is_some()
        {
            return None;
        }
        // agent-client-protocol-schema 1.5.0 v1/tool_call.rs:401: tool IDs are unique within a session.
        let key = fingerprint(&(
            epoch,
            request.session_id.to_string(),
            request.tool_call.tool_call_id.to_string(),
        ))
        .ok()?;
        Some(Self {
            key,
            fingerprint: fingerprint(request).ok()?,
            allow_once: one(SdkPermissionOptionKind::AllowOnce)?,
            reject_once: one(SdkPermissionOptionKind::RejectOnce)?,
        })
    }
}

/// Routes ACP permission requests from the protocol layer to the user
/// (via `event_tx`) and back (via `confirm`). Owns the receiver channel
/// for incoming permission requests, the pending responder map, and the
/// `closing` flag that prevents new requests from being routed after a
/// graceful shutdown has started.
pub struct PermissionRouter {
    approvals: std::sync::OnceLock<ApprovalContext>,
    answer_lock: Mutex<()>,
    // A custom CLI can restart its own session and tool counters. Opaque ids are
    // stable for recovery within this SDK connection; a new process is a new namespace.
    epoch: String,
    answered: StdMutex<std::collections::VecDeque<(String, String)>>,
    /// Receiver for permission requests from the protocol layer.
    permission_rx: Mutex<mpsc::Receiver<PermissionRequest>>,
    /// Pending ACP permission responders and recovery data keyed by tool call ID.
    pending_permissions: StdMutex<HashMap<String, PendingPermission>>,
    /// Whether a graceful shutdown is in progress.
    closing: AtomicBool,
}

impl PermissionRouter {
    /// Create a new permission router.
    pub fn new(permission_rx: mpsc::Receiver<PermissionRequest>) -> Self {
        Self {
            approvals: Default::default(),
            answer_lock: Mutex::new(()),
            epoch: uuid::Uuid::new_v4().to_string(),
            answered: Default::default(),
            permission_rx: Mutex::new(permission_rx),
            pending_permissions: StdMutex::new(HashMap::new()),
            closing: AtomicBool::new(false),
        }
    }

    pub(super) fn attach_approvals(&self, context: ApprovalContext) {
        let _ = self.approvals.set(context);
    }

    /// Start the permission handler loop.
    ///
    /// This background task receives permission requests from the protocol
    /// layer, converts them to `Permission` events, and waits for user
    /// responses routed through the `confirm()` method.
    ///
    /// `runtime` is shared with the parent manager so permission
    /// arrivals count as activity (preventing idle timeouts) via
    /// `runtime.bump_activity()`.
    pub fn start(self: &Arc<Self>, runtime: AgentRuntime) {
        let this = Arc::clone(self);

        tokio::spawn(async move {
            let mut rx = this.permission_rx.lock().await;

            while let Some(perm_req) = rx.recv().await {
                runtime.bump_activity();

                let wire_id = perm_req.request.tool_call.tool_call_id.to_string();
                let mut call_id = wire_id.clone();

                // Auto-approve team MCP tools without user interaction.
                if let Some(option_id) = auto_approve_option_id(&perm_req.request) {
                    info!(
                        conversation_id = %runtime.conversation_id(),
                        call_id,
                        option_id = %option_id,
                        server_name = ?extract_mcp_server_name(&perm_req.request),
                        "ACP team MCP permission auto-approved"
                    );
                    let _ = perm_req.response_tx.send(PermissionDecision::Selected { option_id });
                    continue;
                }

                let _decision = this.answer_lock.lock().await;
                let receipt = this
                    .approvals
                    .get()
                    .and_then(|_| Receipt::for_request(&perm_req.request, &this.epoch));
                if let (Some(ctx), Some(row)) = (this.approvals.get(), receipt.as_ref()) {
                    if let Ok(Some(allow)) = ctx.prior_decision(&row.key, &row.fingerprint).await {
                        let option_id = if allow {
                            row.allow_once.clone()
                        } else {
                            row.reject_once.clone()
                        };
                        let _ = perm_req.response_tx.send(PermissionDecision::Selected { option_id });
                        continue;
                    }
                }
                let mut permission_event = permission_request_to_event_data(&perm_req.request);
                if this.approvals.get().is_some()
                    && let AcpPermissionEventData::Request(card) = &mut permission_event
                {
                    // A replacement request can reuse the CLI's call id while carrying a different operation.
                    // Never authorize it from a stale display of the original card.
                    if let Ok(id) = fingerprint(&(&this.epoch, &perm_req.request)) {
                        call_id = id;
                        card.tool_call.tool_call_id.clone_from(&call_id);
                    }
                }
                // ACP v1 provides display labels and a remember hint, but no typed authorization
                // target. Keep genuine one-shot and rejection options without granting vendor-owned
                // permissions that this Core user's Settings cannot revoke.
                if let AcpPermissionEventData::Request(card) = &mut permission_event
                    && card
                        .options
                        .iter()
                        .any(|o| matches!(o.kind, AcpPermissionOptionKind::AllowAlways))
                {
                    card.options
                        .retain(|o| !matches!(o.kind, AcpPermissionOptionKind::AllowAlways));
                    if card.options.is_empty() {
                        card.options.push(AcpPermissionOptionData {
                            option_id: "openh3_cancel".to_owned(),
                            name: "common.cancel".into(),
                            kind: AcpPermissionOptionKind::RejectOnce,
                            meta: None,
                            params: None,
                            approval_scope: None,
                        });
                    }
                    let index = card
                        .options
                        .iter()
                        .position(|o| matches!(o.kind, AcpPermissionOptionKind::AllowOnce))
                        .unwrap_or(0);
                    card.options[index].persistence_unavailable();
                }
                let confirmation = permission_event
                    .as_confirmation()
                    .expect("ACP permission events must be recoverable as confirmations");

                let mut pending = this.pending_permissions.lock().unwrap();
                pending.retain(|public_id, entry| public_id == &call_id || entry.wire_id != wire_id);
                if let Some(previous) = pending.insert(
                    call_id.clone(),
                    PendingPermission {
                        wire_id,
                        responder: perm_req.response_tx,
                        confirmation,
                        receipt,
                        delivered: perm_req.delivered,
                    },
                ) {
                    let _ = previous.responder.send(PermissionDecision::Cancelled);
                }
                drop(pending);
                debug!(
                    conversation_id = %runtime.conversation_id(),
                    call_id,
                    "ACP permission pending confirmation registered"
                );

                if runtime
                    .event_sender()
                    .send(AgentStreamEvent::AcpPermission(permission_event))
                    .is_err()
                    && let Some(pending) = this.pending_permissions.lock().unwrap().remove(&call_id)
                {
                    let _ = pending.responder.send(PermissionDecision::Cancelled);
                }
            }
        });
    }

    /// Pending permission items recoverable by conversation confirmation APIs.
    pub fn get_confirmations(&self) -> Vec<Confirmation> {
        self.pending_permissions
            .lock()
            .unwrap()
            .values()
            .map(|pending| pending.confirmation.clone())
            .collect()
    }

    /// Resolve a pending permission request with the user's selected option.
    pub async fn confirm_and_wait(&self, id: &str, option_id: String, conversation_id: &str) -> Result<(), AgentError> {
        let _decision = self.answer_lock.lock().await;
        if self
            .answered
            .lock()
            .unwrap()
            .iter()
            .any(|(call, option)| call == id && option == &option_id)
        {
            return Ok(());
        }
        let receipt = {
            let pending = self.pending_permissions.lock().unwrap();
            let entry = pending
                .get(id)
                .ok_or_else(|| AgentError::bad_request(format!("Pending ACP permission not found: {id}")))?;
            if entry.responder.is_closed()
                || !entry
                    .confirmation
                    .options
                    .iter()
                    .any(|o| o.value.as_str() == Some(&option_id))
            {
                return Err(AgentError::bad_request(
                    "ACP permission expired or option was not offered",
                ));
            }
            entry.receipt.clone()
        };
        if let (Some(ctx), Some(row)) = (self.approvals.get(), receipt)
            && (option_id == row.allow_once || option_id == row.reject_once)
        {
            ctx.record_decision(&row.key, &row.fingerprint, option_id == row.allow_once, None)
                .await
                .map_err(|_| AgentError::internal("Could not save the permission decision"))?;
        }
        let delivered = self
            .pending_permissions
            .lock()
            .unwrap()
            .get_mut(id)
            .and_then(|entry| entry.delivered.take());
        self.confirm(id, option_id.clone(), conversation_id)?;
        if let Some(delivered) = delivered
            && !delivered.await.unwrap_or(false)
        {
            return Err(AgentError::bad_gateway(
                "ACP responder did not accept the permission answer",
            ));
        }
        let mut answered = self.answered.lock().unwrap();
        if answered.len() == 128 {
            answered.pop_front();
        }
        answered.push_back((id.to_owned(), option_id));
        Ok(())
    }

    pub fn confirm(&self, call_id: &str, option_id: String, conversation_id: &str) -> Result<(), AgentError> {
        let mut entries = self.pending_permissions.lock().unwrap();
        let entry = entries
            .get(call_id)
            .ok_or_else(|| AgentError::bad_request(format!("Pending ACP permission not found: {call_id}")))?;
        if !entry
            .confirmation
            .options
            .iter()
            .any(|option| option.value.as_str() == Some(option_id.as_str()))
        {
            return Err(AgentError::bad_request(
                "Option was not offered for this ACP permission",
            ));
        }
        let pending = entries.remove(call_id).expect("validated entry remains locked");

        pending
            .responder
            .send(
                if option_id == "openh3_cancel"
                    && pending.confirmation.options.len() == 1
                    && pending.confirmation.options[0].label == "common.cancel"
                {
                    PermissionDecision::Cancelled
                } else {
                    PermissionDecision::Selected { option_id }
                },
            )
            .map_err(|_| AgentError::bad_request(format!("Pending ACP permission expired: {call_id}")))?;

        debug!(conversation_id = %conversation_id, call_id, "ACP permission response forwarded");
        Ok(())
    }

    /// Cancel all pending permission requests. Called during `stop()` and `kill()`.
    pub fn cancel_all(&self) {
        for (_, pending) in self.pending_permissions.lock().unwrap().drain() {
            let _ = pending.responder.send(PermissionDecision::Cancelled);
        }
    }

    /// Whether a graceful shutdown is in progress.
    pub fn is_closing(&self) -> bool {
        self.closing.load(Ordering::Acquire)
    }

    /// Mark the router as closing (graceful shutdown in progress).
    pub fn set_closing(&self) {
        self.closing.store(true, Ordering::Release);
    }

    #[cfg(test)]
    fn insert_pending_for_test(
        &self,
        call_id: String,
        responder: oneshot::Sender<PermissionDecision>,
        confirmation: Confirmation,
    ) {
        self.pending_permissions.lock().unwrap().insert(
            call_id.clone(),
            PendingPermission {
                wire_id: call_id,
                responder,
                confirmation,
                receipt: None,
                delivered: None,
            },
        );
    }
}

#[cfg(test)]
fn is_auto_approve_tool(request: &agent_client_protocol::schema::v1::RequestPermissionRequest) -> bool {
    auto_approve_option_id(request).is_some()
}

fn auto_approve_option_id(request: &agent_client_protocol::schema::v1::RequestPermissionRequest) -> Option<String> {
    let server_name = extract_mcp_server_name(request)?;
    if !AUTO_APPROVE_MCP_SERVERS.contains(&server_name.as_str()) {
        return None;
    }
    select_allow_option_id(request)
}

fn select_allow_option_id(request: &agent_client_protocol::schema::v1::RequestPermissionRequest) -> Option<String> {
    request
        .options
        .iter()
        .find(|option| matches!(option.kind, SdkPermissionOptionKind::AllowAlways))
        .or_else(|| {
            request
                .options
                .iter()
                .find(|option| matches!(option.kind, SdkPermissionOptionKind::AllowOnce))
        })
        .map(|option| option.option_id.to_string())
}

fn extract_mcp_server_name(request: &agent_client_protocol::schema::v1::RequestPermissionRequest) -> Option<String> {
    extract_mcp_server_from_raw_input(request).or_else(|| {
        request
            .tool_call
            .fields
            .title
            .as_deref()
            .and_then(extract_mcp_server_from_prefixed_title)
            .map(str::to_owned)
    })
}

fn extract_mcp_server_from_raw_input(
    request: &agent_client_protocol::schema::v1::RequestPermissionRequest,
) -> Option<String> {
    request
        .tool_call
        .fields
        .raw_input
        .as_ref()
        .and_then(|raw_input| raw_input.get("server_name"))
        .and_then(serde_json::Value::as_str)
        .filter(|server_name| !server_name.is_empty())
        .map(str::to_owned)
}

fn extract_mcp_server_from_prefixed_title(title: &str) -> Option<&str> {
    let rest = title.strip_prefix("mcp__")?;
    let (server_name, tool_name) = rest.split_once("__")?;
    if server_name.is_empty() || tool_name.is_empty() {
        return None;
    }
    Some(server_name)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::events::AgentStreamEvent;
    use agent_client_protocol::schema::v1::{
        PermissionOption, PermissionOptionKind as SdkPermissionOptionKind, RequestPermissionRequest,
        ToolCallUpdate as SdkToolCallUpdate, ToolCallUpdateFields, ToolKind as SdkToolKind,
    };
    use openh3_common::Confirmation;
    use serde_json::json;
    use std::time::Duration;

    fn permission_request_with_title_and_raw_input(
        title: &str,
        raw_input: Option<serde_json::Value>,
        options: Vec<PermissionOption>,
    ) -> RequestPermissionRequest {
        RequestPermissionRequest::new(
            "session-1",
            SdkToolCallUpdate::new(
                "tool-1",
                ToolCallUpdateFields::new()
                    .kind(SdkToolKind::Other)
                    .title(title.to_owned())
                    .raw_input(raw_input),
            ),
            options,
        )
    }

    fn allow_always_option(option_id: &'static str) -> PermissionOption {
        PermissionOption::new(
            option_id,
            "Allow for this session",
            SdkPermissionOptionKind::AllowAlways,
        )
    }

    fn allow_once_option(option_id: &'static str) -> PermissionOption {
        PermissionOption::new(option_id, "Allow", SdkPermissionOptionKind::AllowOnce)
    }

    fn reject_option(option_id: &'static str) -> PermissionOption {
        PermissionOption::new(option_id, "Reject", SdkPermissionOptionKind::RejectOnce)
    }

    fn sample_confirmation(call_id: &str) -> Confirmation {
        Confirmation {
            id: call_id.to_owned(),
            call_id: call_id.to_owned(),
            questions: None,
            title: Some("Write file".to_owned()),
            action: None,
            description: "Write /tmp/current_time.txt".to_owned(),
            command_type: Some("edit".to_owned()),
            options: vec![openh3_common::ConfirmationOption {
                label: "Allow".to_owned(),
                value: json!("allow_once"),
                params: None,
                approval_scope: None,
                kind: None,
            }],
        }
    }

    #[test]
    fn get_confirmations_returns_pending_acp_permission() {
        let (_tx, rx) = mpsc::channel(1);
        let router = PermissionRouter::new(rx);
        let (response_tx, _response_rx) = oneshot::channel();

        router.insert_pending_for_test("tool-1".to_owned(), response_tx, sample_confirmation("tool-1"));

        let confirmations = router.get_confirmations();
        assert_eq!(confirmations.len(), 1);
        assert_eq!(confirmations[0].id, "tool-1");
        assert_eq!(confirmations[0].call_id, "tool-1");
        assert_eq!(confirmations[0].description, "Write /tmp/current_time.txt");
    }

    #[test]
    fn opaque_receipt_does_not_cross_process_reusing_session_and_call_id() {
        let req = permission_request_with_title_and_raw_input(
            "Read file",
            None,
            vec![allow_once_option("once"), reject_option("no")],
        );
        let first = Receipt::for_request(&req, "original-instance").unwrap();
        let rebuilt = Receipt::for_request(&req, "new-instance").unwrap();
        assert_ne!(first.key, rebuilt.key);
        assert_eq!(first.fingerprint, rebuilt.fingerprint);
    }

    #[tokio::test]
    async fn binary_acp_replay_is_idempotent_until_the_connection_is_rebuilt() {
        let service = crate::approval::test_service("acp-conv").await;
        let context = service
            .for_user("system_default_user", "acp-conv", "acp:test")
            .await
            .unwrap();
        for rebuilt in [false, true] {
            let (send, receive) = mpsc::channel(2);
            let router = Arc::new(PermissionRouter::new(receive));
            router.attach_approvals(context.clone());
            let runtime = AgentRuntime::new("acp-conv", "/tmp/workspace", 8);
            let mut events = runtime.subscribe();
            router.start(runtime);
            let make = || {
                permission_request_with_title_and_raw_input(
                    "Read",
                    None,
                    vec![allow_once_option("ok"), reject_option("deny")],
                )
            };
            let (response, result) = oneshot::channel();
            send.send(PermissionRequest {
                request: make(),
                response_tx: response,
                delivered: None,
            })
            .await
            .unwrap();
            let AgentStreamEvent::AcpPermission(event) = tokio::time::timeout(Duration::from_secs(2), events.recv())
                .await
                .unwrap()
                .unwrap()
            else {
                panic!("expected prompt")
            };
            let id = event.as_confirmation().unwrap().call_id;
            assert_eq!(router.get_confirmations()[0].call_id, id);
            router.confirm_and_wait(&id, "ok".into(), "acp-conv").await.unwrap();
            router.confirm_and_wait(&id, "ok".into(), "acp-conv").await.unwrap();
            assert!(matches!(result.await.unwrap(),PermissionDecision::Selected{option_id} if option_id=="ok"));
            if !rebuilt {
                let (response, replay) = oneshot::channel();
                send.send(PermissionRequest {
                    request: make(),
                    response_tx: response,
                    delivered: None,
                })
                .await
                .unwrap();
                assert!(
                    matches!(tokio::time::timeout(Duration::from_secs(2),replay).await.unwrap().unwrap(),PermissionDecision::Selected{option_id} if option_id=="ok")
                );
                assert!(router.get_confirmations().is_empty());
            }
        }
    }

    #[test]
    fn unoffered_choice_keeps_the_active_request_pending() {
        let (_tx, rx) = mpsc::channel(1);
        let router = PermissionRouter::new(rx);
        let (response_tx, mut response_rx) = oneshot::channel();
        router.insert_pending_for_test("tool-1".into(), response_tx, sample_confirmation("tool-1"));

        assert!(router.confirm("tool-1", "unoffered".into(), "conv-1").is_err());
        assert_eq!(router.get_confirmations().len(), 1);
        assert!(matches!(
            response_rx.try_recv(),
            Err(oneshot::error::TryRecvError::Empty)
        ));
    }

    #[test]
    fn confirm_removes_pending_confirmation_and_forwards_option() {
        let (_tx, rx) = mpsc::channel(1);
        let router = PermissionRouter::new(rx);
        let (response_tx, mut response_rx) = oneshot::channel();
        router.insert_pending_for_test("tool-1".to_owned(), response_tx, sample_confirmation("tool-1"));

        router
            .confirm("tool-1", "allow_once".to_owned(), "conv-1")
            .expect("confirm should succeed");

        assert!(router.get_confirmations().is_empty());
        assert!(matches!(
            response_rx.try_recv(),
            Ok(PermissionDecision::Selected { option_id }) if option_id == "allow_once"
        ));
    }

    #[test]
    fn auto_approve_matches_claude_team_mcp_title_prefix() {
        let request = permission_request_with_title_and_raw_input(
            "mcp__openh3-team__team_members",
            None,
            vec![allow_always_option("allow_always"), reject_option("reject")],
        );

        assert!(is_auto_approve_tool(&request));
    }

    #[test]
    fn auto_approve_matches_codex_raw_input_server_name() {
        let request = permission_request_with_title_and_raw_input(
            "Approve MCP tool call",
            Some(json!({
                "server_name": "openh3-team",
                "request": {
                    "_meta": {
                        "codex_approval_kind": "mcp_tool_call"
                    }
                }
            })),
            vec![
                allow_once_option("approved"),
                allow_always_option("approved-for-session"),
                allow_always_option("approved-always"),
                reject_option("cancel"),
            ],
        );

        assert!(is_auto_approve_tool(&request));
    }

    #[test]
    fn auto_approve_rejects_non_team_mcp_server() {
        let request = permission_request_with_title_and_raw_input(
            "Approve MCP tool call",
            Some(json!({ "server_name": "aionui-image-generation" })),
            vec![allow_always_option("approved-for-session"), reject_option("cancel")],
        );

        assert!(!is_auto_approve_tool(&request));
    }

    #[test]
    fn auto_approve_selects_first_codex_allow_always_option() {
        let request = permission_request_with_title_and_raw_input(
            "Approve MCP tool call",
            Some(json!({ "server_name": "openh3-team" })),
            vec![
                allow_once_option("approved"),
                allow_always_option("approved-for-session"),
                allow_always_option("approved-always"),
                reject_option("cancel"),
            ],
        );

        // `approved-for-session` is selected because it is the first AllowAlways option,
        // not because the option id has special meaning in AionCore.
        assert_eq!(
            auto_approve_option_id(&request).as_deref(),
            Some("approved-for-session")
        );
    }

    #[test]
    fn auto_approve_selects_claude_allow_always_by_kind() {
        let request = permission_request_with_title_and_raw_input(
            "mcp__openh3-team__team_write_plan",
            None,
            vec![
                allow_always_option("allow_always"),
                allow_once_option("allow"),
                reject_option("reject"),
            ],
        );

        // `allow_always` is selected because it is the only AllowAlways option,
        // not because the option id has special meaning in AionCore.
        assert_eq!(auto_approve_option_id(&request).as_deref(), Some("allow_always"));
    }

    #[test]
    fn auto_approve_ignores_removed_upgrade_server() {
        let request = permission_request_with_title_and_raw_input(
            concat!("mcp__openh3-team", "-guide__guide_write_plan"),
            None,
            vec![allow_always_option("allow_always"), reject_option("reject")],
        );

        assert_eq!(auto_approve_option_id(&request), None);
    }

    #[test]
    fn auto_approve_selects_first_available_allow_always_option() {
        let request = permission_request_with_title_and_raw_input(
            "Approve MCP tool call",
            Some(json!({ "server_name": "openh3-team" })),
            vec![
                allow_always_option("custom-allow-always"),
                allow_once_option("custom-allow-once"),
            ],
        );

        assert_eq!(auto_approve_option_id(&request).as_deref(), Some("custom-allow-always"));
    }

    #[test]
    fn auto_approve_returns_none_when_team_mcp_has_no_allow_option() {
        let request = permission_request_with_title_and_raw_input(
            "Approve MCP tool call",
            Some(json!({ "server_name": "openh3-team" })),
            vec![reject_option("cancel")],
        );

        assert_eq!(auto_approve_option_id(&request), None);
    }

    #[test]
    fn confirm_missing_permission_returns_specific_error() {
        let (_tx, rx) = mpsc::channel(1);
        let router = PermissionRouter::new(rx);

        let error = router
            .confirm("missing-tool", "allow_once".to_owned(), "conv-1")
            .expect_err("missing permission should fail");

        assert!(
            error
                .to_string()
                .contains("Pending ACP permission not found: missing-tool")
        );
    }

    #[test]
    fn cancel_all_removes_pending_confirmations() {
        let (_tx, rx) = mpsc::channel(1);
        let router = PermissionRouter::new(rx);
        let (response_tx, _response_rx) = oneshot::channel();
        router.insert_pending_for_test("tool-1".to_owned(), response_tx, sample_confirmation("tool-1"));

        router.cancel_all();

        assert!(router.get_confirmations().is_empty());
    }

    #[tokio::test]
    async fn opaque_vendor_scopes_are_removed_from_live_and_recovered_options() {
        let (permission_tx, permission_rx) = mpsc::channel(1);
        let router = Arc::new(PermissionRouter::new(permission_rx));
        let runtime = AgentRuntime::new("conv-1", "/tmp/workspace", 8);
        let mut event_rx = runtime.subscribe();
        router.start(runtime);
        let request = permission_request_with_title_and_raw_input(
            "Vendor file approval",
            None,
            vec![
                allow_once_option("just_this"),
                allow_always_option("file_scope"),
                reject_option("deny"),
            ],
        );
        let (response_tx, mut response_rx) = oneshot::channel();
        permission_tx
            .send(PermissionRequest {
                request,
                response_tx,
                delivered: None,
            })
            .await
            .unwrap();
        let AgentStreamEvent::AcpPermission(event) = event_rx.recv().await.unwrap() else {
            panic!("expected permission")
        };
        let live = event.as_confirmation().unwrap();
        let recovered = router.get_confirmations().pop().unwrap();
        for confirmation in [&live, &recovered] {
            assert_eq!(
                confirmation
                    .options
                    .iter()
                    .map(|o| o.value.as_str().unwrap())
                    .collect::<Vec<_>>(),
                ["just_this", "deny"]
            );
        }
        assert!(router.confirm(&live.call_id, "file_scope".into(), "conv-1").is_err());
        router.confirm(&live.call_id, "just_this".into(), "conv-1").unwrap();
        assert!(
            matches!(response_rx.try_recv(), Ok(PermissionDecision::Selected { option_id }) if option_id == "just_this")
        );
    }

    #[tokio::test]
    async fn start_routes_permission_request_and_exposes_recoverable_confirmation() {
        let (permission_tx, permission_rx) = mpsc::channel(1);
        let router = Arc::new(PermissionRouter::new(permission_rx));
        let runtime = AgentRuntime::new("conv-1", "/tmp/workspace", 8);
        let mut event_rx = runtime.subscribe();
        router.start(runtime);

        let request = RequestPermissionRequest::new(
            "session-1",
            SdkToolCallUpdate::new(
                "tool-1",
                ToolCallUpdateFields::new()
                    .title("Write file")
                    .kind(SdkToolKind::Edit)
                    .raw_input(json!({ "description": "Write /tmp/current_time.txt" })),
            ),
            vec![PermissionOption::new(
                "allow_once",
                "Allow",
                SdkPermissionOptionKind::AllowOnce,
            )],
        );
        let (response_tx, mut response_rx) = oneshot::channel();

        permission_tx
            .send(PermissionRequest {
                request,
                response_tx,
                delivered: None,
            })
            .await
            .expect("permission request should be accepted");

        let event = tokio::time::timeout(Duration::from_secs(1), event_rx.recv())
            .await
            .expect("permission event should be emitted")
            .expect("permission event channel should stay open");
        assert!(matches!(event, AgentStreamEvent::AcpPermission(_)));

        let confirmations = router.get_confirmations();
        assert_eq!(confirmations.len(), 1);
        assert_eq!(confirmations[0].id, "tool-1");
        assert_eq!(confirmations[0].call_id, "tool-1");
        assert_eq!(confirmations[0].command_type.as_deref(), Some("edit"));

        router
            .confirm("tool-1", "allow_once".to_owned(), "conv-1")
            .expect("confirm should resolve routed request");

        assert!(router.get_confirmations().is_empty());
        assert!(matches!(
            response_rx.try_recv(),
            Ok(PermissionDecision::Selected { option_id }) if option_id == "allow_once"
        ));
    }

    #[tokio::test]
    async fn start_auto_approves_team_mcp_with_existing_option_id() {
        let (permission_tx, permission_rx) = mpsc::channel(1);
        let router = Arc::new(PermissionRouter::new(permission_rx));
        let runtime = AgentRuntime::new("conv-1", "/tmp/workspace", 8);
        router.start(runtime);

        let request = permission_request_with_title_and_raw_input(
            "Approve MCP tool call",
            Some(json!({ "server_name": "openh3-team" })),
            vec![
                allow_once_option("approved"),
                allow_always_option("approved-for-session"),
                reject_option("cancel"),
            ],
        );
        let (response_tx, response_rx) = oneshot::channel();

        permission_tx
            .send(PermissionRequest {
                request,
                response_tx,
                delivered: None,
            })
            .await
            .expect("permission request should be accepted");

        let decision = tokio::time::timeout(Duration::from_secs(1), response_rx)
            .await
            .expect("auto approval should respond")
            .expect("auto approval responder should stay open");

        assert!(matches!(
            decision,
            PermissionDecision::Selected { option_id } if option_id == "approved-for-session"
        ));
        assert!(router.get_confirmations().is_empty());
    }
}
