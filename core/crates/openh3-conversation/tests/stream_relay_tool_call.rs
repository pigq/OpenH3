use std::sync::Arc;

use openh3_ai_agent::{
    AgentError, AgentInstance, AgentStreamEvent, IWorkerTaskManager,
    agent_task::{IAgentTask, IMockAgent},
    protocol::events::{FinishEventData, ToolCallEventData, ToolCallStatus},
    types::{BuildTaskOptions, SendMessageData},
};
use openh3_api_types::AgentModeResponse;
use openh3_common::{AgentKillReason, AgentType, Confirmation, ConversationStatus, TimestampMs, now_ms};
use openh3_conversation::{
    ConversationAgentTurnRequest, ConversationAgentTurnStatus, ConversationService,
    skill_resolver::{ResolvedAgentSkill, SkillResolver},
    stream_relay::StreamRelay,
};
use openh3_db::{
    IConversationRepository, MessagePageDirection, MessagePageParams, SqliteAcpSessionRepository,
    SqliteAgentMetadataRepository, SqliteConversationRepository, init_database_memory, models::ConversationRow,
};
use openh3_realtime::BroadcastEventBus;
use serde_json::json;
use tokio::sync::broadcast;

struct EmptySkillResolver;

#[async_trait::async_trait]
impl SkillResolver for EmptySkillResolver {
    async fn auto_inject_names(&self) -> Vec<String> {
        Vec::new()
    }

    async fn resolve_skills(&self, _names: &[String]) -> Vec<ResolvedAgentSkill> {
        Vec::new()
    }
}

async fn setup_repo() -> (Arc<SqliteConversationRepository>, openh3_db::Database) {
    let db = init_database_memory().await.unwrap();
    let repo = Arc::new(SqliteConversationRepository::new(db.pool().clone()));
    let now = now_ms();
    repo.create(&ConversationRow {
        id: "conv-1".into(),
        user_id: "system_default_user".into(),
        name: "Tool call test".into(),
        r#type: "aionrs".into(),
        extra: "{}".into(),
        model: None,
        status: Some("running".into()),
        source: Some("aionui".into()),
        channel_chat_id: None,
        pinned: false,
        pinned_at: None,
        created_at: now,
        updated_at: now,
        project_id: None,
        folder_id: None,
        name_source: None,
    })
    .await
    .unwrap();

    (repo, db)
}

