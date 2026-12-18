//! Pixels from explicitly attached documents. This path does not initialize OCR.
use super::{Extract, platform};

pub(crate) struct DocumentImage {
    pub part: usize,
    pub mime: &'static str,
    pub bytes: Vec<u8>,
}

pub(super) struct Visuals {
    pub images: Vec<DocumentImage>,
    limit: usize,
    remaining: u64,
    pdf: Option<Extract<platform::PageRenderer>>,
}

impl Visuals {
    pub fn new(limit: usize, remaining: u64) -> Self {
        Self {
            images: Vec::new(),
            limit,
            remaining,
            pdf: None,
        }
    }
    fn available(&self) -> Extract<()> {
        if self.limit == 0 {
            return Err("image_input_unavailable");
        }
        if self.images.len() >= self.limit || self.remaining == 0 {
            return Err("image_limit_reached");
        }
        Ok(())
    }
    fn add(&mut self, part: usize, mime: &'static str, bytes: Vec<u8>) -> Extract<String> {
        self.remaining = self
            .remaining
            .checked_sub(bytes.len() as u64)
            .ok_or("image_limit_reached")?;
        self.images.push(DocumentImage { part, mime, bytes });
        Ok(format!("image {}", self.images.len()))
    }
    pub fn page(&mut self, part: usize, doc: &[u8]) -> Extract<String> {
        self.available()?;
        let image = self
            .pdf
            .get_or_insert_with(platform::PageRenderer::new)
            .as_mut()
            .map_err(|err| *err)?
            .png(doc, part as u32)?;
        self.add(part, "image/png", image)
    }
    pub fn picture(&mut self, part: usize, read: impl FnOnce() -> Extract<Vec<u8>>) -> Extract<String> {
        self.available()?;
        let bytes = read()?;
        let mime = if bytes.starts_with(b"\x89PNG\r\n\x1a\n") && bytes.get(12..16) == Some(b"IHDR") && bytes.len() > 32
        {
            "image/png"
        } else if bytes.starts_with(b"\xff\xd8\xff") && bytes.ends_with(b"\xff\xd9") {
            "image/jpeg"
        } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
            "image/webp"
        } else if bytes.starts_with(b"GIF89a") || bytes.starts_with(b"GIF87a") {
            "image/gif"
        } else {
            #[cfg(windows)]
            if bytes.starts_with(b"BM") || bytes.starts_with(b"II*\0") || bytes.starts_with(b"MM\0*") {
                return self.add(part, "image/png", platform::raster_png(&bytes)?);
            }
            return Err("unsupported_document_image");
        };
        self.add(part, mime, bytes)
    }
}
