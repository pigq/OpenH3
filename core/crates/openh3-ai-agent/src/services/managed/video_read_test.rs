use super::*;

#[test]
fn frame_rate_rejects_invalid_and_zero_denominators() {
    assert_eq!(parse_frame_rate("30000/1001"), Some(30000.0 / 1001.0));
    assert_eq!(parse_frame_rate("0/0"), None);
    assert_eq!(parse_frame_rate("30"), None);
}

#[test]
fn crop_accepts_bounded_regions_and_rejects_overflow() {
    assert_eq!(
        frame_filter_crop(&json!({"x":10,"y":20,"width":640,"height":360})).unwrap(),
        Some("crop=640:360:10:20".into())
    );
    assert_eq!(
        frame_filter_crop(&json!({"x":u64::MAX,"y":0,"width":1,"height":1})),
        Err("Requested video crop region is outside the supported range.")
    );
}

#[test]
fn jpeg_splitter_returns_each_complete_frame_in_order() {
    let bytes = [
        0xff, 0xd8, 1, 2, 0xff, 0xd9, 0, 0xff, 0xd8, 3, 4, 0xff, 0xd9, 0xff, 0xd8,
    ];
    assert_eq!(
        split_jpeg_frames(&bytes, 16).unwrap(),
        vec![vec![0xff, 0xd8, 1, 2, 0xff, 0xd9], vec![0xff, 0xd8, 3, 4, 0xff, 0xd9]]
    );
}

#[tokio::test]
async fn read_rejects_a_missing_video_before_launching_a_decoder() {
    let call = json!({
        "execution":"client",
        "video_id":"video-1",
        "start_seconds":0.0,
        "end_seconds":1.0,
        "modalities":["frames"],
        "frames":{"fps":1.0,"size":{"width":640,"height":360}}
    });
    assert_eq!(
        read("C:/missing/clip.mp4", &call).await,
        Err("The attached video is no longer available on this device.")
    );
}
