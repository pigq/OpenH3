use super::{CancellationToken, Extract, MAX_PARTS, Ocr, Path, Request, Value, json, platform};
use std::ops::RangeInclusive;

pub(super) const OUTPUT_LIMIT: usize = 32_768;

/// Budget JSON-escaped bytes, not characters. Reserve space for later parts so
/// that a long first sheet or paragraph cannot hide all remaining sources.
pub(super) struct Report<'a> {
    pub request: &'a Request,
    pub data: Value,
    cancel: CancellationToken,
    texts: Vec<(usize, String)>,
    recognizer: Option<platform::Recognizer>,
}

impl<'a> Report<'a> {
    pub fn new(request: &'a Request, format: &str, cancel: CancellationToken) -> Self {
        let file = Path::new(&request.file_path)
            .file_name()
            .unwrap_or_default()
            .to_string_lossy();
        Self {
            request,
            data: json!({"file":label(&file),"format":format,"parts":[],"truncated":false}),
            cancel,
            texts: Vec::new(),
            recognizer: None,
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
        if self.recognizer.is_none() {
            self.recognizer = Some(platform::Recognizer::new()?);
        }
        Ok(self.recognizer.as_mut().unwrap())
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
                self.texts.push((index, text[..end].to_owned()));
            }
        }
        self.data["parts"].as_array_mut().unwrap().push(part);
        Ok(())
    }

    pub fn finish(mut self) -> Extract<String> {
        // Short parts first, in-place in the original order. Each long part gets
        // an equal share of the remainder, including space unused by small images.
        self.texts
            .sort_by_cached_key(|(_, text)| serde_json::to_string(text).unwrap().len());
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
                part["next_offset"] = json!(self.request.offset + text[..end].chars().count());
                self.data["truncated"] = json!(true);
            } else {
                part["status"] = json!("ok");
            }
        }
        let content = self.data.to_string();
        if content.len() > OUTPUT_LIMIT {
            return Err("DOCUMENT_RESULT_TOO_LARGE");
        }
        Ok(content)
    }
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
