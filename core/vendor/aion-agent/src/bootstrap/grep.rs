use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use aion_protocol::events::ToolCategory;
use aion_tools::Tool;
use aion_types::tool::{JsonSchema, ToolResult};
use async_trait::async_trait;
use ignore::WalkBuilder;
use ignore::overrides::OverrideBuilder;
use regex::bytes::{Regex, RegexBuilder};
use serde_json::{Value, json};

#[derive(Clone, Copy)]
struct SearchLimits {
    file_bytes: usize,
    total_bytes: usize,
    entries: usize,
    lines: usize,
    output_bytes: usize,
    duration: Duration,
}

impl Default for SearchLimits {
    fn default() -> Self {
        Self {
            file_bytes: 8 * 1024 * 1024,
            total_bytes: 32 * 1024 * 1024,
            entries: 100_000,
            lines: 250,
            output_bytes: 19_000,
            duration: Duration::from_secs(15),
        }
    }
}

struct SearchRequest {
    root: PathBuf,
    pattern: String,
    glob: Option<String>,
    case_insensitive: bool,
}

struct CancelOnDrop(Arc<AtomicBool>);

impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        self.0.store(true, Ordering::Relaxed);
    }
}

/// Bounded native text search shared by the main agent and spawned agents.
pub(crate) struct GrepTool {
    cwd: PathBuf,
}

impl GrepTool {
    pub(crate) fn new(cwd: PathBuf) -> Self {
        Self { cwd }
    }
}

#[async_trait]
impl Tool for GrepTool {
    fn name(&self) -> &str {
        "Grep"
    }

    fn description(&self) -> &str {
        "Search file contents with regular expressions. Use this tool for content search. Supports path, glob filters and case_insensitive. Paths default to the workspace. Searches regular text files without following symlinks, honoring ignore files. Binary files are skipped. Searches are bounded to 15 seconds, 100000 entries, 8 MiB per file, 32 MiB total, 250 matching lines and 20000 output bytes. Partial searches report limits and skipped oversized files explicitly; narrow the path or glob and retry instead of treating partial results as proof of absence."
    }

    fn input_schema(&self) -> JsonSchema {
        json!({
            "type":"object",
            "properties":{
                "pattern":{"type":"string","description":"Regular expression to search for"},
                "path":{"type":"string","description":"File or directory to search (default: workspace)"},
                "glob":{"type":"string","description":"File filter, for example **/*.json"},
                "case_insensitive":{"type":"boolean","description":"Match without case sensitivity"}
            },
            "required":["pattern"]
        })
    }

    fn is_concurrency_safe(&self, _input: &Value) -> bool {
        true
    }

    fn category(&self) -> ToolCategory {
        ToolCategory::Info
    }

    fn max_result_size(&self) -> usize {
        20_000
    }

    fn describe(&self, input: &Value) -> String {
        format!(
            "Grep '{}' in {}",
            input["pattern"].as_str().unwrap_or(""),
            input["path"].as_str().unwrap_or(".")
        )
    }

    async fn execute(&self, input: Value) -> ToolResult {
        let Some(pattern) = input["pattern"].as_str() else {
            return error("Missing required parameter: pattern");
        };
        let path = Path::new(input["path"].as_str().unwrap_or("."));
        let request = SearchRequest {
            root: if path.is_absolute() {
                path.to_path_buf()
            } else {
                self.cwd.join(path)
            },
            pattern: pattern.to_owned(),
            glob: input["glob"].as_str().map(str::to_owned),
            case_insensitive: input["case_insensitive"].as_bool().unwrap_or(false),
        };
        run_search(request, SearchLimits::default(), Arc::new(AtomicBool::new(false))).await
    }
}

async fn run_search(request: SearchRequest, limits: SearchLimits, cancelled: Arc<AtomicBool>) -> ToolResult {
    let _guard = CancelOnDrop(cancelled.clone());
    let deadline = Instant::now() + limits.duration;
    let worker = tokio::task::spawn_blocking(move || search(request, limits, cancelled, deadline));
    match tokio::time::timeout(limits.duration, worker).await {
        Ok(Ok(result)) => result,
        Ok(Err(_)) => error("Search incomplete: search worker failed; no absence conclusion is valid."),
        Err(_) => error("Search incomplete: time limit reached; narrow the path or glob and retry."),
    }
}

fn error(message: impl Into<String>) -> ToolResult {
    ToolResult {
        content: message.into(),
        is_error: true,
    }
}

#[derive(Default)]
struct SearchOutput {
    lines: Vec<String>,
    output_bytes: usize,
    read_bytes: usize,
    searched_files: usize,
    skipped_binary: usize,
    skipped_oversized: usize,
    io_errors: usize,
    reason: Option<&'static str>,
}

impl SearchOutput {
    fn finish(self) -> ToolResult {
        let incomplete = self.reason.is_some() || self.skipped_oversized > 0 || self.io_errors > 0;
        let summary = format!(
            "matched lines={}; searched files={}; read bytes={}; skipped binary={}; skipped oversized={}; I/O errors={}",
            self.lines.len(),
            self.searched_files,
            self.read_bytes,
            self.skipped_binary,
            self.skipped_oversized,
            self.io_errors
        );
        let mut content = if incomplete {
            format!(
                "Search incomplete: {}; {summary}. Narrow the path or glob and retry.\n",
                self.reason.unwrap_or("selected files were skipped")
            )
        } else if self.lines.is_empty() {
            format!("No matches found. {summary}.\n")
        } else {
            format!("Search complete: {summary}.\n")
        };
        content.push_str(&self.lines.join("\n"));
        ToolResult {
            content,
            is_error: incomplete,
        }
    }
}

