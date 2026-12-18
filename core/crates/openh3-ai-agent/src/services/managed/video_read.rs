use std::process::Stdio;
use std::{path::Path, time::Duration};

use base64::Engine as _;
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::{
    io::AsyncReadExt,
    time::{Instant, timeout_at},
};

const MAX_READ_SECONDS: f64 = 30.0;
const MAX_READ_FPS: f64 = 8.0;
const MAX_READ_FRAMES: usize = 24;
const MAX_OUTPUT_BYTES: usize = 16 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct VideoMetadata {
    pub duration_seconds: f64,
    pub width: u32,
    pub height: u32,
    pub source_fps: f64,
    pub has_audio: bool,
}

#[derive(Deserialize)]
struct ProbeOutput {
    #[serde(default)]
    streams: Vec<ProbeStream>,
    #[serde(default)]
    format: ProbeFormat,
}

#[derive(Deserialize)]
struct ProbeStream {
    codec_type: String,
    width: Option<u32>,
    height: Option<u32>,
    avg_frame_rate: Option<String>,
    r_frame_rate: Option<String>,
}

#[derive(Default, Deserialize)]
struct ProbeFormat {
    duration: Option<String>,
}

async fn probe_streams(path: &str) -> Result<ProbeOutput, &'static str> {
    let path = local_video_path(path)?;
    let output = run_bounded(
        media_binary("FFPROBE", "ffprobe"),
        vec![
            "-v",
            "error",
            "-show_entries",
            "format=duration:stream=codec_type,width,height,avg_frame_rate,r_frame_rate",
            "-of",
            "json",
        ]
        .into_iter()
        .map(Into::into)
        .chain(std::iter::once(path.as_os_str().to_owned()))
        .collect(),
        Duration::from_secs(20),
    )
    .await?;
    serde_json::from_slice(&output).map_err(|_| "Video metadata is unavailable.")
}

pub(super) async fn has_video_track(path: &str) -> Result<bool, &'static str> {
    let metadata = probe_streams(path).await?;
    Ok(metadata.streams.iter().any(|stream| stream.codec_type == "video"))
}

pub(crate) async fn probe(path: &str) -> Result<VideoMetadata, &'static str> {
    let metadata = probe_streams(path).await?;
    let video = metadata
        .streams
        .iter()
        .find(|stream| stream.codec_type == "video")
        .ok_or("This file has no readable video stream.")?;
    let width = video
        .width
        .filter(|value| *value > 0)
        .ok_or("Video dimensions are unavailable.")?;
    let height = video
        .height
        .filter(|value| *value > 0)
        .ok_or("Video dimensions are unavailable.")?;
    let duration_seconds = metadata
        .format
        .duration
        .as_deref()
        .and_then(|value| value.parse::<f64>().ok())
        .filter(|value| value.is_finite() && *value >= 0.0)
        .ok_or("Video duration is unavailable.")?;
    let source_fps = video
        .avg_frame_rate
        .as_deref()
        .or(video.r_frame_rate.as_deref())
        .and_then(parse_frame_rate)
        .unwrap_or(0.0);
    Ok(VideoMetadata {
        duration_seconds,
        width,
        height,
        source_fps,
        has_audio: metadata.streams.iter().any(|stream| stream.codec_type == "audio"),
    })
}

pub(crate) fn metadata_output(call: &Value, metadata: &VideoMetadata) -> Value {
    json!({
        "type": "video_metadata_call_output",
        "execution": "client",
        "call_id": call["call_id"],
        "output": {
            "duration_seconds": metadata.duration_seconds,
            "width": metadata.width,
            "height": metadata.height,
            "source_fps": metadata.source_fps,
            "has_audio": metadata.has_audio,
        }
    })
}

