use std::collections::HashMap;
use std::fmt::Write;
use std::fs;
use std::io::{BufRead, BufReader, ErrorKind, Write as _};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock, Weak};

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use aion_types::message::{ContentBlock, Message, Role, TokenUsage};

use crate::context_usage::{ContextState, estimate_content_tokens};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Session {
    pub id: String,
    /// Session this one was forked from (direct parent in the fork tree).
    /// `None` = not a fork. Lineage only — never followed at load time.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub forked_from: Option<String>,
    /// Root of the fork tree this session belongs to. `None` = this session
    /// is itself the root. Stable across nested forks (a fork of a fork
    /// keeps the original root).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root_id: Option<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    pub provider: String,
    pub model: String,
    pub cwd: String,
    pub total_usage: TokenUsage,
    #[serde(default)]
    pub context_state: ContextState,
    pub messages: Vec<Message>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionIndex {
    pub sessions: Vec<SessionMeta>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionMeta {
    pub id: String,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    pub model: String,
    /// First user message, truncated to 80 chars
    pub summary: String,
    pub message_count: usize,
}

/// Where to cut the copied history when forking a session.
#[derive(Debug, Clone, Copy)]
pub enum ForkBoundary<'a> {
    /// Copy the full history (fork at HEAD).
    Head,
    /// Copy through the LAST message stamped with this turn id (inclusive).
    AtTurn(&'a str),
}

pub struct SessionManager {
    directory: PathBuf,
    max_sessions: usize,
}

// One short-lived append-only file per active approval round. Never persist an
// approval, tool input or context modifier here. Recovery only builds history.
const TOOL_PROGRESS: &str = "tool-progress.jsonl";
const UNKNOWN_OUTCOME: &str = "Tool outcome unknown. Verify its effects first. Do not repeat automatically.";

#[derive(Serialize, Deserialize)]
struct RoundHeader {
    session_id: String,
    saved_at: DateTime<Utc>,
    turn_id: Option<String>,
    executable: Vec<bool>,
}

#[derive(Serialize, Deserialize)]
#[allow(
    clippy::large_enum_variant,
    reason = "Records are processed one at a time. Boxing each finished result adds an allocation per tool."
)]
pub(crate) enum ToolStep {
    Started,
    Finished(ContentBlock, Vec<ContentBlock>),
}

/// Owned by the engine, so dropping the future awaiting a tool cannot discard
/// earlier results. Approval dispatch is sequential: at most one call is active.
#[derive(Default)]
pub(crate) struct ToolProgress {
    executable: Vec<bool>,
    journal: Option<fs::File>,
    running: bool,
    pub(crate) results: Vec<ContentBlock>,
    pub(crate) follow_up_blocks: Vec<ContentBlock>,
}

impl ToolProgress {
    pub(crate) fn new(executable: Vec<bool>) -> Self {
        Self {
            executable,
            ..Self::default()
        }
    }

    pub(crate) fn record(&mut self, step: ToolStep) -> std::io::Result<()> {
        let written = if let Some(file) = &mut self.journal {
            let mut line = serde_json::to_vec(&step)?;
            line.push(b'\n');
            file.write_all(&line)
        } else {
            Ok(())
        };
        match step {
            ToolStep::Started => self.running = written.is_ok(),
            ToolStep::Finished(result, blocks) => {
                // Even if appending failed, preserve a known outcome for abort's
                // full save and stop before starting any more work.
                self.results.push(result);
                self.follow_up_blocks.extend(blocks);
                self.running = false;
            }
        }
        written
    }

