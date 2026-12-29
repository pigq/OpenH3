//! Small previews retain complete rows and labels, and surface diagnostics
//! that a simple head/tail cut would discard.
use std::sync::LazyLock;

use regex::Regex;
use serde::Deserialize;
use serde_json::{Value, json};

use super::READ_OUTPUT;

const ERRORS: &str = "error|fatal|panic(ked)?|failed|failure|exception|traceback|denied|timeout|timed out";
const CJK_ERRORS: &str = "错误|异常|失败|超时";
static DIAGNOSTIC: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
        r"(?i)\b({ERRORS})\b|[A-Za-z]+(Exception|Error)\b|{CJK_ERRORS}"
    ))
    .unwrap()
});

/// Unicode word-boundary checks are costly on large multilingual logs.
/// Skip blocks without a keyword, splitting only between complete lines.
fn candidate_lines(mut text: &str) -> impl Iterator<Item = &str> {
    static KEYWORDS: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!("(?i){ERRORS}|{CJK_ERRORS}")).unwrap());
    std::iter::from_fn(move || {
        if text.is_empty() {
            return None;
        }
        let at = text.floor_char_boundary(2048);
        let end = text[at..].find('\n').map_or(text.len(), |i| at + i + 1);
        let (chunk, rest) = text.split_at(end);
        text = rest;
        Some(chunk)
    })
    .filter(|chunk| KEYWORDS.is_match(chunk))
    .flat_map(str::lines)
}

pub(super) fn excerpt(name: &str, text: &str, limit: usize, id: Option<&str>) -> String {
    let source = match id {
        Some(id) => format!("{READ_OUTPUT} id={id}"),
        None => "not cached".to_owned(),
    };
    let hint = format!("truncated ({} bytes, {source})", text.len());
    let marker = format!("\n[{hint}]\n");
    if limit <= marker.len() {
        return super::truncate_result(text, limit);
    }
    let trimmed = text.trim();
    if (trimmed.starts_with('{') && trimmed.ends_with('}') || trimmed.starts_with('[') && trimmed.ends_with(']'))
        && let Some(json) = json_preview(name, trimmed, limit, &hint)
    {
        return json;
    }

    let available = limit - marker.len();
    if let Some(separator) = table_delimiter(text) {
        // A marker between rows breaks a Markdown table and looks like data
        // in CSV. Keep the header and as many complete rows as fit.
        let mut consumed = 0;
        let mut complete = 0;
        let mut quoted = false;
        for row in text[..text.floor_char_boundary(available)].split_inclusive('\n') {
            if !row.ends_with('\n') {
                break;
            }
            if separator == ',' && row.matches('"').count() % 2 == 1 {
                quoted = !quoted;
            }
            consumed += row.len();
            if !quoted {
                complete = consumed;
            }
        }
        if complete > 0 {
            return format!("{}{marker}", &text[..complete]);
        }
    }

    // Keep the exit status and final output. Search only the unseen middle
    // for errors; include several distinct causes even in a very long log.
    let head = prefix(text, available / 3);
    let tail = suffix(text, available / 3);
    let middle = &text[head.len()..text.len() - tail.len()];
    let mut errors = String::new();
    let mut previous = "";
    for line in candidate_lines(middle) {
        let remaining = available - head.len() - tail.len() - errors.len();
        if remaining < 16 {
            break;
        }
        if line == previous {
            continue;
        }
        if let Some(hit) = DIAGNOSTIC.find(line) {
            let size = (remaining - 1).min(768);
            let start = line.floor_char_boundary(hit.start().saturating_sub(size / 3));
            let end = line.floor_char_boundary((start + size).min(line.len()));
            errors.push_str(&line[start..end]);
            errors.push('\n');
            previous = line;
        }
    }
    if errors.is_empty() {
        let head = prefix(text, available / 2);
        return format!("{head}{marker}{}", suffix(text, available - head.len()));
    }
    format!("{head}{marker}{errors}{tail}")
}

fn prefix(text: &str, size: usize) -> &str {
    let head = &text[..text.floor_char_boundary(size)];
    head.rsplit_once('\n').map_or(head, |(s, _)| s)
}

fn suffix(text: &str, size: usize) -> &str {
    let tail = &text[text.ceil_char_boundary(text.len() - size)..];
    tail.split_once('\n').map_or(tail, |(_, s)| s)
}

fn table_delimiter(text: &str) -> Option<char> {
    let mut lines = text.lines().filter(|line| !line.trim().is_empty());
    let mut first = lines.next()?;
    if first == "Exit code: 0" && lines.next()? == "STDOUT:" {
        first = lines.next()?;
    }
    let second = lines.next()?;
    // File reads have a numbered tab prefix. Timestamps and log levels are
    // also frequently tab- or pipe-delimited, without a header.
    if first.len() > 1024
        || first.trim_start().starts_with(['[', '{'])
        || first.trim_start().starts_with(|c: char| c.is_ascii_digit())
    {
        return None;
    }
    ['\t', '|', ','].into_iter().find(|sep| {
        let columns = first.matches(*sep).count();
        columns > 0
            && columns == second.matches(*sep).count()
            && (*sep != '|' || second.trim_matches([' ', '-', '|', ':']).is_empty())
    })
}