pub(crate) async fn read(path: &str, call: &Value) -> Result<Value, &'static str> {
    let source = local_video_path(path)?;
    let metadata = probe(path).await?;
    let execution = call["execution"].as_str().ok_or("Invalid video read request.")?;
    if execution != "client" || call["video_id"].as_str().is_none() {
        return Err("This video reference cannot be read by the desktop client.");
    }
    let start = call["start_seconds"]
        .as_f64()
        .filter(|value| value.is_finite() && *value >= 0.0)
        .ok_or("Invalid video read time range.")?;
    let end = call["end_seconds"]
        .as_f64()
        .filter(|value| value.is_finite() && *value > start)
        .ok_or("Invalid video read time range.")?;
    if end - start > MAX_READ_SECONDS {
        return Err("The requested video segment is too long. Read a shorter time range.");
    }
    let modalities = call["modalities"].as_array().ok_or("Invalid video read modalities.")?;
    let mut frames = Vec::new();
    let mut audio = None;
    if modalities.iter().any(|item| item.as_str() == Some("frames")) {
        let spec = &call["frames"];
        let fps = spec["fps"]
            .as_f64()
            .filter(|value| value.is_finite() && *value > 0.0)
            .ok_or("Invalid video frame rate.")?;
        let size = &spec["size"];
        let width = size["width"]
            .as_u64()
            .filter(|value| (1..=1280).contains(value))
            .ok_or("Requested video frame width is outside the supported range.")? as u32;
        let height = size["height"]
            .as_u64()
            .filter(|value| (1..=720).contains(value))
            .ok_or("Requested video frame height is outside the supported range.")? as u32;
        let frame_count = ((end - start) * fps).ceil() as usize;
        if fps > MAX_READ_FPS || frame_count == 0 || frame_count > MAX_READ_FRAMES {
            return Err(
                "The requested video read is too large. Use at most 8 frames per second and a shorter segment.",
            );
        }
        let crop = frame_filter_crop(&spec["crop"])?;
        let filter = format!(
            "fps={fps},{}scale={width}:{height}:force_original_aspect_ratio=decrease,pad={width}:{height}:(ow-iw)/2:(oh-ih)/2",
            crop.map(|value| format!("{value},")).unwrap_or_default()
        );
        let start_arg = start.to_string();
        let duration_arg = (end - start).to_string();
        let frame_limit = frame_count.to_string();
        let jpeg = run_bounded(
            media_binary("FFMPEG", "ffmpeg"),
            vec![
                "-v".into(),
                "error".into(),
                "-ss".into(),
                start_arg.into(),
                "-i".into(),
                source.as_os_str().to_owned(),
                "-t".into(),
                duration_arg.into(),
                "-vf".into(),
                filter.into(),
                "-frames:v".into(),
                frame_limit.into(),
                "-q:v".into(),
                "5".into(),
                "-f".into(),
                "image2pipe".into(),
                "-vcodec".into(),
                "mjpeg".into(),
                "pipe:1".into(),
            ],
            Duration::from_secs(45),
        )
        .await?;
        let encoded = split_jpeg_frames(&jpeg, MAX_OUTPUT_BYTES)?;
        if encoded.is_empty() {
            return Err("The requested video frames could not be decoded.");
        }
        frames = encoded
            .into_iter()
            .enumerate()
            .map(|(index, bytes)| {
                json!({
                    "timestamp_seconds": start + index as f64 / fps,
                    "image_url": format!("data:image/jpeg;base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes)),
                })
            })
            .collect();
    }
    if metadata.has_audio && modalities.iter().any(|item| item.as_str() == Some("audio")) {
        let start_arg = start.to_string();
        let duration_arg = (end - start).to_string();
        let wav = run_bounded(
            media_binary("FFMPEG", "ffmpeg"),
            vec![
                "-v".into(),
                "error".into(),
                "-ss".into(),
                start_arg.into(),
                "-i".into(),
                source.as_os_str().to_owned(),
                "-t".into(),
                duration_arg.into(),
                "-vn".into(),
                "-ac".into(),
                "1".into(),
                "-ar".into(),
                "16000".into(),
                "-c:a".into(),
                "pcm_s16le".into(),
                "-f".into(),
                "wav".into(),
                "pipe:1".into(),
            ],
            Duration::from_secs(45),
        )
        .await?;
        if wav.len() <= 44 || wav.len() > MAX_OUTPUT_BYTES {
            return Err("The requested audio segment is unavailable or too large.");
        }
        audio = Some(json!({
            "start_seconds": start,
            "audio_url": format!("data:audio/wav;base64,{}", base64::engine::general_purpose::STANDARD.encode(wav)),
        }));
    }
    if frames.is_empty() && audio.is_none() {
        return Err("The requested video modalities could not be read.");
    }
    let mut output = serde_json::Map::new();
    if !frames.is_empty() {
        output.insert("frames".into(), Value::Array(frames));
    }
    if let Some(audio) = audio {
        output.insert("audio".into(), audio);
    }
    Ok(Value::Object(output))
}

fn local_video_path(path: &str) -> Result<&Path, &'static str> {
    let path = Path::new(path);
    if path.is_absolute() && path.is_file() {
        Ok(path)
    } else {
        Err("The attached video is no longer available on this device.")
    }
}

