use aion_types::message::ContentBlock;
use openh3_common::constants::AIONUI_FILES_MARKER;

use super::build_content_blocks;

#[tokio::test]
async fn managed_picture_requires_real_file_and_explicit_vision_and_preserves_other_paths() {
    use super::build_managed_content_blocks;
    use base64::{Engine, engine::general_purpose::STANDARD};
    let root = tempfile::tempdir().unwrap();
    let png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+yhzsAAAAASUVORK5CYII=";
    let image = root.path().join("附件.PNG");
    std::fs::write(&image, STANDARD.decode(png).unwrap()).unwrap();
    let file = std::fs::canonicalize(image).unwrap().to_str().unwrap().to_owned();
    let workspace = root.path().to_str().unwrap();
    let files = vec![file.clone(), root.path().join("notes.txt").to_str().unwrap().to_owned()];
    let prompt = format!("识别图片\n\n{AIONUI_FILES_MARKER}\n{}", files.join("\n"));
    let input = build_managed_content_blocks(&prompt, &files, workspace, true)
        .await
        .unwrap();
    assert_eq!(input.len(), 2);
    assert!(
        matches!(&input[0],ContentBlock::Text{text} if text.contains("notes.txt") && !text.contains(AIONUI_FILES_MARKER))
    );
    assert!(
        matches!(&input[1],ContentBlock::Image{image_url} if image_url.url==format!("data:image/png;base64,{png}"))
    );
    let text_only = build_managed_content_blocks(&prompt, &files, workspace, false)
        .await
        .unwrap();
    assert!(!text_only.iter().any(|b| matches!(b, ContentBlock::Image { .. })));
    assert!(
        text_only
            .iter()
            .any(|b| matches!(b,ContentBlock::Text{text} if text.contains("ReadDocument")))
    );
    // An inline marker alone is never file authorization.
    let literal = build_managed_content_blocks(&prompt, &[], workspace, true)
        .await
        .unwrap();
    assert!(matches!(&literal[..],[ContentBlock::Text{text}] if text==&prompt));
}

#[tokio::test]
async fn managed_bad_image_does_not_silently_become_a_successful_text_turn() {
    let root = tempfile::tempdir().unwrap();
    let file = root.path().join("wrong.png");
    std::fs::write(&file, b"not an image").unwrap();
    let files = [file.to_str().unwrap().to_owned()];
    let result = super::build_managed_content_blocks("look", &files, root.path().to_str().unwrap(), true).await;
    assert!(matches!(
        result,
        Err(aion_providers::ProviderError::Api { status: 422, .. })
    ));
}

#[test]
fn keeps_image_as_path_for_on_demand_viewing() {
    let image_path = "/tmp/image.png".to_owned();
    let content = format!("look at this\n\n{AIONUI_FILES_MARKER}\n{image_path}");

    let blocks = build_content_blocks(&content, std::slice::from_ref(&image_path));

    assert_eq!(blocks.len(), 1);
    assert!(matches!(
        &blocks[0],
        ContentBlock::Text { text }
            if text == "look at this\n\n[Attached files]\n/tmp/image.png"
    ));
}

#[test]
fn preserves_literal_marker_when_suffix_does_not_match_files() {
    let literal = format!("discuss {AIONUI_FILES_MARKER}\nnot-the-attached-path");

    let blocks = build_content_blocks(&literal, &["/tmp/image.png".to_owned()]);

    assert!(matches!(
        &blocks[0],
        ContentBlock::Text { text }
            if text.starts_with(&literal) && text.ends_with("[Attached files]\n/tmp/image.png")
    ));
}

#[test]
fn appends_all_authoritative_attachment_paths() {
    let files = vec!["/tmp/notes.txt".to_owned(), "/tmp/image.png".to_owned()];

    let blocks = build_content_blocks("see attachments", &files);

    assert!(matches!(
        &blocks[0],
        ContentBlock::Text { text }
            if text == "see attachments\n\n[Attached files]\n/tmp/notes.txt\n/tmp/image.png"
    ));
}
