use super::*;

#[test]
fn short_and_unknown_duration_media_do_not_repeat_the_first_frame() {
    assert_eq!(sample_times(None, 4), [0.]);
    assert_eq!(sample_times(Some(0.02), 4), [0.01]);
    assert!(sample_times(Some(60.), 0).is_empty());
    assert_eq!(sample_times(Some(10.), 4), [1.25, 3.75, 6.25, 8.75]);
}

#[tokio::test]
async fn media_preview_rejects_invalid_data_without_reading_a_playlist() {
    if binary("ffprobe").is_none() {
        return;
    }
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("broken.mp4");
    std::fs::write(&path, b"#EXTM3U\n#EXTINF:3,\nnever-read-this.ts\n").unwrap();
    assert_eq!(inspect(&path, 1200, 1).await.unwrap_err(), "MEDIA_DECODE_FAILED");
}

#[tokio::test]
async fn media_preview_includes_distinct_frames_only_for_image_capable_models() {
    let Some(ffmpeg) = binary("ffmpeg") else { return };
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("scene 1 & 2.mp4");
    let mut cmd = Builder::clean_cli(ffmpeg);
    cmd.args([
        "-nostdin",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=c=red:s=160x96:d=1:r=10",
        "-f",
        "lavfi",
        "-i",
        "color=c=blue:s=160x96:d=1:r=10",
        "-filter_complex",
        "[0:v][1:v]concat=n=2:v=1:a=0[out]",
        "-map",
        "[out]",
        "-c:v",
        "libx264",
        "-an",
        "-n",
    ])
    .arg(&path);
    let output = cmd.output().await.unwrap();
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    let original = std::fs::read(&path).unwrap();
    let (meta, frames) = inspect(&path, 1024, 4).await.unwrap();
    assert_eq!(meta["video"], true);
    assert_eq!(meta["audio"], false);
    assert_eq!(frames.len(), 2, "{meta}");
    assert_ne!(frames[0].1, frames[1].1);
    assert_eq!((frames[0].0, frames[1].0), (0.5, 1.5));
    let (meta, frames) = inspect(&path, 1024, 0).await.unwrap();
    assert_eq!(meta["frames_unavailable"], true);
    assert!(frames.is_empty());
    assert_eq!(std::fs::read(&path).unwrap(), original);
}

#[cfg(windows)]
#[tokio::test]
async fn silent_audio_never_yields_invented_dialogue() {
    let Some(ffmpeg) = binary("ffmpeg") else { return };
    let temp = tempfile::tempdir().unwrap();
    let file = temp.path().join("silence.wav");
    let mut cmd = Builder::clean_cli(ffmpeg);
    cmd.args([
        "-nostdin",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "anullsrc=r=16000:cl=mono:d=1",
        "-n",
    ])
    .arg(&file);
    assert!(cmd.output().await.unwrap().status.success());
    let (meta, frames) = inspect(&file, 1024, 4).await.unwrap();
    assert_eq!(meta["audio"], true);
    assert!(frames.is_empty());
    assert!(
        matches!(
            meta["local_speech_estimate"]["unavailable"].as_str(),
            Some("SPEECH_NOT_RECOGNIZED" | "SPEECH_UNAVAILABLE" | "SPEECH_TIMEOUT" | "MEDIA_DECODE_FAILED")
        ),
        "{meta}"
    );
}