/// Only project typed receipt data. In particular, never promote instructions,
/// remote IDs or arbitrary nested fields from a tool to a checkpoint.
#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Receipt<'a> {
    id: Option<&'a str>,
    spec: Option<serde::de::IgnoredAny>,
    artifacts: Option<serde::de::IgnoredAny>,
    cloud_video_job_id: Option<&'a str>,
    comfy_job_id: Option<&'a str>,
    job_id: Option<&'a str>,
    submission_id: Option<&'a str>,
    creation_operation_id: Option<&'a str>,
    #[serde(borrow)]
    job: Option<Job<'a>>,
    #[serde(alias = "operationStopPolling")]
    stop_polling: Option<bool>,
    #[serde(alias = "operationAutomaticRetryAllowed")]
    automatic_retry_allowed: Option<bool>,
}

#[derive(Deserialize)]
struct Job<'a> {
    #[serde(rename = "submissionId")]
    submission_id: Option<&'a str>,
}

impl<'a> Receipt<'a> {
    /// Include both product aliases and the collision names assigned by
    /// aion-mcp. A file or web result containing similar JSON is not a receipt.
    pub(crate) fn source(name: &str) -> Option<&str> {
        let tool = [
            "mcp__openh3-video-media_",
            "mcp__aionui-video-media_",
            "mcp__openh3-image-generation_",
            "mcp__aionui-image-generation_",
        ]
        .iter()
        .find_map(|prefix| name.strip_prefix(prefix))
        .unwrap_or(name);
        tool.strip_prefix("openh3_")
            .or_else(|| tool.strip_prefix("aionui_"))
            .filter(|&name| {
                name.starts_with("cloud_video_")
                    || name.starts_with("comfy_")
                    || name.starts_with("h3_")
                    || name.starts_with("video_")
                    || name == "image_generation"
            })
    }

    pub(crate) fn parse(text: &'a str) -> Option<Self> {
        // For large jobs serde skips unknown payloads
        // without building a Value tree, still bounded by the reader limit.
        if text.len() > super::budget::CACHE_BYTES || !text.starts_with('{') {
            return None;
        }
        serde_json::from_str(text).ok()
    }

    pub(crate) fn valid_id(id: &str) -> bool {
        (1..=128).contains(&id.len())
            && id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b':'))
    }

    pub(crate) fn flags(&self) -> impl Iterator<Item = (&'static str, bool)> {
        [
            ("stopPolling", self.stop_polling),
            ("automaticRetryAllowed", self.automatic_retry_allowed.filter(|v| !v)),
        ]
        .into_iter()
        .filter_map(|(key, value)| Some((key, value?)))
    }

    pub(crate) fn ids(&self, tool: &str, input: Option<&'a Value>) -> impl Iterator<Item = (&'static str, &'a str)> {
        // Only the direct H3 generation snapshot has an unqualified job id.
        // videoMediaServer.ts checks spec and artifacts before h3AgentSnapshot.
        let direct = tool == "h3_generate_video"
            && self.spec.is_some()
            && self.artifacts.is_some()
            && self.stop_polling.is_some()
            && self.automatic_retry_allowed == Some(false);
        [
            // Installation flags describe the operation even after it has
            // submitted a separate job. The first ID owns the flags.
            ("creationOperationId", self.creation_operation_id),
            ("cloudVideoJobId", self.cloud_video_job_id),
            ("comfyJobId", self.comfy_job_id),
            (
                "jobId",
                self.job_id
                    .or_else(|| input?["jobId"].as_str())
                    .or(self.id.filter(|_| direct)),
            ),
            (
                "submissionId",
                self.submission_id
                    .or_else(|| self.job.as_ref()?.submission_id)
                    .or_else(|| input?["submissionId"].as_str()),
            ),
        ]
        .into_iter()
        .filter_map(|(k, id)| Some((k, id.filter(|s| Self::valid_id(s))?)))
    }
}

