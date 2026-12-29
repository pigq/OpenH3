use std::sync::{Arc, Mutex};

use crate::confirm::{ConfirmResult, ToolConfirmer};
use crate::session::{ToolProgress, ToolStep};
use aion_config::hooks::HookEngine;
use aion_protocol::events::{OutputType, ProtocolEvent, ToolCategory, ToolInfo, ToolStatus};
use aion_protocol::writer::ProtocolEmitter;
use aion_protocol::{ToolApprovalManager, ToolApprovalResult};
use aion_types::message::ContentBlock;
use aion_types::skill_types::ContextModifier;
use aion_types::tool::ToolResult;

use aion_tools::registry::ToolRegistry;

mod budget;
mod preview;

use budget::RoundBudget;
pub(crate) use budget::{READ_OUTPUT, ToolOutputs};
pub(crate) use preview::Receipt;

/// The combined output of a tool execution batch: protocol content blocks
/// paired with per-call context modifiers (None for non-skill tools).
pub struct ToolCallOutcome {
    pub results: Vec<ContentBlock>,
    pub modifiers: Vec<Option<ContextModifier>>,
    pub follow_up_blocks: Vec<ContentBlock>,
}

impl std::ops::Deref for ToolCallOutcome {
    type Target = Vec<ContentBlock>;
    fn deref(&self) -> &Self::Target {
        &self.results
    }
}

impl std::ops::DerefMut for ToolCallOutcome {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.results
    }
}

