use super::{CancellationToken, Extract, MAX_PARTS, Ocr, Path, Request, Value, json, platform};
use std::{
    ops::RangeInclusive,
    sync::{Arc, Mutex},
};

pub(super) const OUTPUT_LIMIT: usize = 32_768;

struct Completed {
    data: Value,
    texts: Vec<(usize, Arc<str>)>,
    offset: usize,
}

// Only the latest bounded progress crosses the blocking thread boundary.
// The OCR engine and document bytes stay local to that thread.
#[derive(Clone, Default)]
pub(super) struct Progress(Arc<Mutex<Option<Completed>>>);

impl Progress {
    pub fn timed_out(&self) -> Extract<String> {
        let mut saved = self
            .0
            .lock()
            .unwrap_or_else(|err| err.into_inner())
            .take()
            .ok_or("DOCUMENT_TIMEOUT")?;
        let next = saved.data["parts"].as_array().unwrap().len() + 1;
        saved.data["truncated"] = json!(true);
        saved.data["next_part"] = json!(next);
        saved.data["status"] = json!("timeout");
        encode(&saved.finish())
    }
}

/// Budget JSON-escaped bytes, not characters. Reserve space for later parts so
/// that a long first sheet or paragraph cannot hide all remaining sources.
pub(super) struct Report<'a> {
    pub request: &'a Request,
    pub data: Value,
    pub visuals: Option<super::Visuals>,
    cancel: CancellationToken,
    texts: Vec<(usize, Arc<str>)>,
    recognizer: Option<Extract<platform::Recognizer>>,
    progress: Progress,
}

impl<'a> Report<'a> {
    pub fn new(request: &'a Request, format: &str, cancel: CancellationToken, progress: Progress) -> Self {
        let file = Path::new(&request.file_path)
            .file_name()
            .unwrap_or_default()
            .to_string_lossy();
        Self {
            request,
            visuals: None,
            data: json!({"file":label(&file),"format":format,"parts":[],"truncated":false}),
            cancel,
            texts: Vec::new(),
            recognizer: None,
            progress,
        }
    }

    pub fn select(&mut self, total: usize) -> Extract<RangeInclusive<usize>> {
        if let Some(part) = self.request.part {
            if part > total {
                return Err("DOCUMENT_PART_OUT_OF_RANGE");
            }
            return Ok(part..=part);
        }
        if total > MAX_PARTS {
            self.data["truncated"] = json!(true);
            self.data["next_part"] = json!(MAX_PARTS + 1);
        }
        Ok(1..=total.min(MAX_PARTS))
    }

    pub fn check(&self) -> Extract<()> {
        if self.cancel.is_cancelled() {
            return Err("DOCUMENT_CANCELLED");
        }
        Ok(())
    }

    pub fn begin_part(&self, number: usize) -> Extract<()> {
        self.check()?;
        // Only tool calls return intermediate progress on timeout.
        if self.visuals.is_none() && self.request.part.is_none() && number > 1 {
            let snapshot = Completed {
                data: self.data.clone(),
                texts: self.texts.clone(),
                offset: self.request.offset,
            };
            *self.progress.0.lock().unwrap_or_else(|err| err.into_inner()) = Some(snapshot);
        }
        Ok(())
    }

    pub fn image(&mut self, bytes: &[u8]) -> Extract<String> {
        // Keep arbitrary text out of OCR decoders, including file-list input modes.
        if self.request.ocr == Ocr::Off {
            return Err("ocr_disabled");
        }
        let raster = [
            b"\x89PNG\r\n\x1a\n".as_slice(),
            b"\xff\xd8\xff",
            b"BM",
            b"II*\0",
            b"MM\0*",
            b"GIF87a",
            b"GIF89a",
        ]
        .iter()
        .any(|magic| bytes.starts_with(magic));
        let webp = bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP");
        if !raster && !webp {
            return Err("invalid_image");
        }
        self.ocr()?.image(bytes)
    }

    pub fn ocr(&mut self) -> Extract<&mut platform::Recognizer> {
        self.check()?;
        if self.request.ocr == Ocr::Off {
            return Err("ocr_disabled");
        }
        self.recognizer
            .get_or_insert_with(platform::Recognizer::new)
            .as_mut()
            .map_err(|err| *err)
    }

    pub fn push(&mut self, number: usize, source: &str, method: &str, result: Extract<String>) -> Extract<()> {
        self.push_window(number, source, method, result, self.request.offset)
    }