    pub(crate) fn interrupted(self, assistant: &Message, reason: &str) -> (Vec<ContentBlock>, Vec<ContentBlock>) {
        let mut finished = self.results.into_iter();
        let mut running = self.running;
        let mut executable = self.executable.into_iter();
        let mut results = Vec::with_capacity(executable.len());
        for block in &assistant.content {
            let ContentBlock::ToolUse { id, name, .. } = block else {
                continue;
            };
            let content = match executable.next() {
                None => reason.to_owned(), // Legacy turn without progress tracking.
                Some(false) if crate::tool_call::tool_call_malformed_reason(id, name).is_some() => {
                    "Malformed tool call. Tool not started.".to_owned()
                }
                Some(false) => format!("Tool '{name}' is not available in this runtime. Tool not started."),
                Some(true) => {
                    if let Some(result) = finished.next() {
                        results.push(result);
                        continue;
                    }
                    if std::mem::take(&mut running) {
                        format!("{reason}. {UNKNOWN_OUTCOME}")
                    } else {
                        format!("{reason}. Tool not started.")
                    }
                }
            };
            results.push(ContentBlock::ToolResult {
                tool_use_id: id.clone(),
                content,
                is_error: true,
            });
        }
        (results, self.follow_up_blocks)
    }
}

impl SessionManager {
    pub fn new(directory: PathBuf, max_sessions: usize) -> Self {
        Self {
            directory,
            max_sessions,
        }
    }

    /// Create a new session, return it
    pub fn create(&self, provider: &str, model: &str, cwd: &str, session_id: Option<&str>) -> anyhow::Result<Session> {
        let id = if let Some(custom_id) = session_id {
            custom_id.to_string()
        } else {
            self.generate_unique_id()?
        };
        let session = Session {
            id,
            forked_from: None,
            root_id: None,
            created_at: Utc::now(),
            updated_at: Utc::now(),
            provider: provider.to_string(),
            model: model.to_string(),
            cwd: cwd.to_string(),
            total_usage: TokenUsage::default(),
            context_state: ContextState::default(),
            messages: Vec::new(),
        };
        self.with_session_lock(&session.id, || {
            if self.session_exists(&session.id)? {
                anyhow::bail!("Session ID '{}' already exists", session.id);
            }
            self.save_unlocked(&session)
        })?;
        self.cleanup_old()?;
        Ok(session)
    }

    /// Save current session state (called after each turn)
    pub fn save(&self, session: &Session) -> anyhow::Result<()> {
        self.with_session_lock(&session.id, || self.save_unlocked(session))
    }

    /// Load a session by ID (or "latest")
    pub fn load(&self, id_or_latest: &str) -> anyhow::Result<Session> {
        if id_or_latest == "latest" {
            let sessions = self.list()?;
            let latest = sessions.last().ok_or_else(|| anyhow::anyhow!("No sessions found"))?;
            return self.load(&latest.id);
        }

        self.with_session_lock(id_or_latest, || {
            if let Some(session) = self.load_current(id_or_latest)? {
                return Ok(session);
            }

            if let Some(session) = self.load_legacy(id_or_latest)? {
                self.save_unlocked(&session)?;
                return Ok(session);
            }

            Err(anyhow::anyhow!("Session '{}' not found", id_or_latest))
        })
    }

    /// Fork a session: copy its full history at HEAD into a new session id.
    ///
    /// The source session is never modified. The fork records lineage via
    /// `forked_from` (direct parent) and `root_id` (fork-tree root), and both
    /// sessions continue independently afterwards. Pass `new_id` to fork into
    /// a caller-chosen id (fails if it already exists), or `None` to generate
    /// one.
    pub fn fork(&self, source_id: &str, new_id: Option<&str>) -> anyhow::Result<Session> {
        let source = self.load(source_id)?;
        self.fork_from(&source, new_id, ForkBoundary::Head)
    }

