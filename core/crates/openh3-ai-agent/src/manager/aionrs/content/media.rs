//! Bounded, offline previews from the desktop's packaged media binaries.
//! Only a seekable handle on the explicitly attached file reaches the decoder.
use openh3_runtime::Builder;
use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    time::timeout,
};

type Error = &'static str;
type Frames = Vec<(f64, Vec<u8>)>;
const CLIP_SECONDS: u64 = 60;
#[cfg(windows)]
const PCM_PER_SEC: u64 = 32_000;

fn binary(tool: &str) -> Option<PathBuf> {
    let name = format!("{}{}", tool, std::env::consts::EXE_SUFFIX);
    // Resources/bundled-openh3-core/<platform>/openh3-core
    let exe = std::env::current_exe().ok()?;
    if let Some(root) = exe.ancestors().nth(3)
        && exe.ancestors().nth(2)?.file_name()? == "bundled-openh3-core"
    {
        let path = root.join("ffmpeg").join(&name);
        return path.is_file().then_some(path);
    }
    #[cfg(test)]
    if cfg!(all(windows, target_arch = "x86_64")) {
        let tool = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../../resources/ffmpeg/win32-x64")
            .join(&name);
        if tool.is_file() {
            return Some(tool);
        }
    }
    None
}

fn media_command(tool: &str, path: &Path) -> Result<Builder, Error> {
    let demuxer = match path
        .extension()
        .and_then(|x| x.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase()
        .as_str()
    {
        "mov" | "mp4" | "m4a" | "m4v" => "mov",
        "mkv" | "webm" | "weba" => "matroska",
        "avi" => "avi",
        "mpeg" | "mpg" => "mpeg",
        "wmv" | "wma" => "asf",
        "mp3" => "mp3",
        "wav" => "wav",
        "flac" => "flac",
        "ogg" | "opus" => "ogg",
        "aac" => "aac",
        _ => return Err("MEDIA_FORMAT_UNSUPPORTED"),
    };
    // The fd protocol seeks directly on a regular file. It avoids loading the
    // entire video or supplying a base path for a nested playlist or sidecar.
    let file = std::fs::File::open(path).map_err(|_| "MEDIA_SOURCE_UNAVAILABLE")?;
    let mut command = Builder::clean_cli(binary(tool).ok_or("MEDIA_DECODER_UNAVAILABLE")?);
    command
        .args(["-v", "error", "-protocol_whitelist", "fd", "-f", demuxer])
        .stdin(Stdio::from(file))
        .stderr(Stdio::null());
    Ok(command)
}

async fn capture(cmd: Builder, max: u64) -> Result<Vec<u8>, Error> {
    let mut child = cmd.spawn().map_err(|_| "MEDIA_DECODER_UNAVAILABLE")?;
    let mut data = Vec::new();
    child
        .stdout
        .take()
        .ok_or("MEDIA_READ_FAILED")?
        .take(max + 1)
        .read_to_end(&mut data)
        .await
        .map_err(|_| "MEDIA_READ_FAILED")?;
    if data.len() as u64 > max {
        return Err("MEDIA_OUTPUT_TOO_LARGE");
    }
    if !child.wait().await.is_ok_and(|s| s.success()) || data.is_empty() {
        return Err("MEDIA_DECODE_FAILED");
    }
    Ok(data)
}

async fn probe(path: &Path) -> Result<Value, Error> {
    let mut query = media_command("ffprobe", path)?;
    query
        .args([
            "-show_entries",
            "format=duration:stream=codec_type,duration:stream_disposition=attached_pic",
            "-of",
            "json",
            "-i",
        ])
        .arg("fd:");
    let data = capture(query, 64 * 1024).await?;
    serde_json::from_slice(&data).map_err(|_| "MEDIA_METADATA_UNAVAILABLE")
}

fn seconds(value: &Value) -> Option<f64> {
    value["duration"]
        .as_str()?
        .parse::<f64>()
        .ok()
        .filter(|s| s.is_finite() && *s > 0.)
}

fn sample_times(duration: Option<f64>, limit: usize) -> Vec<f64> {
    if limit == 0 {
        return Vec::new();
    }
    let Some(length) = duration else { return vec![0.] };
    let count = (length.ceil() as usize).clamp(1, limit);
    (0..count)
        .map(|i| (length * (i as f64 + 0.5) * 1000. / count as f64).floor() / 1000.)
        .collect()
}

async fn frame(path: &Path, time: f64) -> Result<Vec<u8>, Error> {
    let mut command = media_command("ffmpeg", path)?;
    command
        .args(["-nostdin", "-threads", "1", "-ss", &time.to_string(), "-i"])
        .arg("fd:")
        .args([
            "-map",
            "0:V:0",
            "-frames:v",
            "1",
            "-an",
            "-sn",
            "-vf",
            "scale=w='min(768,iw)':h='min(768,ih)':force_original_aspect_ratio=decrease",
            "-threads",
            "1",
            "-q:v",
            "4",
            "-f",
            "image2pipe",
            "-vcodec",
            "mjpeg",
            "pipe:1",
        ]);
    let frame = capture(command, 1024 * 1024).await?;
    if !frame.starts_with(&[0xff, 0xd8, 0xff]) || !frame.ends_with(&[0xff, 0xd9]) {
        return Err("MEDIA_FRAME_UNAVAILABLE");
    }
    Ok(frame)
}

#[cfg(windows)]
async fn transcript(path: &Path, limit: usize) -> Result<Value, Error> {
    let mut decoder = media_command("ffmpeg", path)?;
    decoder.args(["-nostdin", "-threads", "1", "-i", "fd:"]).args([
        "-map",
        "0:a:0",
        "-t",
        &CLIP_SECONDS.to_string(),
        "-ac",
        "1",
        "-ar",
        "16000",
        "-f",
        "s16le",
        "pipe:1",
    ]);
    let pcm = capture(decoder, CLIP_SECONDS * PCM_PER_SEC).await?;
    let root = std::env::var_os("SystemRoot").ok_or("SPEECH_UNAVAILABLE")?;
    let exe = PathBuf::from(root).join("System32/WindowsPowerShell/v1.0/powershell.exe");
    let mut speech = Builder::clean_cli(exe);
    speech
        .args([
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            include_str!("recognize.ps1"),
        ])
        .stdin(Stdio::piped())
        .stderr(Stdio::null());
    // PowerShell alone reads in-memory mono PCM. ffmpeg never receives an untrusted filename.
    let mut child = speech.spawn().map_err(|_| "SPEECH_UNAVAILABLE")?;
    let mut stdin = child.stdin.take().ok_or("SPEECH_UNAVAILABLE")?;
    let output = async {
        let write = async { stdin.write_all(&pcm).await.map_err(|_| "SPEECH_UNAVAILABLE") };
        let read = async {
            let mut bytes = Vec::new();
            child
                .stdout
                .take()
                .ok_or("SPEECH_UNAVAILABLE")?
                .take(64 * 1024 + 1)
                .read_to_end(&mut bytes)
                .await
                .map_err(|_| "SPEECH_UNAVAILABLE")?;
            if bytes.len() > 64 * 1024 {
                return Err("SPEECH_OUTPUT_TOO_LARGE");
            }
            Ok(bytes)
        };
        let (_, bytes) = tokio::try_join!(write, read)?;
        drop(stdin);
        if !child.wait().await.map_err(|_| "SPEECH_UNAVAILABLE")?.success() {
            return Err("SPEECH_UNAVAILABLE");
        }
        Ok::<_, Error>(bytes)
    };
    let data = timeout(Duration::from_secs(8), output)
        .await
        .map_err(|_| "SPEECH_TIMEOUT")??;
    if data.is_empty() {
        return Err("SPEECH_UNAVAILABLE");
    }
    let mut report: Value = serde_json::from_slice(&data).map_err(|_| "SPEECH_UNAVAILABLE")?;
    let segments = report["segments"].as_array_mut().ok_or("SPEECH_UNAVAILABLE")?;
    if segments.is_empty() {
        return Err("SPEECH_NOT_RECOGNIZED");
    }
    let mut remaining = limit;
    let mut truncated = false;
    segments.retain_mut(|row| {
        if truncated || remaining < 32 {
            truncated = true;
            return false;
        }
        remaining -= 32;
        if let Some(t) = row["text"].as_str() {
            let end = t.floor_char_boundary(remaining.min(t.len()));
            remaining -= end;
            if end < t.len() {
                row["text"] = json!(&t[..end]);
                truncated = true;
            }
        }
        true
    });
    report["text_truncated"] = json!(truncated);
    report["seconds_processed"] = json!(pcm.len() as f64 / PCM_PER_SEC as f64);
    Ok(report)
}

#[cfg(not(windows))]
async fn transcript(_: &Path, _: usize) -> Result<Value, Error> {
    Err("SPEECH_UNAVAILABLE")
}

pub(super) async fn inspect(path: &Path, text_limit: usize, frame_limit: usize) -> Result<(Value, Frames), Error> {
    let info = timeout(Duration::from_secs(4), probe(path))
        .await
        .map_err(|_| "MEDIA_PROBE_TIMEOUT")??;
    let streams = info["streams"].as_array().ok_or("MEDIA_METADATA_UNAVAILABLE")?;
    let picture = streams
        .iter()
        .find(|s| s["codec_type"] == "video" && s["disposition"]["attached_pic"] != 1);
    let sound = streams.iter().find(|s| s["codec_type"] == "audio");
    if picture.is_none() && sound.is_none() {
        return Err("MEDIA_TRACK_UNAVAILABLE");
    }
    let length = seconds(&info["format"]).or_else(|| streams.iter().find_map(seconds));
    let mut metadata = json!({"duration_seconds":length,"video":picture.is_some(),"audio":sound.is_some()});
    let mut frames = Vec::new();
    if let Some(video) = picture {
        let times = sample_times(seconds(video).or(length), frame_limit);
        for time in &times {
            if let Ok(Ok(bytes)) = timeout(Duration::from_secs(5), frame(path, *time)).await {
                if frames.last().is_none_or(|(_, last)| last != &bytes) {
                    frames.push((*time, bytes))
                }
            } else {
                metadata["frames_partial"] = json!(true);
            }
        }
        if frames.is_empty() {
            metadata["frames_unavailable"] = json!(true);
        }
    }
    if let Some(audio) = sound {
        let duration = seconds(audio).or(length);
        metadata["audio_truncated"] = json!(duration.is_none_or(|seconds| seconds > CLIP_SECONDS as f64));
        metadata["local_speech_estimate"] = match timeout(Duration::from_secs(14), transcript(path, text_limit)).await {
            Ok(Ok(value)) => value,
            Ok(Err(reason)) => json!({"unavailable":reason}),
            Err(_) => json!({"unavailable":"SPEECH_TIMEOUT"}),
        };
    }
    Ok((metadata, frames))
}

#[cfg(test)]
#[path = "media_test.rs"]
mod tests;
