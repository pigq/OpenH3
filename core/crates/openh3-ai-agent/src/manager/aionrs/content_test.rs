use aion_types::message::ContentBlock;
use openh3_common::constants::AIONUI_FILES_MARKER;

use super::{build_content_blocks, build_content_blocks_with_native_media};
use crate::types::{
    MANAGED_AUDIO_REFERENCE_TYPE, MANAGED_IMAGE_REFERENCE_TYPE, MANAGED_MEDIA_REFERENCE_OWNER, PromptMediaCaps,
};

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

#[test]
fn managed_native_media_stays_as_local_references_until_provider_projection() {
    let image = "C:/workspace/reference.png".to_owned();
    let audio = "C:/workspace/recording.wav".to_owned();
    let unsupported_image = "C:/workspace/vector.svg".to_owned();
    let video = "C:/workspace/clip.mp4".to_owned();
    let files = vec![image.clone(), audio.clone(), unsupported_image, video];

    let blocks = build_content_blocks_with_native_media(
        "Describe the attachments",
        &files,
        PromptMediaCaps {
            image: true,
            audio: true,
        },
    );

    assert_eq!(blocks.len(), 3);
    assert!(matches!(&blocks[0], ContentBlock::Text { text } if text.contains("clip.mp4")));
    let refs = blocks[1..]
        .iter()
        .map(|block| match block {
            ContentBlock::ProviderItem { provider, item } => {
                assert_eq!(provider, MANAGED_MEDIA_REFERENCE_OWNER);
                (item["type"].as_str().unwrap(), item["path"].as_str().unwrap())
            }
            _ => panic!("managed media should stay file-backed in conversation history"),
        })
        .collect::<Vec<_>>();
    assert_eq!(
        refs,
        vec![
            (MANAGED_IMAGE_REFERENCE_TYPE, image.as_str()),
            (MANAGED_AUDIO_REFERENCE_TYPE, audio.as_str())
        ]
    );
}

#[test]
fn unsupported_managed_media_remains_a_path_for_other_tools() {
    let audio = "C:/workspace/recording.wav".to_owned();
    let video = "C:/workspace/clip.mp4".to_owned();
    let files = vec![audio, video];

    let blocks = build_content_blocks_with_native_media(
        "Review these files",
        &files,
        PromptMediaCaps {
            image: true,
            audio: false,
        },
    );

    assert_eq!(blocks.len(), 1);
    assert!(
        matches!(&blocks[0], ContentBlock::Text { text } if text.contains("recording.wav") && text.contains("clip.mp4"))
    );
}