    /// Fork from an already-loaded session, saving the fork in this manager's
    /// directory. For callers that resolve the source from somewhere this
    /// manager cannot see (e.g. a legacy layout in another directory): load
    /// the source themselves, then materialize the fork here.
    ///
    /// `ForkBoundary::AtTurn` truncates the copied history after the LAST
    /// message stamped with the anchor turn id (fork THROUGH that turn,
    /// inclusive). An anchor that matches no message — pre-turn-tracking
    /// history, or a turn folded away by compaction — is an error: the caller
    /// must refuse rather than silently fork at the wrong point.
    pub fn fork_from(
        &self,
        source: &Session,
        new_id: Option<&str>,
        boundary: ForkBoundary<'_>,
    ) -> anyhow::Result<Session> {
        let id = match new_id {
            Some(custom_id) => custom_id.to_string(),
            None => self.generate_unique_id()?,
        };
        let now = Utc::now();
        let mut session = source.clone();
        if let ForkBoundary::AtTurn(anchor) = boundary {
            let cut = session
                .messages
                .iter()
                .rposition(|message| message.turn_id.as_deref() == Some(anchor))
                .ok_or_else(|| {
                    anyhow::anyhow!(
                        "fork anchor turn '{}' not found in session '{}' history",
                        anchor,
                        source.id
                    )
                })?;
            session.messages.truncate(cut + 1);
        }
        session.root_id = Some(source.root_id.clone().unwrap_or_else(|| source.id.clone()));
        session.forked_from = Some(source.id.clone());
        session.id = id;
        session.created_at = now;
        session.updated_at = now;
        self.with_session_lock(&session.id, || {
            if self.session_exists(&session.id)? {
                anyhow::bail!("Session ID '{}' already exists", session.id);
            }
            self.save_unlocked(&session)
        })?;
        self.cleanup_old()?;
        tracing::info!(
            target: "aion_agent",
            source_id = %source.id,
            fork_id = %session.id,
            message_count = session.messages.len(),
            "Forked session"
        );
        Ok(session)
    }

    /// List all sessions
    pub fn list(&self) -> anyhow::Result<Vec<SessionMeta>> {
        let mut merged = HashMap::new();

        for meta in self.list_legacy()? {
            merged.insert(meta.id.clone(), meta);
        }
        for meta in self.list_current()? {
            merged.insert(meta.id.clone(), meta);
        }

        let mut sessions: Vec<_> = merged.into_values().collect();
        sessions.sort_by_key(|s| s.created_at);
        Ok(sessions)
    }

    /// Update the session index (public, called from engine after save).
    ///
    /// The new file layout does not maintain a global index as source of truth.
    /// Keep this method as a compatibility shim for existing callers/tests.
    pub fn update_index_for(&self, session: &Session) -> anyhow::Result<()> {
        self.save(session)
    }

