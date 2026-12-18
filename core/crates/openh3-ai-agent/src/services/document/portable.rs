//! Optional local OS packages. Fixed programs and argument lists, binary
//! stdin/stdout only. No source path, workspace executable, shell or installer.
use openh3_runtime::Builder;
use std::{
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    runtime::Handle,
    time::timeout,
};

use super::{Extract, MIB};

pub(super) struct Recognizer {
    tesseract: PathBuf,
}

#[cfg(not(windows))]
pub(super) struct PageRenderer(PathBuf);

#[cfg(not(windows))]
impl PageRenderer {
    pub fn new() -> Extract<Self> {
        installed("pdftoppm").map(Self).ok_or("pdf_render_unavailable")
    }

    pub fn png(&mut self, bytes: &[u8], number: u32) -> Extract<Vec<u8>> {
        let n = number.to_string();
        let output = run(
            &self.0,
            &["-singlefile", "-png", "-scale-to", "1600", "-f", &n, "-l", &n, "-"],
            bytes,
            12 * MIB,
        )
        .map_err(|_| "pdf_render_failed")?;
        if !output.starts_with(b"\x89PNG\r\n\x1a\n") {
            return Err("pdf_render_failed");
        }
        Ok(output)
    }
}

fn installed(name: &str) -> Option<PathBuf> {
    ["/usr/bin", "/usr/local/bin", "/opt/homebrew/bin"]
        .iter()
        .map(|base| Path::new(base).join(name))
        .find(|path| path.is_file())
}

impl Recognizer {
    pub fn new() -> Extract<Self> {
        Ok(Self {
            tesseract: installed("tesseract").ok_or("ocr_unavailable")?,
        })
    }

    pub fn image(&self, bytes: &[u8]) -> Extract<String> {
        let output = run(&self.tesseract, &["stdin", "stdout"], bytes, MIB)?;
        String::from_utf8(output)
            .map(|s| s.trim().to_owned())
            .map_err(|_| "ocr_failed")
    }

    pub fn page(&mut self, bytes: &[u8], number: u32) -> Extract<String> {
        let renderer = installed("pdftoppm").ok_or("pdf_render_unavailable")?;
        let n = number.to_string();
        let data = run(
            &renderer,
            &["-singlefile", "-gray", "-scale-to", "2400", "-f", &n, "-l", &n, "-"],
            bytes,
            8 * MIB,
        )
        .map_err(|_| "pdf_render_failed")?;
        if !data.starts_with(b"P5") {
            return Err("pdf_render_failed");
        }
        self.image(&data)
    }
}

fn run(program: &Path, args: &[&str], input: &[u8], max: usize) -> Extract<Vec<u8>> {
    Handle::current().block_on(async {
        let io = async {
            let mut cmd = Builder::clean_cli(program);
            cmd.env_clear()
                .env("OMP_THREAD_LIMIT", "1")
                .current_dir("/")
                .args(args)
                .stdin(Stdio::piped())
                .stderr(Stdio::null());
            let mut child = cmd.spawn()?;
            let mut stdin = child.stdin.take().expect("piped stdin");
            let stdout = child.stdout.take().expect("piped stdout");
            let mut output = Vec::new();
            let mut reader = stdout.take(max as u64 + 1);
            tokio::try_join!(
                async move { stdin.write_all(input).await },
                reader.read_to_end(&mut output)
            )?;
            if output.len() > max || !child.wait().await?.success() {
                return Err(std::io::Error::other("OCR command failed"));
            }
            Ok(output)
        };
        timeout(Duration::from_secs(15), io)
            .await
            .map_err(|_| "ocr_timeout")?
            .map_err(|_| "ocr_failed")
    })
}

#[cfg(test)]
#[test]
fn optional_ocr_helpers_only_use_fixed_local_paths() {
    let _: fn(&Recognizer, &[u8]) -> Extract<String> = Recognizer::image;
    let _: fn(&mut Recognizer, &[u8], u32) -> Extract<String> = Recognizer::page;
    match Recognizer::new() {
        Ok(engine) => assert!(engine.tesseract.is_absolute() && engine.tesseract.is_file()),
        Err(code) => assert_eq!(code, "ocr_unavailable"),
    }
}