/// Partition tool calls and execute them with optional confirmation and hooks
pub async fn execute_tool_calls(
    registry: &ToolRegistry,
    tool_calls: &[ContentBlock],
    confirmer: &Arc<Mutex<ToolConfirmer>>,
    hooks: Option<&mut HookEngine>,
    compaction_level: aion_compact::CompactLevel,
    toon_enabled: bool,
) -> Result<ToolCallOutcome, ExecutionControl> {
    execute_authorized_calls(
        registry,
        tool_calls,
        confirmer,
        hooks,
        compaction_level,
        toon_enabled,
        None,
        None,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn execute_authorized_calls(
    registry: &ToolRegistry,
    tool_calls: &[ContentBlock],
    confirmer: &Arc<Mutex<ToolConfirmer>>,
    mut hooks: Option<&mut HookEngine>,
    compaction_level: aion_compact::CompactLevel,
    toon_enabled: bool,
    authorization: Option<&dyn aion_providers::LlmProvider>,
    budget: Option<&RoundBudget>,
) -> Result<ToolCallOutcome, ExecutionControl> {
    let mut results = Vec::new();
    let mut modifiers = Vec::new();
    let mut follow_up_blocks = Vec::new();

    for batch in partition(registry, tool_calls) {
        if batch.is_concurrent {
            // For concurrent batch, confirm all first, then execute approved ones.
            // Concurrent tools are never SkillTool (is_concurrency_safe=false for Skill),
            // so no skill hooks merging is needed here.
            let mut approved = Vec::new();
            for call in &batch.calls {
                match confirm_call(confirmer, call, budget)? {
                    Some(denied) => {
                        results.push(denied);
                        modifiers.push(None);
                    }
                    None => approved.push(call),
                }
            }
            if !approved.is_empty()
                && let Some(gate) = authorization
            {
                let requires_images = approved.iter().any(|call| needs_images(registry, call));
                gate.authorize_tool(requires_images)
                    .await
                    .map_err(ExecutionControl::Unauthorized)?;
            }
            // Reborrow as shared for concurrent execution.
            let hooks_shared: Option<&HookEngine> = hooks.as_deref();
            let futures: Vec<_> = approved
                .iter()
                .map(|call| execute_single(registry, call, hooks_shared, compaction_level, toon_enabled, budget))
                .collect();
            let batch_results = futures::future::join_all(futures).await;
            for (block, modifier, blocks) in batch_results {
                results.push(block);
                modifiers.push(modifier);
                follow_up_blocks.extend(blocks);
            }
        } else {
            for call in &batch.calls {
                match confirm_call(confirmer, call, budget)? {
                    Some(denied) => {
                        results.push(denied);
                        modifiers.push(None);
                    }
                    None => {
                        if let Some(gate) = authorization {
                            gate.authorize_tool(needs_images(registry, call))
                                .await
                                .map_err(ExecutionControl::Unauthorized)?;
                        }
                        // Reborrow as shared for execute_single, then reclaim mut for merge.
                        let block;
                        let modifier;
                        let blocks;
                        {
                            let hooks_shared: Option<&HookEngine> = hooks.as_deref();
                            (block, modifier, blocks) =
                                execute_single(registry, call, hooks_shared, compaction_level, toon_enabled, budget)
                                    .await;
                        }
                        // Merge skill hooks after a successful sequential execution.
                        if !block_is_error(&block) {
                            maybe_merge_skill_hooks(registry, call, hooks.as_deref_mut());
                        }
                        results.push(block);
                        modifiers.push(modifier);
                        follow_up_blocks.extend(blocks);
                    }
                }
            }
        }
    }

    Ok(ToolCallOutcome {
        results,
        modifiers,
        follow_up_blocks,
    })
}

fn needs_images(registry: &ToolRegistry, call: &ContentBlock) -> bool {
    matches!(call, ContentBlock::ToolUse { name, .. } if registry.get(name).is_some_and(|tool| tool.requires_image_input()))
}

/// Stop dispatch before another tool can start.
#[derive(Debug)]
pub enum ExecutionControl {
    Quit,
    CheckpointFailed,
    Unauthorized(aion_providers::ProviderError),
}

impl From<std::io::Error> for ExecutionControl {
    fn from(error: std::io::Error) -> Self {
        tracing::error!(target: "aion_agent", kind = ?error.kind(), "Could not save tool progress");
        Self::CheckpointFailed
    }
}

/// Confirm a single tool call. Returns Ok(Some(result)) if denied, Ok(None) if approved, Err if quit.
fn confirm_call(
    confirmer: &Arc<Mutex<ToolConfirmer>>,
    call: &ContentBlock,
    budget: Option<&RoundBudget>,
) -> Result<Option<ContentBlock>, ExecutionControl> {
    let ContentBlock::ToolUse { id, name, input, .. } = call else {
        return Ok(None);
    };

    let input_display = serde_json::to_string(input).unwrap_or_default();
    let result = confirmer
        .lock()
        .unwrap()
        .check(name, &truncate_display(&input_display, 200));

    match result {
        ConfirmResult::Approved => Ok(None),
        ConfirmResult::Denied => Ok(Some(blocked(id, "Tool execution denied by user".into(), budget))),
        ConfirmResult::Quit => Err(ExecutionControl::Quit),
    }
}

fn blocked(id: &str, mut content: String, budget: Option<&RoundBudget>) -> ContentBlock {
    if let Some(budget) = budget {
        budget.notice(&mut content);
    }
    ContentBlock::ToolResult {
        tool_use_id: id.to_owned(),
        content,
        is_error: true,
    }
}

async fn execute_single(
    registry: &ToolRegistry,
    call: &ContentBlock,
    hooks: Option<&HookEngine>,
    compaction_level: aion_compact::CompactLevel,
    toon_enabled: bool,
    budget: Option<&RoundBudget>,
) -> (ContentBlock, Option<ContextModifier>, Vec<ContentBlock>) {
    execute_and_record(
        registry,
        call,
        hooks,
        compaction_level,
        toon_enabled,
        budget,
        |result, modifier, blocks| (result, modifier, blocks),
    )
    .await
}

/// Record a returned tool result before yielding to optional post hooks. A
/// cancellation during those hooks cannot undo the tool's effects.
async fn execute_and_record<R>(
    registry: &ToolRegistry,
    call: &ContentBlock,
    hooks: Option<&HookEngine>,
    compaction_level: aion_compact::CompactLevel,
    toon_enabled: bool,
    budget: Option<&RoundBudget>,
    record: impl FnOnce(ContentBlock, Option<ContextModifier>, Vec<ContentBlock>) -> R,
) -> R {
    let ContentBlock::ToolUse { id, name, input, .. } = call else {
        unreachable!("execute_single called with non-ToolUse block")
    };

    let start = std::time::Instant::now();
    tracing::info!(target: "aion_agent", tool = %name, call_id = %id, "tool execution started");

    // Run pre-tool-use hooks
    if let Some(hook_engine) = hooks
        && let Err(e) = hook_engine.run_pre_tool_use(name, input).await
    {
        return record(blocked(id, format!("Blocked by hook: {}", e), budget), None, Vec::new());
    }

    let (result, modifier, follow_up_blocks) = match registry.get(name) {
        Some(tool) => {
            let max_size = tool.max_result_size();
            let execution = tool.execute_with_follow_up(input.clone()).await;
            let r = execution.result;
            let modifier = if r.is_error {
                None
            } else {
                tool.context_modifier_for(input)
            };
            let follow_up_blocks = if r.is_error {
                Vec::new()
            } else {
                execution.follow_up_blocks
            };
            let error_content = if r.is_error
                && name == "ExecCommand"
                && r.content.contains("PSSecurityException")
                && r.content.contains("UnauthorizedAccess")
                && input["cmd"]
                    .as_str()
                    .is_some_and(|cmd| cmd.to_ascii_lowercase().contains(".ps1"))
            {
                format!(
                    "PowerShell denied this script. An additional app approval cannot resolve this. Do not repeat the script or change system policy. Use an available dedicated tool for supported document reads.\n{}",
                    r.content
                )
            } else if r.is_error && tool.is_deferred() {
                maybe_append_deferred_hint(&r.content, tool.input_schema(), input)
            } else {
                r.content
            };
            // Project before hooks, checkpoints, protocol events or history
            // can copy a large output. Only the live reader keeps the source.
            let content = if let Some(budget) = budget {
                budget.fit(
                    name,
                    error_content,
                    max_size,
                    &follow_up_blocks,
                    compaction_level,
                    toon_enabled,
                )
            } else {
                compact(
                    &truncate_result(&error_content, max_size),
                    compaction_level,
                    toon_enabled,
                )
            };
            (
                ToolResult {
                    content,
                    is_error: r.is_error,
                },
                modifier,
                follow_up_blocks,
            )
        }
        None => (
            ToolResult {
                content: format!("Unknown tool: {}", name),
                is_error: true,
            },
            None,
            Vec::new(),
        ),
    };

    let post = hooks.filter(|h| h.has_hooks()).map(|h| (h, result.content.clone()));
    let recorded = record(
        ContentBlock::ToolResult {
            tool_use_id: id.clone(),
            content: result.content,
            is_error: result.is_error,
        },
        modifier,
        follow_up_blocks,
    );
    if let Some((hook_engine, output)) = post {
        let messages = hook_engine.run_post_tool_use(name, input, &output).await;
        if !messages.is_empty() {
            tracing::debug!(target: "aion_agent", count = messages.len(), "Post-tool hooks returned messages");
        }
    }
    let duration_ms = start.elapsed().as_millis() as u64;
    tracing::info!(target: "aion_agent", duration_ms, success = !result.is_error, "tool execution completed");
    recorded
}

/// Optional host policy evaluated after the engine's mode and capability gates.
#[async_trait::async_trait]
pub trait ApprovalLookup: Send + Sync {
    async fn decision(
        &self,
        msg_id: &str,
        call_id: &str,
        occurrence: &str,
        tool: &ToolInfo,
    ) -> Option<ToolApprovalResult>;
    fn emit_request(&self, msg_id: &str, call_id: &str, occurrence: &str, tool: &ToolInfo) -> std::io::Result<()>;
}

/// Execute tool calls with JSON stream protocol approval flow
#[allow(clippy::too_many_arguments)]
pub async fn execute_tool_calls_with_approval(
    registry: &ToolRegistry,
    tool_calls: &[ContentBlock],
    approval_manager: &Arc<ToolApprovalManager>,
    policy: Option<&dyn ApprovalLookup>,
    writer: &Arc<dyn ProtocolEmitter>,
    msg_id: &str,
    round_id: &str,
    auto_approve: bool,
    allow_list: &[String],
    hooks: Option<&mut HookEngine>,
    compaction_level: aion_compact::CompactLevel,
    toon_enabled: bool,
) -> Result<ToolCallOutcome, ExecutionControl> {
    execute_tool_calls_with_progress(
        registry,
        tool_calls,
        approval_manager,
        policy,
        writer,
        msg_id,
        round_id,
        auto_approve,
        allow_list,
        hooks,
        compaction_level,
        toon_enabled,
        &mut ToolProgress::default(),
        None,
        None,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn execute_tool_calls_with_progress(
    registry: &ToolRegistry,
    tool_calls: &[ContentBlock],
    approval_manager: &Arc<ToolApprovalManager>,
    policy: Option<&dyn ApprovalLookup>,
    writer: &Arc<dyn ProtocolEmitter>,
    msg_id: &str,
    round_id: &str,
    auto_approve: bool,
    allow_list: &[String],
    mut hooks: Option<&mut HookEngine>,
    compaction_level: aion_compact::CompactLevel,
    toon_enabled: bool,
    progress: &mut ToolProgress,
    authorization: Option<&dyn aion_providers::LlmProvider>,
    budget: Option<&RoundBudget>,
) -> Result<ToolCallOutcome, ExecutionControl> {
    let mut modifiers = Vec::new();

    for (index, call) in tool_calls.iter().enumerate() {
        let ContentBlock::ToolUse { id, name, input, .. } = call else {
            continue;
        };

        // Auto-approved tools can complete entirely within one poll. Let
        // the host's biased select observe Stop before the next approval
        // decision or dispatch, while that call is still marked unstarted.
        tokio::task::yield_now().await;

        let tool = registry.get(name);
        let category = tool.map(|t| t.category()).unwrap_or(ToolCategory::Exec);
        let description = tool.map(|t| t.describe(input)).unwrap_or_default();

        // Check if approval is needed
        let needs_approval =
            !auto_approve && !allow_list.contains(name) && !approval_manager.is_auto_approved(&category.to_string());

        if needs_approval {
            let tool = ToolInfo {
                name: name.clone(),
                category,
                args: input.clone(),
                description,
            };
            let occurrence = format!("{round_id}:{index}");
            let saved = match policy {
                Some(policy) => policy.decision(msg_id, id, &occurrence, &tool).await,
                None => None,
            };
            let answer = match saved {
                Some(decision) => Ok(decision),
                None => {
                    // The emitter may answer synchronously. Install the waiter first.
                    let rx = approval_manager.request_approval(id, &category);
                    let emitted = match policy {
                        Some(policy) => policy.emit_request(msg_id, id, &occurrence, &tool),
                        None => writer.emit(&ProtocolEvent::ToolRequest {
                            msg_id: msg_id.to_owned(),
                            call_id: id.clone(),
                            tool,
                        }),
                    };
                    if emitted.is_err() {
                        approval_manager.drop_pending(id);
                        return Err(ExecutionControl::Quit);
                    }
                    rx.await
                }
            };
            match answer {
                Ok(ToolApprovalResult::Approved) => { /* continue to execute */ }
                Ok(ToolApprovalResult::Denied { reason }) => {
                    progress.record(ToolStep::Finished(
                        blocked(id, format!("Tool denied: {reason}"), budget),
                        Vec::new(),
                    ))?;
                    let _ = writer.emit(&ProtocolEvent::ToolCancelled {
                        msg_id: msg_id.to_string(),
                        call_id: id.clone(),
                        reason,
                    });
                    modifiers.push(None);
                    continue;
                }
                Err(_) => {
                    // Channel dropped — client disconnected
                    return Err(ExecutionControl::Quit);
                }
            }
        }

        if let Some(gate) = authorization {
            gate.authorize_tool(needs_images(registry, call))
                .await
                .map_err(ExecutionControl::Unauthorized)?;
        }
        // Only a dispatched call may have had side effects. Approval waits
        // and calls later in this batch remain explicitly unstarted.
        progress.record(ToolStep::Started)?;
        let _ = writer.emit(&ProtocolEvent::ToolRunning {
            msg_id: msg_id.to_string(),
            call_id: id.clone(),
            tool_name: name.clone(),
        });

        let modifier = execute_and_record(
            registry,
            call,
            hooks.as_deref(),
            compaction_level,
            toon_enabled,
            budget,
            |result, modifier, blocks| progress.record(ToolStep::Finished(result, blocks)).map(|()| modifier),
        )
        .await?;
        let result = progress.results.last().expect("recorded tool result");
        if let ContentBlock::ToolResult { content, is_error, .. } = result {
            let status = if *is_error {
                ToolStatus::Error
            } else {
                ToolStatus::Success
            };
            let _ = writer.emit(&ProtocolEvent::ToolResult {
                msg_id: msg_id.to_string(),
                call_id: id.clone(),
                tool_name: name.clone(),
                status,
                output: content.clone(),
                output_type: OutputType::Text,
                metadata: None,
            });
        }

        // Merge skill hooks after a successful execution.
        if !block_is_error(result) {
            maybe_merge_skill_hooks(registry, call, hooks.as_deref_mut());
        }

        modifiers.push(modifier);
    }

    Ok(ToolCallOutcome {
        results: std::mem::take(&mut progress.results),
        modifiers,
        follow_up_blocks: std::mem::take(&mut progress.follow_up_blocks),
    })
}

/// If `call` is a Skill tool call that returned successfully, merge skill hooks into the engine.
fn merge_skill_hooks_into(engine: &mut HookEngine, registry: &ToolRegistry, call: &ContentBlock) {
    let ContentBlock::ToolUse { name, input, .. } = call else {
        return;
    };
    if name != "Skill" {
        return;
    }
    let Some(tool) = registry.get(name) else {
        return;
    };
    if let Some(skill_hooks) = tool.skill_hooks_for(input) {
        engine.merge_hooks(skill_hooks);
    }
}

fn maybe_merge_skill_hooks(registry: &ToolRegistry, call: &ContentBlock, hooks: Option<&mut HookEngine>) {
    if let Some(engine) = hooks {
        merge_skill_hooks_into(engine, registry, call);
    }
}

/// Returns true when a ContentBlock::ToolResult has is_error=true.
fn block_is_error(block: &ContentBlock) -> bool {
    matches!(block, ContentBlock::ToolResult { is_error: true, .. })
}

/// The registry's deferred flag does not say whether the current request
/// already includes the full schema. Report only the missing fields.
fn maybe_append_deferred_hint(original_error: &str, schema: serde_json::Value, input: &serde_json::Value) -> String {
    let missing: Vec<&str> = schema["required"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str())
                .filter(|key| input.get(key).is_none())
                .collect()
        })
        .unwrap_or_default();

    if missing.is_empty() {
        return original_error.to_string();
    }

    format!("{original_error}\n\nMissing required fields: {}.", missing.join(", "))
}

fn compact(content: &str, level: aion_compact::CompactLevel, toon_enabled: bool) -> String {
    let content = aion_compact::compact_output(content, level);
    if toon_enabled {
        aion_compact::compact_output_toon(&content)
    } else {
        content
    }
}

fn truncate_result(content: &str, max_bytes: usize) -> String {
    if content.len() <= max_bytes {
        return content.to_string();
    }
    const MARK: &str = "\n\n... [truncated] ...\n\n";
    if max_bytes <= MARK.len() {
        return content[..content.floor_char_boundary(max_bytes)].to_owned();
    }
    let available = max_bytes - MARK.len();
    let head = content.floor_char_boundary(available / 2);
    let tail = content.ceil_char_boundary(content.len() - (available - head));
    format!("{}{MARK}{}", &content[..head], &content[tail..])
}

fn truncate_display(s: &str, max: usize) -> String {
    if s.len() <= max {
        s.to_string()
    } else {
        // Find a char boundary to avoid panicking on multi-byte characters
        let end = s.char_indices().nth(max).map(|(i, _)| i).unwrap_or(s.len());
        format!("{}...", &s[..end])
    }
}

struct Batch<'a> {
    is_concurrent: bool,
    calls: Vec<&'a ContentBlock>,
}

fn partition<'a>(registry: &ToolRegistry, calls: &'a [ContentBlock]) -> Vec<Batch<'a>> {
    let mut batches: Vec<Batch<'a>> = Vec::new();

    for call in calls {
        let ContentBlock::ToolUse { name, input, .. } = call else {
            continue;
        };
        let is_safe = registry
            .get(name)
            .map(|t| t.is_concurrency_safe(input))
            .unwrap_or(false);

        match batches.last_mut() {
            Some(last) if last.is_concurrent && is_safe => {
                last.calls.push(call);
            }
            _ => {
                batches.push(Batch {
                    is_concurrent: is_safe,
                    calls: vec![call],
                });
            }
        }
    }

    batches
}

#[cfg(test)]
mod orchestration_test;

#[cfg(test)]
mod budget_test;