    fn load_current(&self, session_id: &str) -> anyhow::Result<Option<Session>> {
        let path = self.state_path(session_id);
        match fs::read_to_string(path) {
            Ok(content) => {
                let mut session = serde_json::from_str(&content)?;
                self.recover_tools(session_id, &mut session)?;
                Ok(Some(session))
            }
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error.into()),
        }
    }

    pub(crate) fn begin_tools(&self, session: &Session, progress: &mut ToolProgress) -> anyhow::Result<()> {
        self.with_session_lock(&session.id, || {
            let header = RoundHeader {
                session_id: session.id.clone(),
                saved_at: session.updated_at,
                turn_id: session.messages.last().and_then(|m| m.turn_id.clone()),
                executable: progress.executable.clone(),
            };
            let path = self.session_dir(&session.id).join(TOOL_PROGRESS);
            let mut line = serde_json::to_vec(&header)?;
            line.push(b'\n');
            write_atomic(&path, &line)?;
            progress.journal = Some(fs::OpenOptions::new().append(true).open(path)?);
            Ok(())
        })
    }

    fn recover_tools(&self, session_id: &str, session: &mut Session) -> anyhow::Result<()> {
        let Some(assistant) = session.messages.last().filter(|m| m.role == Role::Assistant) else {
            return Ok(());
        };
        let calls: Vec<_> = assistant
            .content
            .iter()
            .filter_map(|block| match block {
                ContentBlock::ToolUse { id, .. } => Some(id),
                _ => None,
            })
            .collect();
        if calls.is_empty() {
            return Ok(());
        }
        let (results, follow_up) = match self.load_tool_progress(session_id, session, assistant, calls)? {
            Some(progress) => progress.interrupted(assistant, "Tool round interrupted"),
            // The assistant save can land before checkpoint setup, or no call
            // may pass the runtime gates. Never infer execution from earlier
            // rounds with the same call ids. Leave pre-turn histories alone.
            None if assistant.turn_id.is_some() => {
                ToolProgress::default().interrupted(assistant, &format!("Tool round interrupted. {UNKNOWN_OUTCOME}"))
            }
            None => return Ok(()),
        };
        let turn_id = assistant.turn_id.clone();
        for content in [results, follow_up] {
            if !content.is_empty() {
                session
                    .context_state
                    .add_local_estimate(estimate_content_tokens(&content));
                let mut message = Message::now(Role::User, content);
                message.turn_id = turn_id.clone();
                session.messages.push(message);
            }
        }
        Ok(())
    }

    fn load_tool_progress(
        &self,
        session_id: &str,
        session: &Session,
        assistant: &Message,
        calls: Vec<&String>,
    ) -> anyhow::Result<Option<ToolProgress>> {
        let file = match fs::File::open(self.session_dir(session_id).join(TOOL_PROGRESS)) {
            Ok(file) => file,
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e.into()),
        };
        let mut lines = BufReader::new(file).split(b'\n');
        let Some(line) = lines.next().transpose()? else {
            return Ok(None);
        };
        let Ok(header) = serde_json::from_slice::<RoundHeader>(&line) else {
            tracing::warn!(target: "aion_agent", "Ignoring unreadable tool checkpoint header");
            return Ok(None);
        };
        if header.session_id != session_id
            || session.id != session_id
            || header.saved_at != session.updated_at
            || header.turn_id != assistant.turn_id
            || header.executable.len() != calls.len()
        {
            return Ok(None);
        }
        let mut expected = calls
            .into_iter()
            .zip(&header.executable)
            .filter_map(|(id, &enabled)| enabled.then_some(id))
            .peekable();
        let mut progress = ToolProgress::default();
        for line in lines {
            let Ok(step) = serde_json::from_slice::<ToolStep>(&line?) else {
                // An interrupted final write cannot invalidate previous outcomes.
                tracing::warn!(target: "aion_agent", "Ignoring incomplete tool checkpoint");
                break;
            };
            let valid = match &step {
                ToolStep::Started => !progress.running && expected.peek().is_some(),
                ToolStep::Finished(
                    ContentBlock::ToolResult {
                        tool_use_id, is_error, ..
                    },
                    _,
                ) => expected.next() == Some(tool_use_id) && (progress.running || *is_error),
                _ => false,
            };
            if !valid {
                tracing::warn!(target: "aion_agent", "Ignoring mismatched tool checkpoint");
                break;
            }
            progress.record(step)?;
        }
        progress.executable = header.executable;
        Ok(Some(progress))
    }

    fn save_unlocked(&self, session: &Session) -> anyhow::Result<()> {
        let session_dir = self.session_dir(&session.id);
        fs::create_dir_all(&session_dir)?;
        let json = serde_json::to_string_pretty(session)?;
        write_atomic(&self.state_path(&session.id), json.as_bytes())?;
        // Retire only after replacing state.json. A crash before cleanup is
        // harmless because recovery requires the exact saved assistant round.
        if session.messages.last().is_none_or(|m| m.role == Role::User)
            && let Err(error) = fs::remove_file(session_dir.join(TOOL_PROGRESS))
            && error.kind() != ErrorKind::NotFound
        {
            tracing::warn!(target: "aion_agent", kind = ?error.kind(), "Failed to retire tool checkpoint");
        }
        Ok(())
    }

    fn list_current(&self) -> anyhow::Result<Vec<SessionMeta>> {
        let sessions_dir = self.sessions_dir();
        let entries = match fs::read_dir(&sessions_dir) {
            Ok(entries) => entries,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
            Err(error) => return Err(error.into()),
        };

        let mut sessions = Vec::new();
        for entry in entries {
            let entry = entry?;
            if !entry.file_type()?.is_dir() {
                continue;
            }

            let state_path = entry.path().join("state.json");
            if let Some(session) = read_session_file_if_valid(&state_path)? {
                sessions.push(meta_from_session(&session));
            }
        }

        Ok(sessions)
    }

    fn load_legacy(&self, session_id: &str) -> anyhow::Result<Option<Session>> {
        let Some(path) = self.find_legacy_session_file(session_id)? else {
            return Ok(None);
        };

        let content = fs::read_to_string(path)?;
        Ok(Some(serde_json::from_str(&content)?))
    }

    fn list_legacy(&self) -> anyhow::Result<Vec<SessionMeta>> {
        let mut sessions = HashMap::new();
        let mut indexed_sessions = HashMap::new();

        if let Some(index) = self.load_legacy_index()? {
            for meta in index.sessions {
                indexed_sessions.insert(meta.id.clone(), meta);
            }
        }

        let entries = match fs::read_dir(&self.directory) {
            Ok(entries) => entries,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
            Err(error) => return Err(error.into()),
        };

        for entry in entries {
            let entry = entry?;
            if !entry.file_type()?.is_file() || entry.file_name() == "index.json" {
                continue;
            }
            if entry.path().extension().and_then(|ext| ext.to_str()) != Some("json") {
                continue;
            }

            if let Some(session) = read_session_file_if_valid(&entry.path())? {
                let meta = indexed_sessions
                    .remove(&session.id)
                    .unwrap_or_else(|| meta_from_session(&session));
                sessions.insert(session.id.clone(), meta);
            }
        }

        Ok(sessions.into_values().collect())
    }

    fn load_legacy_index(&self) -> anyhow::Result<Option<SessionIndex>> {
        let index_path = self.directory.join("index.json");
        match fs::read_to_string(&index_path) {
            Ok(content) => match serde_json::from_str(&content) {
                Ok(index) => Ok(Some(index)),
                Err(error) => {
                    tracing::warn!(
                        target: "aion_agent",
                        path = %index_path.display(),
                        error = %error,
                        "skipping invalid legacy session index"
                    );
                    Ok(None)
                }
            },
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error.into()),
        }
    }

    fn find_legacy_session_file(&self, session_id: &str) -> anyhow::Result<Option<PathBuf>> {
        let entries = match fs::read_dir(&self.directory) {
            Ok(entries) => entries,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error.into()),
        };

        for entry in entries {
            let entry = entry?;
            if !entry.file_type()?.is_file() || entry.file_name() == "index.json" {
                continue;
            }
            if entry.path().extension().and_then(|ext| ext.to_str()) != Some("json") {
                continue;
            }

            let Some(session) = read_session_file_if_valid(&entry.path())? else {
                continue;
            };
            if session.id == session_id {
                return Ok(Some(entry.path()));
            }
        }

        Ok(None)
    }

    fn session_exists(&self, session_id: &str) -> anyhow::Result<bool> {
        if self.state_path(session_id).is_file() {
            return Ok(true);
        }
        Ok(self.find_legacy_session_file(session_id)?.is_some())
    }

    fn generate_unique_id(&self) -> anyhow::Result<String> {
        for _ in 0..10 {
            let id = generate_session_id();
            if !self.session_exists(&id)? {
                return Ok(id);
            }
        }
        anyhow::bail!("failed to generate unique session id")
    }

    fn sessions_dir(&self) -> PathBuf {
        self.directory.join("sessions")
    }

    fn session_dir(&self, session_id: &str) -> PathBuf {
        self.sessions_dir().join(encode_session_id(session_id))
    }

    fn state_path(&self, session_id: &str) -> PathBuf {
        self.session_dir(session_id).join("state.json")
    }

    fn with_session_lock<T>(&self, session_id: &str, f: impl FnOnce() -> anyhow::Result<T>) -> anyhow::Result<T> {
        let lock = session_lock(self.session_dir(session_id));
        let _guard = lock
            .lock()
            .map_err(|_| anyhow::anyhow!("session lock poisoned for '{}'", session_id))?;
        f()
    }

    /// Remove oldest sessions beyond max_sessions.
    fn cleanup_old(&self) -> anyhow::Result<()> {
        let mut sessions = self.list_current()?;
        if sessions.len() <= self.max_sessions {
            return Ok(());
        }

        sessions.sort_by_key(|s| s.created_at);
        let to_remove = sessions.len() - self.max_sessions;
        for meta in sessions.into_iter().take(to_remove) {
            let lock = session_lock(self.session_dir(&meta.id));
            let _guard = lock
                .lock()
                .map_err(|_| anyhow::anyhow!("session lock poisoned for '{}'", meta.id))?;
            match fs::remove_dir_all(self.session_dir(&meta.id)) {
                Ok(()) => {}
                Err(error) if error.kind() == ErrorKind::NotFound => {}
                Err(error) => return Err(error.into()),
            }
        }

        Ok(())
    }
}