fn media_binary(variable: &str, fallback: &str) -> String {
    std::env::var(format!("OPENH3_{variable}_PATH"))
        .or_else(|_| std::env::var(format!("AIONUI_{variable}_PATH")))
        .ok()
        .or_else(|| bundled_binary(&std::env::current_exe().ok()?, fallback))
        .unwrap_or_else(|| fallback.to_owned())
}

// The desktop ships the decoders alongside bundled-openh3-core/<platform>.
fn bundled_binary(executable: &Path, name: &str) -> Option<String> {
    let bundle = executable.parent()?.parent()?;
    if bundle.file_name()? != "bundled-openh3-core" {
        return None;
    }
    let path = bundle
        .parent()?
        .join("ffmpeg")
        .join(format!("{name}{}", std::env::consts::EXE_SUFFIX));
    path.is_file().then(|| path.to_string_lossy().into_owned())
}

async fn run_bounded(binary: String, args: Vec<std::ffi::OsString>, limit: Duration) -> Result<Vec<u8>, &'static str> {
    let mut command = openh3_runtime::Builder::clean_cli(binary);
    command.args(args).stderr(Stdio::null());
    let mut child = command
        .spawn()
        .map_err(|_| "The bundled video decoder is unavailable.")?;
    let deadline = Instant::now() + limit;
    let stdout = child.stdout.take().ok_or("The video decoder output is unavailable.")?;
    let mut bytes = Vec::with_capacity(MAX_OUTPUT_BYTES.min(1024 * 1024));
    let read_result = timeout_at(
        deadline,
        stdout.take(MAX_OUTPUT_BYTES as u64 + 1).read_to_end(&mut bytes),
    )
    .await
    .map_err(|_| "Video decoding timed out.")?
    .map_err(|_| "The video decoder output could not be read.")?;
    if read_result > MAX_OUTPUT_BYTES {
        let _ = child.kill().await;
        let _ = child.wait().await;
        return Err("The requested video data could not be decoded or is too large.");
    }
    let status = timeout_at(deadline, child.wait())
        .await
        .map_err(|_| "Video decoding timed out.")?
        .map_err(|_| "The video decoder did not finish.")?;
    if !status.success() {
        return Err("The requested video data could not be decoded or is too large.");
    }
    Ok(bytes)
}

fn parse_frame_rate(value: &str) -> Option<f64> {
    let (numerator, denominator) = value.split_once('/')?;
    let denominator = denominator.parse::<f64>().ok()?;
    let result = numerator.parse::<f64>().ok()? / denominator;
    (result.is_finite() && result > 0.0).then_some(result)
}

fn frame_filter_crop(raw: &Value) -> Result<Option<String>, &'static str> {
    if raw.is_null() {
        return Ok(None);
    }
    let x = raw["x"].as_u64().ok_or("Invalid video crop region.")?;
    let y = raw["y"].as_u64().ok_or("Invalid video crop region.")?;
    let width = raw["width"]
        .as_u64()
        .filter(|value| *value > 0)
        .ok_or("Invalid video crop region.")?;
    let height = raw["height"]
        .as_u64()
        .filter(|value| *value > 0)
        .ok_or("Invalid video crop region.")?;
    if x.checked_add(width).is_none_or(|edge| edge > 8192)
        || y.checked_add(height).is_none_or(|edge| edge > 8192)
        || width > 8192
        || height > 8192
    {
        return Err("Requested video crop region is outside the supported range.");
    }
    Ok(Some(format!("crop={width}:{height}:{x}:{y}")))
}

fn split_jpeg_frames(data: &[u8], max_bytes: usize) -> Result<Vec<Vec<u8>>, &'static str> {
    let mut frames = Vec::new();
    let mut start = None;
    for index in 0..data.len().saturating_sub(1) {
        if data[index] == 0xff && data[index + 1] == 0xd8 {
            start = Some(index);
        } else if data[index] == 0xff && data[index + 1] == 0xd9 {
            if let Some(frame_start) = start.take() {
                let frame = &data[frame_start..=index + 1];
                if frame.len() > max_bytes || frames.len() >= MAX_READ_FRAMES {
                    return Err("The requested video frames are too large.");
                }
                frames.push(frame.to_vec());
            }
        }
    }
    Ok(frames)
}

#[cfg(test)]
#[path = "video_read_test.rs"]
mod tests;
