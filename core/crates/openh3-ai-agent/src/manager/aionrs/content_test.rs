use aion_types::message::ContentBlock;
use openh3_common::constants::AIONUI_FILES_MARKER;

use super::{build_content_blocks, build_managed_content_blocks};
use crate::types::{MANAGED_AUDIO_REFERENCE_TYPE, MANAGED_MEDIA_REFERENCE_OWNER, PromptMediaCaps};

const CHAT_AUDIO_CAPS: PromptMediaCaps = PromptMediaCaps {
    image: false,
    audio: true,
    audio_wav_mp3_only: true,
    file: false,
    file_pdf_only: false,
    video: false,
};

#[tokio::test]
async fn managed_documents_include_bounded_content_from_this_turn_only() {
    use std::io::Write;
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().to_str().unwrap();
    let source = dir.path().join("报价单.docx");
    let mut package = zip::ZipWriter::new(std::fs::File::create(&source).unwrap());
    package
        .start_file("word/document.xml", zip::write::SimpleFileOptions::default())
        .unwrap();
    package.write_all(br#"<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Project VQ-271</w:t></w:r></w:p></w:body></w:document>"#).unwrap();
    package.finish().unwrap();
    std::fs::write(
        dir.path().join("notes.txt"),
        format!("hello {} END", "测".repeat(30_000)),
    )
    .unwrap();
    std::fs::write(dir.path().join("bad.pdf"), b"not a pdf").unwrap();
    let paths = ["报价单.docx", "notes.txt", "bad.pdf"].map(str::to_owned);
    let raw = build_managed_content_blocks("review", &paths, workspace, PromptMediaCaps::default(), None)
        .await
        .unwrap();
    let [ContentBlock::Text { text }] = raw.as_slice() else {
        panic!("unexpected attachment format")
    };
    assert!(text.contains("Project VQ-271") && text.contains("hello"));
    assert!(!text.contains(workspace) && !text.contains("C:\\"));
    assert!(text.contains("1. attachment:1 \"报价单.docx\""));
    assert!(text.contains("truncated") && !text.contains(" END"));
    assert!(text.contains("DOCUMENT_INVALID_PDF"));
    assert!(text.len() < 20_000);
    let path_in_prompt = format!(
        "read {}\n\n{AIONUI_FILES_MARKER}\n{}",
        source.display(),
        source.display()
    );
    let literal = build_managed_content_blocks(
        &path_in_prompt,
        &[],
        workspace,
        PromptMediaCaps {
            image: true,
            ..Default::default()
        },
        None,
    )
    .await
    .unwrap();
    assert!(matches!(&literal[..], [ContentBlock::Text{text}] if text == &path_in_prompt));
}

#[tokio::test]
async fn managed_picture_requires_real_file_and_explicit_vision_and_preserves_other_paths() {
    use base64::{Engine, engine::general_purpose::STANDARD};
    let root = tempfile::tempdir().unwrap();
    let png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+yhzsAAAAASUVORK5CYII=";
    let image = root.path().join("附件.PNG");
    std::fs::write(&image, STANDARD.decode(png).unwrap()).unwrap();
    let file = std::fs::canonicalize(image).unwrap().to_str().unwrap().to_owned();
    let workspace = root.path().to_str().unwrap();
    let files = vec![file.clone(), root.path().join("notes.txt").to_str().unwrap().to_owned()];
    let prompt = format!("识别图片\n\n{AIONUI_FILES_MARKER}\n{}", files.join("\n"));
    let input = build_managed_content_blocks(
        &prompt,
        &files,
        workspace,
        PromptMediaCaps {
            image: true,
            ..Default::default()
        },
        None,
    )
    .await
    .unwrap();
    assert_eq!(input.len(), 2);
    assert!(
        matches!(&input[0],ContentBlock::Text{text} if text.contains("notes.txt") && !text.contains(AIONUI_FILES_MARKER))
    );
    assert!(
        matches!(&input[1],ContentBlock::Image{image_url} if image_url.url==format!("data:image/png;base64,{png}"))
    );
    let text_only = build_managed_content_blocks(&prompt, &files, workspace, PromptMediaCaps::default(), None)
        .await
        .unwrap();
    assert!(!text_only.iter().any(|b| matches!(b, ContentBlock::Image { .. })));
    assert!(
        text_only
            .iter()
            .any(|b| matches!(b,ContentBlock::Text{text} if text.contains("ReadDocument")))
    );
    // An inline marker alone is never file authorization.
    let literal = build_managed_content_blocks(
        &prompt,
        &[],
        workspace,
        PromptMediaCaps {
            image: true,
            ..Default::default()
        },
        None,
    )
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
    let result = super::build_managed_content_blocks(
        "look",
        &files,
        root.path().to_str().unwrap(),
        PromptMediaCaps {
            image: true,
            ..Default::default()
        },
        None,
    )
    .await;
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

#[tokio::test]
async fn managed_native_media_stays_as_local_references_until_provider_projection() {
    let root = tempfile::tempdir().unwrap();
    let files = ["recording.wav", "report.pdf", "report.docx", "clip.mp4"]
        .map(|name| root.path().join(name).to_string_lossy().into_owned());
    let blocks = build_managed_content_blocks(
        "Describe the attachments",
        &files,
        root.path().to_str().unwrap(),
        PromptMediaCaps {
            audio: true,
            file: true,
            video: true,
            ..Default::default()
        },
        None,
    )
    .await
    .unwrap();
    assert_eq!(blocks.len(), 5);
    assert!(matches!(&blocks[0], ContentBlock::Text { text }
        if text.contains("clip.mp4") && !text.contains("Local attachment excerpts") && !text.contains(&files[0])));
    let kinds = [
        MANAGED_AUDIO_REFERENCE_TYPE,
        crate::types::MANAGED_FILE_REFERENCE_TYPE,
        crate::types::MANAGED_FILE_REFERENCE_TYPE,
        crate::types::MANAGED_VIDEO_REFERENCE_TYPE,
    ];
    for ((block, kind), path) in blocks[1..].iter().zip(kinds).zip(files) {
        assert!(matches!(block, ContentBlock::ProviderItem {provider, item}
            if provider == MANAGED_MEDIA_REFERENCE_OWNER && item["type"] == kind && item["path"] == path));
    }
}

#[tokio::test]
async fn unsupported_managed_media_uses_numbered_local_previews() {
    let root = tempfile::tempdir().unwrap();
    let blocks = build_managed_content_blocks(
        "Review these files",
        &["recording.wav".into(), "clip.mp4".into()],
        root.path().to_str().unwrap(),
        PromptMediaCaps::default(),
        None,
    )
    .await
    .unwrap();
    assert_eq!(blocks.len(), 1);
    assert!(matches!(&blocks[0], ContentBlock::Text { text }
        if text.contains("recording.wav") && text.contains("clip.mp4") && text.contains("attachment:2")
          && text.contains("ATTACHMENT_NOT_FILE")));
}

#[tokio::test]
async fn chat_completions_only_materializes_supported_audio_containers() {
    let root = tempfile::tempdir().unwrap();
    let blocks = build_managed_content_blocks(
        "Review these recordings",
        &["recording.WAV".into(), "recording.m4a".into()],
        root.path().to_str().unwrap(),
        CHAT_AUDIO_CAPS,
        None,
    )
    .await
    .unwrap();
    assert_eq!(blocks.len(), 2);
    assert!(
        matches!(&blocks[0], ContentBlock::Text { text } if text.contains("recording.m4a")
         && text.contains("\"file_index\":2") && !text.contains("\"file_index\":1"))
    );
    assert!(matches!(&blocks[1],ContentBlock::ProviderItem{item,..}
         if item["type"] == MANAGED_AUDIO_REFERENCE_TYPE && item["path"] == "recording.WAV"));
}