fn meta_from_session(session: &Session) -> SessionMeta {
    let summary = session
        .messages
        .iter()
        .find(|m| m.role == Role::User)
        .and_then(|m| {
            m.content.iter().find_map(|c| {
                if let ContentBlock::Text { text } = c {
                    Some(truncate_str(text, 80))
                } else {
                    None
                }
            })
        })
        .unwrap_or_default();

    SessionMeta {
        id: session.id.clone(),
        created_at: session.created_at,
        updated_at: session.updated_at,
        model: session.model.clone(),
        summary,
        message_count: session.messages.len(),
    }
}

fn write_atomic(path: &Path, bytes: &[u8]) -> anyhow::Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| anyhow::anyhow!("state path has no parent"))?;
    fs::create_dir_all(parent)?;
    let tmp_path = path.with_extension("json.tmp");
    fs::write(&tmp_path, bytes)?;
    // Replace in one operation, including on Windows. Unlinking first leaves
    // a crash window with no session file to recover against.
    fs::rename(&tmp_path, path)?;
    Ok(())
}

fn read_session_file_if_valid(path: &Path) -> anyhow::Result<Option<Session>> {
    let content = match fs::read_to_string(path) {
        Ok(content) => content,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };

    match serde_json::from_str(&content) {
        Ok(session) => Ok(Some(session)),
        Err(error) => {
            tracing::warn!(
                target: "aion_agent",
                path = %path.display(),
                error = %error,
                "skipping invalid session file"
            );
            Ok(None)
        }
    }
}