    // Streaming readers can discard leading characters before passing the window here.
    pub fn push_window(
        &mut self,
        number: usize,
        source: &str,
        method: &str,
        result: Extract<String>,
        skip: usize,
    ) -> Extract<()> {
        self.check()?;
        let mut part = json!({"part":number,"source":label(source),"method":method});
        match result {
            Err(status) => part["status"] = json!(status),
            Ok(text) if text.trim().is_empty() && self.request.offset == 0 => {
                part["status"] = json!(if method == "ocr" { "no_text_recognized" } else { "empty" });
            }
            Ok(text) => {
                let text = text
                    .char_indices()
                    .nth(skip)
                    .map(|(at, _)| &text[at..])
                    .ok_or("DOCUMENT_OFFSET_OUT_OF_RANGE")?;
                let index = self.data["parts"].as_array().unwrap().len();
                let end = text.floor_char_boundary(text.len().min(OUTPUT_LIMIT));
                self.texts.push((index, Arc::from(&text[..end])));
            }
        }
        self.data["parts"].as_array_mut().unwrap().push(part);
        Ok(())
    }

    pub fn finish(self) -> Value {
        Completed {
            data: self.data,
            texts: self.texts,
            offset: self.request.offset,
        }
        .finish()
    }
}

impl Completed {
    fn finish(mut self) -> Value {
        // Short parts first, in-place in the original order. Each long part gets
        // an equal share of the remainder, including space unused by small images.
        self.texts
            .sort_by_cached_key(|(_, text)| serde_json::to_string(text.as_ref()).unwrap().len());
        let count = self.texts.len();
        let mut budget = OUTPUT_LIMIT.saturating_sub(self.data.to_string().len() + count * 64);
        for (i, (index, text)) in self.texts.into_iter().enumerate() {
            let available = budget / (count - i);
            let mut end = 0;
            let mut used = 0;
            for c in text.chars() {
                let size = match c {
                    '\n' | '\r' | '\t' | '"' | '\\' | '\x08' | '\x0c' => 2,
                    '\0'..='\u{1f}' => 6,
                    _ => c.len_utf8(),
                };
                if used + size > available {
                    break;
                }
                end += c.len_utf8();
                used += size;
            }
            budget -= used;
            let part = &mut self.data["parts"][index];
            part["text"] = json!(&text[..end]);
            if end < text.len() {
                part["status"] = json!("truncated");
                part["next_offset"] = json!(self.offset + text[..end].chars().count());
                self.data["truncated"] = json!(true);
            } else if part["ocr_status"].is_string() || part["page_image_status"].is_string() {
                part["status"] = json!("partial");
            } else {
                part["status"] = json!("ok");
            }
        }
        self.data
    }
}

pub(super) fn encode(data: &Value) -> Extract<String> {
    let content = data.to_string();
    if content.len() > OUTPUT_LIMIT {
        return Err("DOCUMENT_RESULT_TOO_LARGE");
    }
    Ok(content)
}

fn label(text: &str) -> String {
    let clean: String = text
        .chars()
        .take(120)
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    if clean.len() < text.len() || clean.len() > 160 {
        format!("{}…", &clean[..clean.floor_char_boundary(157.min(clean.len()))])
    } else {
        clean
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_document_reader_returns_completed_pages_on_timeout() {
        let req: Request = serde_json::from_value(json!({"file_path":"partial.pdf"})).unwrap();
        let progress = Progress::default();
        let mut out = Report::new(&req, "pdf", CancellationToken::new(), progress.clone());
        out.data["pages"] = json!(3);
        assert_eq!(progress.timed_out(), Err("DOCUMENT_TIMEOUT"));
        out.push(1, "page 1", "text", Ok("complete".into())).unwrap();
        out.begin_part(2).unwrap();
        let result: Value = serde_json::from_str(&progress.timed_out().unwrap()).unwrap();
        assert_eq!(result["parts"][0]["text"], "complete");
        assert_eq!(result["truncated"], true);
        assert_eq!(result["next_part"], 2);
        assert_eq!(result["status"], "timeout");
    }

    #[test]
    fn native_document_reader_unavailable_local_ocr_is_explicit_and_preserves_page_text() {
        for nested in [false, true] {
            let root = tempfile::tempdir().unwrap();
            let path = root.path().join("scan.pdf");
            super::super::tests::pdf_with_form(&path, Some((500, 150, vec![255; 500 * 150])), true, nested);
            let req: Request = serde_json::from_value(json!({"file_path":"scan.pdf"})).unwrap();
            let mut out = Report::new(&req, "pdf", CancellationToken::new(), Progress::default());
            out.recognizer = Some(Err("ocr_unavailable"));
            assert_eq!(out.image(b"BM"), Err("ocr_unavailable"));
            super::super::pdf::read(&std::fs::read(path).unwrap(), &mut out).unwrap();
            let report = out.finish();
            assert_eq!(report["parts"][0]["status"], "ok");
            assert_eq!(report["parts"][1]["text"], "Page 2");
            assert_eq!(report["parts"][1]["status"], "partial");
            assert_eq!(report["parts"][1]["ocr_status"], "ocr_unavailable");
        }
    }
}
