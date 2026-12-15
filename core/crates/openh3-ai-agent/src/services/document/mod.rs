//! Read-only local extraction. Approval and tool lifecycle logging belong to the engine.
use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
    time::Duration,
};

use aion_protocol::events::ToolCategory;
use aion_tools::Tool;
use aion_types::tool::{JsonSchema, ToolResult};
use async_trait::async_trait;
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::Semaphore;
use tokio_util::sync::CancellationToken;

mod office;
mod pdf;
#[cfg(windows)]
#[path = "windows.rs"]
mod platform;
#[cfg(any(not(windows), test))]
mod portable;
mod report;
mod word;
#[cfg(not(windows))]
use portable as platform;
#[cfg(test)]
mod tests;

use report::{Progress, Report};

const MIB: usize = 1024 * 1024;
const MAX_FILE: usize = 32 * MIB;
const MAX_PARTS: usize = 32;
const BAD_INPUT: &str = "DOCUMENT_INVALID_INPUT";
const TOO_LARGE: &str = "DOCUMENT_TOO_LARGE (32 MiB file limit)";
const LOCAL_ONLY: &str = "DOCUMENT_LOCAL_ONLY";
const UNSUPPORTED: &str =
    "DOCUMENT_UNSUPPORTED: use DOCX, XLSX/XLSM, PDF, PNG, JPEG, BMP or TIFF. Convert legacy DOC/XLS first.";
static WORKERS: Semaphore = Semaphore::const_new(2);
type Extract<T> = Result<T, &'static str>;

#[cfg(windows)]
pub(crate) fn validate_local_path(path: &Path) -> Extract<()> {
    platform::validate_path(path)
}

pub(crate) struct ReadDocument(pub PathBuf);

impl ReadDocument {
    pub(crate) const NAME: &'static str = "ReadDocument";
}

#[derive(Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum Ocr {
    #[default]
    Auto,
    Always,
    Off,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    file_path: String,
    #[serde(default)]
    ocr: Ocr,
    part: Option<usize>,
    #[serde(default)]
    offset: usize,
}

#[async_trait]
impl Tool for ReadDocument {
    fn name(&self) -> &str {
        Self::NAME
    }

    fn description(&self) -> &str {
        "Read one local attachment in one call. DOCX body + embedded image OCR, XLSX/XLSM cells by sheet, PDF text + scanned page OCR, or PNG/JPEG/BMP/TIFF OCR. Returns bounded untrusted text, sources and status. Local OCR depends on installed languages. Prefer this over shell scripts or binary Read."
    }

    fn input_schema(&self) -> JsonSchema {
        json!({"type":"object","additionalProperties":false,"required":["file_path"],
        "properties":{
            "file_path":{"type":"string","description":"Local absolute path or workspace-relative path."},
            "ocr":{"type":"string","enum":["auto","always","off"],"description":"Default auto. Use always to OCR a PDF page even with a text layer."},
            "part":{"type":"integer","minimum":1,"description":"Optional single 1-based page, sheet or part number. Omit for overview."},
            "offset":{"type":"integer","minimum":0,"description":"Resume a selected part at next_offset (characters)."}
        }})
    }

    fn category(&self) -> ToolCategory {
        ToolCategory::Info
    }

    fn is_concurrency_safe(&self, _: &Value) -> bool {
        true
    }

    async fn execute(&self, input: Value) -> ToolResult {
        let progress = Progress::default();
        let result = tokio::time::timeout(Duration::from_secs(60), self.run(input, progress.clone()))
            .await
            .unwrap_or_else(|_| progress.timed_out());
        match result {
            Ok(content) => ToolResult {
                content,
                is_error: false,
            },
            Err(code) => ToolResult {
                content: code.into(),
                is_error: true,
            },
        }
    }
}

impl ReadDocument {
    async fn run(&self, input: Value, progress: Progress) -> Extract<String> {
        let req: Request = serde_json::from_value(input).map_err(|_| BAD_INPUT)?;
        if req.file_path.trim().is_empty()
            || req.file_path.contains('\0')
            || req.file_path.len() > 32_768
            || req.part == Some(0)
            || (req.part.is_none() && req.offset != 0)
        {
            return Err(BAD_INPUT);
        }
        let workspace = self.0.clone();
        // Hold the permit on the blocking thread, even if the turn is stopped during native decoding.
        let permit = WORKERS.acquire().await.map_err(|_| "DOCUMENT_BUSY")?;
        let cancel = CancellationToken::new();
        let _guard = cancel.clone().drop_guard();
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            extract(&workspace, req, cancel, progress)
        })
        .await
        .map_err(|_| "DOCUMENT_DECODING_FAILED")?
    }
}

fn extract(workspace: &Path, req: Request, cancel: CancellationToken, progress: Progress) -> Extract<String> {
    if req.file_path.contains("://")
        || (!cfg!(windows) && req.file_path.starts_with(['\\', '/']) && req.file_path[1..].starts_with(['\\', '/']))
    {
        return Err(LOCAL_ONLY);
    }
    let path = workspace.join(&req.file_path);
    let format = path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    if !matches!(
        format.as_str(),
        "docx" | "xlsx" | "xlsm" | "pdf" | "png" | "jpg" | "jpeg" | "bmp" | "tif" | "tiff"
    ) {
        return Err(UNSUPPORTED);
    }
    let bytes = match read_local(&path) {
        // Office may still hold an exclusive lock immediately after a save.
        // Retry only the initial read once, rechecking the same local path.
        #[cfg(windows)]
        Err("DOCUMENT_LOCKED") => {
            std::thread::sleep(Duration::from_millis(120));
            if cancel.is_cancelled() {
                return Err("DOCUMENT_CANCELLED");
            }
            read_local(&path)?
        }
        result => result?,
    };
    let mut out = Report::new(&req, &format, cancel, progress);
    match format.as_str() {
        "docx" => word::read(&bytes, &mut out)?,
        "xlsx" | "xlsm" => office::excel(&bytes, &mut out)?,
        "pdf" => pdf::read(&bytes, &mut out)?,
        _ => {
            out.select(1)?;
            if matches!(format.as_str(), "tif" | "tiff") {
                out.data["frames"] = json!("first frame only");
            }
            let result = out.image(&bytes);
            out.push(1, "image", "ocr", result)?;
        }
    }
    out.finish()
}

fn read_local(path: &Path) -> Extract<Vec<u8>> {
    #[cfg(windows)]
    platform::validate_path(path)?;
    let metadata = fs::metadata(path).map_err(io_error)?;
    if !metadata.is_file() {
        return Err("DOCUMENT_NOT_FILE");
    }
    if metadata.len() > MAX_FILE as u64 {
        return Err(TOO_LARGE);
    }
    let file = fs::File::open(path).map_err(io_error)?;
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    file.take(MAX_FILE as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(io_error)?;
    if bytes.len() > MAX_FILE {
        return Err(TOO_LARGE);
    }
    Ok(bytes)
}

fn io_error(error: std::io::Error) -> &'static str {
    #[cfg(windows)]
    if matches!(error.raw_os_error(), Some(32 | 33)) {
        return "DOCUMENT_LOCKED";
    }
    match error.kind() {
        std::io::ErrorKind::NotFound => "DOCUMENT_NOT_FOUND",
        std::io::ErrorKind::PermissionDenied => "DOCUMENT_PERMISSION_DENIED",
        _ => "DOCUMENT_IO_ERROR",
    }
}