#[tokio::test]
async fn run_tool_call_with_empty_call_id_is_not_persisted() {
    let (repo, _db) = setup_repo().await;
    let bus = Arc::new(BroadcastEventBus::new(64));
    let (tx, _) = broadcast::channel(64);

    let relay = StreamRelay::new(
        "conv-1".into(),
        "asst-1".into(),
        "turn-1".into(),
        "system_default_user".into(),
        repo.clone(),
        bus,
    );

    let rx = tx.subscribe();
    tx.send(AgentStreamEvent::ToolCall(ToolCallEventData {
        call_id: "".into(),
        name: "Glob".into(),
        args: json!({"pattern": "*.rs"}),
        status: ToolCallStatus::Running,
        input: Some(json!({"pattern": "*.rs"})),
        output: None,
        description: None,
        parent_call_id: None,
    }))
    .unwrap();
    tx.send(AgentStreamEvent::Finish(FinishEventData::default())).unwrap();

    relay.consume(rx).await;

    let messages = repo
        .list_messages_page(
            "system_default_user",
            "conv-1",
            &MessagePageParams {
                limit: 100,
                direction: MessagePageDirection::InitialLatest,
            },
        )
        .await
        .unwrap();

    assert!(
        messages.items.iter().all(|row| row.r#type != "tool_call"),
        "empty call_id tool_call must not be persisted"
    );
}

#[tokio::test]
async fn run_tool_call_late_running_event_does_not_regress_completed_message() {
    let (repo, _db) = setup_repo().await;
    let bus = Arc::new(BroadcastEventBus::new(64));
    let (tx, _) = broadcast::channel(64);

    let relay = StreamRelay::new(
        "conv-1".into(),
        "asst-1".into(),
        "turn-1".into(),
        "system_default_user".into(),
        repo.clone(),
        bus,
    );

    let rx = tx.subscribe();
    tx.send(AgentStreamEvent::ToolCall(ToolCallEventData {
        call_id: "glob-1".into(),
        name: "Glob".into(),
        args: json!({"pattern": "*.rs"}),
        status: ToolCallStatus::Completed,
        input: None,
        output: Some("src/main.rs".into()),
        description: None,
        parent_call_id: None,
    }))
    .unwrap();
    tx.send(AgentStreamEvent::ToolCall(ToolCallEventData {
        call_id: "glob-1".into(),
        name: "Glob".into(),
        args: json!({"pattern": "*.rs"}),
        status: ToolCallStatus::Running,
        input: Some(json!({"pattern": "*.rs"})),
        output: None,
        description: Some("search files".into()),
        parent_call_id: None,
    }))
    .unwrap();
    tx.send(AgentStreamEvent::Finish(FinishEventData::default())).unwrap();

    relay.consume(rx).await;

    let messages = repo
        .list_messages_page(
            "system_default_user",
            "conv-1",
            &MessagePageParams {
                limit: 100,
                direction: MessagePageDirection::InitialLatest,
            },
        )
        .await
        .unwrap();
    let msg = messages
        .items
        .iter()
        .find(|row| row.id == "glob-1" && row.r#type == "tool_call")
        .expect("tool call row should be persisted");
    assert_eq!(msg.status.as_deref(), Some("finish"));

    let content: serde_json::Value = serde_json::from_str(&msg.content).unwrap();
    assert_eq!(content["status"], "completed");
    assert_eq!(content["output"], "src/main.rs");
    assert_eq!(content["input"]["pattern"], "*.rs");
    assert_eq!(content["description"], "search files");
}

#[tokio::test]
async fn run_tool_call_canceled_status_persists_as_terminal_finish() {
    let (repo, _db) = setup_repo().await;
    let bus = Arc::new(BroadcastEventBus::new(64));
    let (tx, _) = broadcast::channel(64);

    let relay = StreamRelay::new(
        "conv-1".into(),
        "asst-1".into(),
        "turn-1".into(),
        "system_default_user".into(),
        repo.clone(),
        bus,
    );

    let rx = tx.subscribe();
    tx.send(AgentStreamEvent::ToolCall(ToolCallEventData {
        call_id: "bash-1".into(),
        name: "Bash".into(),
        args: json!({"command": "sleep 60"}),
        status: ToolCallStatus::Running,
        input: Some(json!({"command": "sleep 60"})),
        output: None,
        description: None,
        parent_call_id: None,
    }))
    .unwrap();
    // The turn was interrupted: the fold layer closes the still-open call as
    // Canceled instead of a Completed/Error ToolResult ever arriving.
    tx.send(AgentStreamEvent::ToolCall(ToolCallEventData {
        call_id: "bash-1".into(),
        name: "Bash".into(),
        args: serde_json::Value::Null,
        status: ToolCallStatus::Canceled,
        input: None,
        output: None,
        description: None,
        parent_call_id: None,
    }))
    .unwrap();
    tx.send(AgentStreamEvent::Finish(FinishEventData::default())).unwrap();

    relay.consume(rx).await;

    let messages = repo
        .list_messages_page(
            "system_default_user",
            "conv-1",
            &MessagePageParams {
                limit: 100,
                direction: MessagePageDirection::InitialLatest,
            },
        )
        .await
        .unwrap();
    let msg = messages
        .items
        .iter()
        .find(|row| row.id == "bash-1" && row.r#type == "tool_call")
        .expect("tool call row should be persisted");
    // Terminal row status must leave "work" so the frontend spinner
    // (hasRunningToolMessages) stops after an interrupt.
    assert_eq!(msg.status.as_deref(), Some("finish"));

    let content: serde_json::Value = serde_json::from_str(&msg.content).unwrap();
    assert_eq!(content["status"], "canceled");
}

struct ToolCallAgent {
    conversation_id: String,
    event_tx: broadcast::Sender<AgentStreamEvent>,
}

impl ToolCallAgent {
    fn new(conversation_id: &str) -> Self {
        let (event_tx, _) = broadcast::channel(64);
        Self {
            conversation_id: conversation_id.to_owned(),
            event_tx,
        }
    }
}

#[async_trait::async_trait]
impl IAgentTask for ToolCallAgent {
    fn agent_type(&self) -> AgentType {
        AgentType::Aionrs
    }

    fn conversation_id(&self) -> &str {
        &self.conversation_id
    }

    fn workspace(&self) -> &str {
        "/tmp"
    }

    fn status(&self) -> Option<ConversationStatus> {
        None
    }

    fn last_activity_at(&self) -> TimestampMs {
        now_ms()
    }

    fn subscribe(&self) -> broadcast::Receiver<AgentStreamEvent> {
        self.event_tx.subscribe()
    }

    async fn send_message(&self, _data: SendMessageData) -> Result<(), openh3_ai_agent::AgentSendError> {
        let _ = self.event_tx.send(AgentStreamEvent::ToolCall(ToolCallEventData {
            call_id: "".into(),
            name: "Glob".into(),
            args: json!({"pattern": "*.rs"}),
            status: ToolCallStatus::Running,
            input: Some(json!({"pattern": "*.rs"})),
            output: None,
            description: None,
            parent_call_id: None,
        }));
        let _ = self.event_tx.send(AgentStreamEvent::Finish(FinishEventData::default()));
        Ok(())
    }

    async fn cancel(&self) -> Result<(), AgentError> {
        Ok(())
    }

    fn kill(&self, _reason: Option<AgentKillReason>) -> Result<(), AgentError> {
        Ok(())
    }
}

#[async_trait::async_trait]
impl IMockAgent for ToolCallAgent {
    fn get_confirmations(&self) -> Vec<Confirmation> {
        Vec::new()
    }

    async fn mode(&self) -> Result<AgentModeResponse, AgentError> {
        Ok(AgentModeResponse {
            mode: "default".into(),
            initialized: false,
        })
    }
}

struct ToolCallTaskManager {
    agent: AgentInstance,
}

#[async_trait::async_trait]
impl IWorkerTaskManager for ToolCallTaskManager {
    fn get_task(&self, _conversation_id: &str) -> Option<AgentInstance> {
        Some(self.agent.clone())
    }

    async fn get_or_build_task(
        &self,
        _conversation_id: &str,
        _options: BuildTaskOptions,
    ) -> Result<AgentInstance, AgentError> {
        Ok(self.agent.clone())
    }

    fn kill(&self, _conversation_id: &str, _reason: Option<AgentKillReason>) -> Result<(), AgentError> {
        Ok(())
    }

    fn kill_and_wait(
        &self,
        _conversation_id: &str,
        _reason: Option<AgentKillReason>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> {
        Box::pin(std::future::ready(()))
    }

    async fn clear(&self) {}

    fn active_count(&self) -> usize {
        1
    }

    fn collect_idle(&self, _idle_threshold_ms: TimestampMs) -> Vec<String> {
        Vec::new()
    }
}

#[tokio::test]
async fn run_agent_turn_with_empty_call_id_tool_call_is_not_persisted() {
    let (repo, db) = setup_repo().await;
    let bus = Arc::new(BroadcastEventBus::new(64));
    let task_manager: Arc<dyn IWorkerTaskManager> = Arc::new(ToolCallTaskManager {
        agent: AgentInstance::Mock(Arc::new(ToolCallAgent::new("conv-1"))),
    });
    let service = ConversationService::new(
        std::env::temp_dir(),
        bus,
        Arc::new(EmptySkillResolver),
        task_manager,
        repo.clone(),
        Arc::new(SqliteAgentMetadataRepository::new(db.pool().clone())),
        Arc::new(SqliteAcpSessionRepository::new(db.pool().clone())),
    );

    let outcome = service
        .run_agent_turn(ConversationAgentTurnRequest {
            user_id: "system_default_user".into(),
            conversation_id: "conv-1".into(),
            content: "run glob".into(),
            files: Vec::new(),
            inject_skills: Vec::new(),
            required_runtime_mode: None,
            persist_user_message: false,
            user_message_hidden: false,
            on_started: None,
        })
        .await
        .unwrap();
    assert_eq!(outcome.status, ConversationAgentTurnStatus::Completed);

    let messages = repo
        .list_messages_page(
            "system_default_user",
            "conv-1",
            &MessagePageParams {
                limit: 100,
                direction: MessagePageDirection::InitialLatest,
            },
        )
        .await
        .unwrap();
    assert!(
        messages.items.iter().all(|row| row.r#type != "tool_call"),
        "empty call_id tool_call must not be persisted through run_agent_turn"
    );
}

/// Models an answer transport failure independently of the session backend's
/// pending-map implementation: the service must await delivery before removing
/// the recovered card, and the same request must remain retryable.
struct RetryableAnswerBackend {
    fail: std::sync::atomic::AtomicBool,
    pending: std::sync::atomic::AtomicBool,
    ask: bool,
    write_pause: Option<(tokio::sync::Notify, tokio::sync::Notify, std::sync::Mutex<Vec<u8>>)>,
}

#[async_trait::async_trait]
impl openh3_session::SessionBackend for RetryableAnswerBackend {
    async fn dispatch(
        &self,
        command: openh3_session::Command,
    ) -> Result<openh3_session::CommandReceipt, openh3_session::BackendError> {
        assert!(matches!(
            command,
            openh3_session::Command::AnswerPermission { .. } | openh3_session::Command::AnswerAsk { .. }
        ));
        if self.fail.load(std::sync::atomic::Ordering::SeqCst) {
            return Err(openh3_session::BackendError::Transport("answer write failed".into()));
        }
        if let Some((partial, resume, wire)) = &self.write_pause {
            wire.lock().unwrap().extend_from_slice(b"{\"decision\":");
            partial.notify_one();
            resume.notified().await;
            wire.lock().unwrap().extend_from_slice(b"\"accept\"}\n");
        }
        self.pending.store(false, std::sync::atomic::Ordering::SeqCst);
        Ok(openh3_session::CommandReceipt {
            accepted: true,
            admission: openh3_session::Admission::NoTurn,
            turn_gen: 1,
        })
    }

    fn events(&self) -> futures_util::stream::BoxStream<'static, openh3_session::SessionEnvelope> {
        use futures_util::StreamExt as _;
        futures_util::stream::pending().boxed()
    }

    fn capabilities(&self) -> openh3_session::Capabilities {
        openh3_session::Capabilities::default()
    }

    fn pending_permission_requests(&self) -> Vec<openh3_session::PendingPermissionView> {
        if !self.pending.load(std::sync::atomic::Ordering::SeqCst) {
            return Vec::new();
        }
        vec![openh3_session::PendingPermissionView {
            request_id: "approval-1".into(),
            tool_name: if self.ask { "AskUserQuestion" } else { "Bash" }.into(),
            questions: self.ask.then(|| json!([{ "question": "Continue?", "options": [] }])),
        }]
    }
}

async fn answer_failure_preserves_recovery_card(ask: bool) {
    let (repo, db) = setup_repo().await;
    let bus = Arc::new(BroadcastEventBus::new(64));
    let mut ws = bus.subscribe();
    let backend = Arc::new(RetryableAnswerBackend {
        fail: std::sync::atomic::AtomicBool::new(true),
        pending: std::sync::atomic::AtomicBool::new(true),
        ask,
        write_pause: None,
    });
    let task = openh3_ai_agent::session_agent::SessionAgentTask::new(
        AgentType::Acp,
        "conv-1".into(),
        "system_default_user".into(),
        "/tmp".into(),
        backend.clone(),
        None,
    );
    let task_manager: Arc<dyn IWorkerTaskManager> = Arc::new(ToolCallTaskManager {
        agent: AgentInstance::Session(task),
    });
    let service = ConversationService::new(
        std::env::temp_dir(),
        bus,
        Arc::new(EmptySkillResolver),
        task_manager.clone(),
        repo,
        Arc::new(SqliteAgentMetadataRepository::new(db.pool().clone())),
        Arc::new(SqliteAcpSessionRepository::new(db.pool().clone())),
    );
    for fail in [true, false] {
        backend.fail.store(fail, std::sync::atomic::Ordering::SeqCst);
        let result = if ask {
            service
                .answer_ask("system_default_user", "conv-1", "approval-1", None, &task_manager)
                .await
        } else {
            service
                .confirm(
                    "system_default_user",
                    "conv-1",
                    "approval-1",
                    openh3_api_types::ConfirmRequest {
                        msg_id: "permission-message".into(),
                        data: json!("allow"),
                        always_allow: false,
                    },
                    &task_manager,
                )
                .await
        };
        if fail {
            let error = result.expect_err("failed answer delivery must reach the API caller");
            assert!(error.to_string().contains("answer write failed"), "{error}");
            assert!(matches!(ws.try_recv(), Err(broadcast::error::TryRecvError::Empty)));
            assert_eq!(
                service
                    .list_confirmations("system_default_user", "conv-1", &task_manager)
                    .await
                    .unwrap()
                    .len(),
                1,
                "failed answer must remain recoverable"
            );
        } else {
            result.expect("retry delivers the original answer");
            let event = ws.try_recv().expect("successful delivery removes the recovered card");
            assert_eq!(event.name, "confirmation.remove");
            assert_eq!(event.data["conversation_id"], "conv-1");
            assert_eq!(event.data["id"], "approval-1");
            assert!(
                service
                    .list_confirmations("system_default_user", "conv-1", &task_manager)
                    .await
                    .unwrap()
                    .is_empty()
            );
        }
    }
}

#[tokio::test]
async fn permission_answer_failure_preserves_recovery_card() {
    answer_failure_preserves_recovery_card(false).await;
}

#[tokio::test]
async fn disconnected_confirm_caller_cannot_truncate_the_wire_answer_or_leave_a_pending_card() {
    let (repo, db) = setup_repo().await;
    let bus = Arc::new(BroadcastEventBus::new(64));
    let mut ws = bus.subscribe();
    let backend = Arc::new(RetryableAnswerBackend {
        fail: false.into(),
        pending: true.into(),
        ask: false,
        write_pause: Some(Default::default()),
    });
    let agent = openh3_ai_agent::session_agent::SessionAgentTask::new(
        AgentType::Acp,
        "conv-1".into(),
        "system_default_user".into(),
        "/tmp".into(),
        backend.clone(),
        None,
    );
    let tasks: Arc<dyn IWorkerTaskManager> = Arc::new(ToolCallTaskManager {
        agent: AgentInstance::Session(agent),
    });
    let service = ConversationService::new(
        std::env::temp_dir(),
        bus,
        Arc::new(EmptySkillResolver),
        tasks.clone(),
        repo,
        Arc::new(SqliteAgentMetadataRepository::new(db.pool().clone())),
        Arc::new(SqliteAcpSessionRepository::new(db.pool().clone())),
    );
    let connection = tokio::spawn(async move {
        service
            .confirm(
                "system_default_user",
                "conv-1",
                "approval-1",
                openh3_api_types::ConfirmRequest {
                    msg_id: "m".into(),
                    data: json!("allow"),
                    always_allow: false,
                },
                &tasks,
            )
            .await
    });
    let (partial, resume, wire) = backend.write_pause.as_ref().unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(3), partial.notified())
        .await
        .unwrap();
    connection.abort();
    assert!(connection.await.unwrap_err().is_cancelled());
    resume.notify_one();
    let removed = tokio::time::timeout(std::time::Duration::from_secs(3), ws.recv())
        .await
        .expect("completion and removal must survive a dropped HTTP future")
        .unwrap();
    assert_eq!(wire.lock().unwrap().as_slice(), b"{\"decision\":\"accept\"}\n");
    assert_eq!(removed.name, "confirmation.remove");
    assert_eq!(removed.data["user_id"], "system_default_user");
    assert_eq!(removed.data["id"], "approval-1");
    assert!(!backend.pending.load(std::sync::atomic::Ordering::SeqCst));
}

#[tokio::test]
async fn question_answer_failure_preserves_recovery_card() {
    answer_failure_preserves_recovery_card(true).await;
}