/// Bound the temporary parse tree as well as the final preview. Keep table
/// columns, file/part metadata and small status fields before bulky values.
fn json_preview(name: &str, text: &str, limit: usize, hint: &str) -> Option<String> {
    let mut output = json!({"_truncated":hint});
    let small = text.len() <= 512 * 1024;
    let mut parsed = small.then(|| serde_json::from_str::<Value>(text).ok()).flatten();
    if let Some(tool) = Receipt::source(name)
        && let Some(receipt) = if small {
            parsed.as_ref().and_then(|value| Receipt::deserialize(value).ok())
        } else {
            Receipt::parse(text)
        }
    {
        output = json!({});
        let mut add = |key: &str, value: Value| {
            output[key] = value;
            if output.to_string().len() > limit {
                output.as_object_mut().unwrap().remove(key);
                return false;
            }
            true
        };
        let handoff = receipt.creation_operation_id.is_some()
            && (receipt.job_id.is_some() || receipt.cloud_video_job_id.is_some());
        if !handoff {
            for (key, value) in receipt.flags() {
                add(key, value.into());
            }
        }
        for (key, id) in receipt.ids(tool, None) {
            add(key, id.into());
        }
        // Both UUIDs fit at 128 bytes, even if the marker and operation
        // flags do not. Never expose the installation stop as a job stop.
        if handoff {
            for (key, value) in receipt.flags() {
                add(
                    if key == "stopPolling" {
                        "operationStopPolling"
                    } else {
                        "operationAutomaticRetryAllowed"
                    },
                    value.into(),
                );
            }
        }
        if !add("_truncated", hint.into()) {
            add("_truncated", true.into());
        }
        if let Some(Value::Object(map)) = &mut parsed {
            if tool == "h3_generate_video" && output.get("jobId").is_some() {
                map.remove("id");
            }
            if handoff {
                map.remove("stopPolling");
                map.remove("automaticRetryAllowed");
                if let Some(Value::Object(next)) = map.get_mut("nextAction") {
                    next.remove("jobId");
                }
            }
        }
    }
    let remaining = limit.checked_sub(output.to_string().len())?.saturating_sub(1);
    if remaining < 4 {
        return Some(output.to_string());
    }
    if let Some(value) = parsed {
        let fields = match value {
            Value::Object(mut map) => {
                for key in output.as_object()?.keys() {
                    map.remove(key);
                }
                Value::Object(map)
            }
            Value::Array(rows) => {
                let mut table = json!({"row_count":rows.len()});
                table["rows"] = Value::Array(rows);
                table
            }
            _ => return None,
        };
        if let Some(Value::Object(fields)) = bounded(fields, remaining, 0) {
            output.as_object_mut()?.extend(fields);
        }
    } else if let Some(rows) = text.strip_prefix('[').and_then(|rows| large_table(rows, remaining)) {
        output["rows"] = rows;
    } else {
        // Large JSON can expand dramatically when materialized as a Value.
        // Preserve valid JSON and show the schema even when the source is huge.
        let sample = &text[..text.floor_char_boundary(remaining / 2)];
        if let Some(value) = bounded(Value::String(sample.to_owned()), remaining.saturating_sub(12), 0) {
            output["preview"] = value;
        }
    }
    let result = output.to_string();
    (result.len() <= limit).then_some(result)
}

/// Decode at most one preview's worth of complete rows from a huge array.
/// Never allocate a Value for every cell in an unbounded table.
fn large_table(rows: &str, remaining: usize) -> Option<Value> {
    let available = remaining.checked_sub(10)?;
    let mut input = &rows[..rows.floor_char_boundary(available)];
    let mut included = Vec::new();
    while !input.is_empty() {
        let mut stream = serde_json::Deserializer::from_str(input).into_iter::<Value>();
        let Some(Ok(row @ (Value::Object(_) | Value::Array(_)))) = stream.next() else {
            break;
        };
        included.push(row);
        let tail = input[stream.byte_offset()..].trim_start();
        let Some(rest) = tail.strip_prefix(',') else { break };
        input = rest;
    }
    if included.is_empty() {
        return None;
    }
    bounded(Value::Array(included), available, 0)
}

fn bounded(value: Value, limit: usize, depth: usize) -> Option<Value> {
    if limit < 2 {
        return None;
    }
    if value.to_string().len() <= limit {
        return Some(value);
    }
    if depth >= 4 {
        return None;
    }
    let mut remaining = limit - 2;
    match value {
        Value::String(text) => {
            let mut size = remaining.min(text.len());
            while size > 0 {
                let sample = format!("{}…", &text[..text.floor_char_boundary(size)]);
                if serde_json::to_string(&sample).ok()?.len() <= limit {
                    return Some(Value::String(sample));
                }
                size /= 2;
            }
            None
        }
        Value::Array(rows) => {
            let mut included = Vec::new();
            for row in rows {
                let bytes = row.to_string().len() + usize::from(!included.is_empty());
                if bytes > remaining {
                    if included.is_empty()
                        && let Some(first) = bounded(row, remaining, depth + 1)
                    {
                        included.push(first);
                    }
                    break;
                }
                remaining -= bytes;
                included.push(row);
            }
            Some(Value::Array(included))
        }
        Value::Object(fields) => {
            let mut fields: Vec<_> = fields.into_iter().take(128).collect();
            fields.sort_by_cached_key(|(_, v)| v.to_string().len());
            let count = fields.len();
            let mut included = serde_json::Map::new();
            for (i, (key, value)) in fields.into_iter().enumerate() {
                let overhead = serde_json::to_string(&key).ok()?.len() + 1 + usize::from(!included.is_empty());
                let share = (remaining / (count - i)).saturating_sub(overhead);
                if let Some(value) = bounded(value, share, depth + 1) {
                    remaining -= overhead + value.to_string().len();
                    included.insert(key, value);
                }
            }
            Some(Value::Object(included))
        }
        _ => None,
    }
}
