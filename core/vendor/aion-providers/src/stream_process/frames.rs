//! Managed SSE accepts both forms of "data:", CR/LF boundaries, comments,
//! and multi-line fields. UTF-8 is decoded only after a complete line arrives.
use crate::framing::{Frame, FrameKind};

const MAX_EVENT_BYTES: usize = 16 * 1024 * 1024;

#[derive(Default)]
pub(super) struct Frames {
    line: Vec<u8>,
    event: Option<String>,
    data: String,
    after_cr: bool,
}

impl Frames {
    pub(super) fn incomplete(&self) -> bool {
        !self.line.is_empty() || !self.data.is_empty() || self.event.is_some()
    }

    pub(super) fn push(&mut self, bytes: &[u8]) -> Result<Vec<Frame>, &'static str> {
        let mut frames = Vec::new();
        for &byte in bytes {
            if byte == b'\n' && self.after_cr {
                self.after_cr = false;
                continue;
            }
            self.after_cr = byte == b'\r';
            if !matches!(byte, b'\r' | b'\n') {
                if self.line.len() + self.data.len() >= MAX_EVENT_BYTES {
                    return Err("invalid");
                }
                self.line.push(byte);
                continue;
            }
            let line = std::str::from_utf8(&self.line).map_err(|_| "invalid")?;
            let line = line.strip_prefix('\u{feff}').unwrap_or(line);
            if line.is_empty() {
                let event = self.event.take();
                if !self.data.trim().is_empty() {
                    let data = std::mem::take(&mut self.data);
                    let kind = if data.trim() == "[DONE]" {
                        FrameKind::Done
                    } else {
                        FrameKind::Data
                    };
                    frames.push(Frame { event, data, kind });
                }
                self.data.clear();
            } else if let Some(value) = line.strip_prefix("data:") {
                if !self.data.is_empty() {
                    self.data.push('\n');
                }
                self.data.push_str(value.strip_prefix(' ').unwrap_or(value));
            } else if let Some(value) = line.strip_prefix("event:") {
                self.event = Some(value.trim().to_owned());
            }
            self.line.clear();
        }
        Ok(frames)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn split_utf8_crlf_and_comments_preserve_only_the_event() {
        let mut frames = Frames::default();
        let text =
            "\u{feff}: ping\r\n\r\nevent: response.output_text.delta\r\ndata:{\"delta\":\r\ndata: \"中文\"}\r\n\r\n";
        let parsed: Vec<_> = text
            .as_bytes()
            .chunks(1)
            .flat_map(|b| frames.push(b).unwrap())
            .collect();
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].event.as_deref(), Some("response.output_text.delta"));
        assert_eq!(parsed[0].data, "{\"delta\":\n\"中文\"}");
        assert!(!frames.incomplete());
    }

    #[test]
    fn invalid_bytes_and_truncated_frames_cannot_confirm_a_deferred_tool() {
        let mut frames = Frames::default();
        assert!(frames.push(b"event: error\r\ndata: {").unwrap().is_empty());
        assert!(frames.incomplete());
        assert_eq!(frames.push(b"\xff\n\n").unwrap_err(), "invalid");
    }
}