fn session_locks() -> &'static Mutex<HashMap<PathBuf, Weak<Mutex<()>>>> {
    static LOCKS: OnceLock<Mutex<HashMap<PathBuf, Weak<Mutex<()>>>>> = OnceLock::new();
    LOCKS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn session_lock(path: PathBuf) -> Arc<Mutex<()>> {
    let mut locks = session_locks().lock().expect("session lock registry poisoned");
    locks.retain(|_, lock| lock.strong_count() > 0);
    if let Some(lock) = locks.get(&path).and_then(Weak::upgrade) {
        return lock;
    }

    let lock = Arc::new(Mutex::new(()));
    locks.insert(path, Arc::downgrade(&lock));
    lock
}

#[cfg(test)]
fn session_lock_registry_contains(path: &Path) -> bool {
    session_locks()
        .lock()
        .expect("session lock registry poisoned")
        .contains_key(path)
}

fn encode_session_id(session_id: &str) -> String {
    let mut encoded = String::with_capacity(session_id.len());
    for byte in session_id.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.') {
            encoded.push(byte as char);
        } else {
            encoded.push('%');
            write!(&mut encoded, "{byte:02X}").expect("writing to String cannot fail");
        }
    }
    encoded
}

fn generate_session_id() -> String {
    Uuid::now_v7().to_string()
}

fn truncate_str(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        s.to_string()
    } else {
        let truncated: String = s.chars().take(max - 3).collect();
        format!("{}...", truncated)
    }
}

#[cfg(test)]
#[path = "session_test.rs"]
mod session_test;