fn stopped(cancelled: &AtomicBool, deadline: Instant) -> Option<&'static str> {
    if cancelled.load(Ordering::Relaxed) {
        Some("search cancelled")
    } else if Instant::now() >= deadline {
        Some("time limit reached")
    } else {
        None
    }
}

fn search(request: SearchRequest, limits: SearchLimits, cancelled: Arc<AtomicBool>, deadline: Instant) -> ToolResult {
    if let Some(reason) = stopped(&cancelled, deadline) {
        return error(format!("Search incomplete: {reason}; search was not performed."));
    }
    let regex = match RegexBuilder::new(&request.pattern)
        .case_insensitive(request.case_insensitive)
        .build()
    {
        Ok(regex) => regex,
        Err(_) => return error("Invalid regex pattern; search was not performed."),
    };
    let glob_root = if request.root.is_file() {
        request.root.parent().unwrap_or(&request.root)
    } else {
        &request.root
    };
    let mut overrides = OverrideBuilder::new(glob_root);
    if let Some(glob) = &request.glob {
        if overrides.add(glob).is_err() {
            return error("Invalid glob pattern; search was not performed.");
        }
    }
    let overrides = match overrides.build() {
        Ok(overrides) => overrides,
        Err(_) => return error("Invalid glob pattern; search was not performed."),
    };
    let root_metadata = match std::fs::symlink_metadata(&request.root) {
        Ok(metadata) => metadata,
        Err(_) => return error("Search failed: search path does not exist or cannot be read."),
    };
    if root_metadata.file_type().is_symlink() || !(root_metadata.is_dir() || root_metadata.is_file()) {
        return error("Search failed: path must be a regular file or directory, not a symlink or special file.");
    }
    let mut output = SearchOutput::default();
    let mut walker = WalkBuilder::new(&request.root);
    walker.follow_links(false);
    for (index, entry) in walker.build().enumerate() {
        if let Some(reason) = stopped(&cancelled, deadline) {
            output.reason = Some(reason);
            break;
        }
        if index >= limits.entries {
            output.reason = Some("entry limit reached");
            break;
        }
        let entry = match entry {
            Ok(entry) => entry,
            Err(_) => {
                output.io_errors += 1;
                continue;
            }
        };
        if entry.error().is_some() {
            output.io_errors += 1;
        }
        if !entry.file_type().is_some_and(|kind| kind.is_file()) || overrides.matched(entry.path(), false).is_ignore() {
            continue;
        }
        let metadata = match entry.metadata() {
            Ok(metadata) => metadata,
            Err(_) => {
                output.io_errors += 1;
                continue;
            }
        };
        if metadata.len() > limits.file_bytes as u64 {
            output.skipped_oversized += 1;
            continue;
        }
        let mut file = match File::open(entry.path()) {
            Ok(file) => file,
            Err(_) => {
                output.io_errors += 1;
                continue;
            }
        };
        let mut bytes = Vec::new();
        let mut chunk = [0; 64 * 1024];
        loop {
            if let Some(reason) = stopped(&cancelled, deadline) {
                output.reason = Some(reason);
                break;
            }
            let remaining = limits.total_bytes.saturating_sub(output.read_bytes);
            if remaining == 0 {
                output.reason = Some("total read limit reached");
                break;
            }
            let length = chunk
                .len()
                .min(remaining)
                .min(limits.file_bytes.saturating_sub(bytes.len()) + 1);
            let count = match file.read(&mut chunk[..length]) {
                Ok(count) => count,
                Err(_) => {
                    output.io_errors += 1;
                    break;
                }
            };
            output.read_bytes += count;
            if count == 0 {
                output.searched_files += 1;
                search_lines(&regex, entry.path(), &bytes, limits, &cancelled, deadline, &mut output);
                break;
            }
            if chunk[..count].contains(&0) {
                output.skipped_binary += 1;
                break;
            }
            bytes.extend_from_slice(&chunk[..count]);
            if bytes.len() > limits.file_bytes {
                output.skipped_oversized += 1;
                break;
            }
        }
        if output.reason.is_some() {
            break;
        }
    }
    output.finish()
}

fn search_lines(
    regex: &Regex,
    path: &Path,
    bytes: &[u8],
    limits: SearchLimits,
    cancelled: &AtomicBool,
    deadline: Instant,
    output: &mut SearchOutput,
) {
    for (index, line) in bytes.split_inclusive(|byte| *byte == b'\n').enumerate() {
        if let Some(reason) = stopped(cancelled, deadline) {
            output.reason = Some(reason);
            break;
        }
        let line = line.strip_suffix(b"\n").unwrap_or(line);
        let line = line.strip_suffix(b"\r").unwrap_or(line);
        let Some(found) = regex.find(line) else {
            continue;
        };
        let start = found.start().saturating_sub(128);
        let end = (start + 2048).min(line.len());
        let clipped = start > 0 || end < line.len();
        let text = String::from_utf8_lossy(&line[start..end]);
        let result = format!(
            "{}:{}:{}{}",
            path.display(),
            index + 1,
            text,
            if clipped { " [line truncated]" } else { "" }
        );
        if output.output_bytes + result.len() + 1 > limits.output_bytes {
            output.reason = Some("output limit reached");
            break;
        }
        output.output_bytes += result.len() + 1;
        output.lines.push(result);
        if clipped {
            output.reason = Some("matching line truncated");
            break;
        }
        if output.lines.len() >= limits.lines {
            output.reason = Some("matching line limit reached");
            break;
        }
    }
}

#[cfg(test)]
#[path = "grep_test.rs"]
mod tests;
