//! Process local byte streams only. No shell, Office automation, temporary files or downloads.
use super::{Extract, LOCAL_ONLY};
use std::path::{Component, Path, Prefix};
use windows::{
    Data::Pdf::{PdfDocument, PdfPageRenderOptions},
    Graphics::Imaging::{
        BitmapAlphaMode, BitmapDecoder, BitmapPixelFormat, BitmapTransform, ColorManagementMode, ExifOrientationMode,
    },
    Media::Ocr::OcrEngine,
    Storage::Streams::{DataWriter, InMemoryRandomAccessStream},
    Win32::{
        Storage::FileSystem::GetDriveTypeW,
        System::WinRT::{RO_INIT_MULTITHREADED, RoInitialize, RoUninitialize},
    },
    core::{HSTRING, Result as WinResult},
};

pub(super) fn validate_path(path: &Path) -> Extract<()> {
    let Some(Component::Prefix(prefix)) = path.components().next() else {
        return Err(LOCAL_ONLY);
    };
    // The host's local attachment picker canonicalizes to a verbatim disk path.
    // UNC, verbatim UNC, device namespaces and volume paths stay excluded.
    let (Prefix::Disk(drive) | Prefix::VerbatimDisk(drive)) = prefix.kind() else {
        return Err(LOCAL_ONLY);
    };
    if !path.is_absolute() {
        return Err(LOCAL_ONLY);
    }
    let root = HSTRING::from(format!("{}:\\", drive as char));
    // SAFETY: root is a live NUL-terminated drive root. Only removable/fixed/CD/RAM disks qualify.
    if !matches!(unsafe { GetDriveTypeW(&root) }, 2 | 3 | 5 | 6) {
        return Err(LOCAL_ONLY);
    }
    for p in path.ancestors().collect::<Vec<_>>().into_iter().rev().skip(1) {
        if let Some(s) = p.file_name().and_then(|s| s.to_str()) {
            let base = s.split('.').next().unwrap_or_default().trim_end().to_ascii_uppercase();
            if s.contains(':')
                || matches!(base.as_str(), "CON" | "NUL" | "AUX" | "PRN")
                || (base.starts_with("COM") || base.starts_with("LPT"))
                    && base.len() == 4
                    && base.as_bytes()[3].is_ascii_digit()
            {
                return Err(LOCAL_ONLY);
            }
        }
        // Check each link before following the remainder, including directory junctions.
        if p.symlink_metadata()
            .is_ok_and(|m| m.file_type().is_symlink() || is_junction(&m))
        {
            return Err(LOCAL_ONLY);
        }
    }
    Ok(())
}

fn is_junction(meta: &std::fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    meta.is_dir() && meta.file_attributes() & 0x400 != 0
}

struct Apartment;
impl Drop for Apartment {
    fn drop(&mut self) {
        // SAFETY: each successful RoInitialize is paired on this same blocking thread.
        unsafe { RoUninitialize() }
    }
}

pub(super) struct Recognizer {
    engine: OcrEngine,
    pdf: Option<PdfDocument>,
    limit: u32,
    _apartment: Apartment,
}

impl Recognizer {
    pub fn new() -> Extract<Self> {
        const UNAVAILABLE: &str = "ocr_unavailable";
        // SAFETY: this instance is created, used and dropped inside one spawn_blocking closure.
        unsafe { RoInitialize(RO_INIT_MULTITHREADED) }.map_err(|_| UNAVAILABLE)?;
        let apartment = Apartment;
        let engine = OcrEngine::TryCreateFromUserProfileLanguages()
            .or_else(|_| OcrEngine::TryCreateFromLanguage(&OcrEngine::AvailableRecognizerLanguages()?.GetAt(0)?))
            .map_err(|_| UNAVAILABLE)?;
        let limit = OcrEngine::MaxImageDimension().map_err(|_| UNAVAILABLE)?.min(3200);
        Ok(Self {
            engine,
            limit,
            pdf: None,
            _apartment: apartment,
        })
    }

    pub fn image(&self, bytes: &[u8]) -> Extract<String> {
        let stream = stream(bytes).map_err(|_| "invalid_image")?;
        self.read(&stream).map_err(|_| "ocr_failed")
    }

    pub fn page(&mut self, bytes: &[u8], number: u32) -> Extract<String> {
        let rendered = self.render(bytes, number).map_err(|_| "pdf_render_failed")?;
        self.read(&rendered).map_err(|_| "ocr_failed")
    }

    fn render(&mut self, bytes: &[u8], number: u32) -> WinResult<InMemoryRandomAccessStream> {
        if self.pdf.is_none() {
            self.pdf = Some(PdfDocument::LoadFromStreamAsync(&stream(bytes)?)?.get()?);
        }
        let page = self.pdf.as_ref().unwrap().GetPage(number - 1)?;
        let size = page.Size()?;
        let scale = (self.limit as f32 / size.Width.max(size.Height)).min(2.0);
        let options = PdfPageRenderOptions::new()?;
        options.SetDestinationWidth(((size.Width * scale) as u32).clamp(1, self.limit))?;
        options.SetDestinationHeight(((size.Height * scale) as u32).clamp(1, self.limit))?;
        let rendered = InMemoryRandomAccessStream::new()?;
        page.RenderWithOptionsToStreamAsync(&rendered, &options)?.get()?;
        page.Close()?;
        rendered.Seek(0)?;
        Ok(rendered)
    }

    fn read(&self, stream: &InMemoryRandomAccessStream) -> WinResult<String> {
        let decoder = BitmapDecoder::CreateAsync(stream)?.get()?;
        let w = decoder.PixelWidth()?;
        let h = decoder.PixelHeight()?;
        if w == 0 || h == 0 || u64::from(w) * u64::from(h) > 80_000_000 {
            return Err(windows::core::Error::from_hresult(windows::core::HRESULT(
                0x80070057u32 as i32,
            )));
        }
        let transform = BitmapTransform::new()?;
        if w.max(h) > self.limit {
            let scale = f64::from(self.limit) / f64::from(w.max(h));
            transform.SetScaledWidth(((w as f64 * scale) as u32).max(1))?;
            transform.SetScaledHeight(((h as f64 * scale) as u32).max(1))?;
        }
        let bitmap = decoder
            .GetSoftwareBitmapTransformedAsync(
                BitmapPixelFormat::Bgra8,
                BitmapAlphaMode::Ignore,
                &transform,
                ExifOrientationMode::RespectExifOrientation,
                ColorManagementMode::DoNotColorManage,
            )?
            .get()?;
        let lines = self.engine.RecognizeAsync(&bitmap)?.get()?.Lines()?;
        let mut text = Vec::new();
        for i in 0..lines.Size()? {
            text.push(lines.GetAt(i)?.Text()?.to_string_lossy());
        }
        Ok(text.join("\n"))
    }
}

fn stream(bytes: &[u8]) -> WinResult<InMemoryRandomAccessStream> {
    let stream = InMemoryRandomAccessStream::new()?;
    let writer = DataWriter::CreateDataWriter(&stream)?;
    writer.WriteBytes(bytes)?;
    writer.StoreAsync()?.get()?;
    writer.DetachStream()?;
    stream.Seek(0)?;
    Ok(stream)
}
