use crate::types::{MANAGED_MEDIA_REFERENCE_OWNER, PromptMediaCaps};
use aion_types::message::ContentBlock;
use aion_types::message::extension_to_image_media_type;
use openh3_common::constants::AIONUI_FILES_MARKER;
use std::path::Path;

const ATTACHED_FILES_HEADER: &str = "[Attached files]";

/// Build provider-independent user input from the message and its attachments.
///
/// Attachments remain local paths in the conversation snapshot. Aionrs's
/// `ViewImage` tool loads an image only when a vision-capable model requests
/// it, so a text-only leader can still receive the turn and delegate the path.
pub(super) fn build_content_blocks(content: &str, files: &[String]) -> Vec<ContentBlock> {
    let mut text = strip_attachment_metadata(content, files).trim().to_owned();
    if !files.is_empty() {
        if !text.is_empty() {
            text.push_str("\n\n");
        }
        text.push_str(ATTACHED_FILES_HEADER);
        for file_path in files {
            text.push('\n');
            text.push_str(file_path);
        }
    }

    if text.is_empty() {
        Vec::new()
    } else {
        vec![ContentBlock::Text { text }]
    }
}

pub(super) fn build_content_blocks_with_native_media(
    content: &str,
    files: &[String],
    caps: PromptMediaCaps,
) -> Vec<ContentBlock> {
    let mut blocks = build_content_blocks(content, files);
    if !caps.image && !caps.audio && !caps.file && !caps.video {
        return blocks;
    }

    for file_path in files {
        let path = Path::new(file_path);
        if caps.image
            && let Some(mime) = path
                .extension()
                .and_then(|extension| extension.to_str())
                .and_then(extension_to_image_media_type)
            && mime != "image/svg+xml"
        {
            blocks.push(ContentBlock::ProviderItem {
                provider: MANAGED_MEDIA_REFERENCE_OWNER.into(),
                item: serde_json::json!({
                    "type": crate::types::MANAGED_IMAGE_REFERENCE_TYPE,
                    "path": file_path,
                }),
            });
            continue;
        }

        let chat_audio_format_supported = !caps.audio_wav_mp3_only
            || path
                .extension()
                .and_then(|extension| extension.to_str())
                .is_some_and(|extension| {
                    extension.eq_ignore_ascii_case("wav") || extension.eq_ignore_ascii_case("mp3")
                });
        if caps.audio && chat_audio_format_supported && managed_audio_mime(path).is_some() {
            blocks.push(ContentBlock::ProviderItem {
                provider: MANAGED_MEDIA_REFERENCE_OWNER.into(),
                item: serde_json::json!({
                    "type": crate::types::MANAGED_AUDIO_REFERENCE_TYPE,
                    "path": file_path,
                }),
            });
            continue;
        }

        if caps.file
            && (!caps.file_pdf_only
                || path
                    .extension()
                    .and_then(|extension| extension.to_str())
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("pdf")))
            && managed_file_mime(path).is_some()
        {
            blocks.push(ContentBlock::ProviderItem {
                provider: MANAGED_MEDIA_REFERENCE_OWNER.into(),
                item: serde_json::json!({
                    "type": crate::types::MANAGED_FILE_REFERENCE_TYPE,
                    "path": file_path,
                }),
            });
            continue;
        }

        if caps.video && managed_video_mime(path).is_some() {
            blocks.push(ContentBlock::ProviderItem {
                provider: MANAGED_MEDIA_REFERENCE_OWNER.into(),
                item: serde_json::json!({
                    "type": crate::types::MANAGED_VIDEO_REFERENCE_TYPE,
                    "path": file_path,
                }),
            });
        }
    }

    blocks
}

fn managed_audio_mime(path: &Path) -> Option<&'static str> {
    let extension = path.extension()?.to_str()?;
    if extension.eq_ignore_ascii_case("wav") {
        Some("audio/wav")
    } else if extension.eq_ignore_ascii_case("mp3") {
        Some("audio/mpeg")
    } else if extension.eq_ignore_ascii_case("m4a") {
        Some("audio/mp4")
    } else if extension.eq_ignore_ascii_case("webm") {
        Some("audio/webm")
    } else if extension.eq_ignore_ascii_case("ogg") {
        Some("audio/ogg")
    } else {
        None
    }
}

fn managed_file_mime(path: &Path) -> Option<&'static str> {
    let extension = path.extension()?.to_str()?.to_ascii_lowercase();
    match extension.as_str() {
        "pdf" => Some("application/pdf"),
        "txt" => Some("text/plain"),
        "md" | "markdown" => Some("text/markdown"),
        "csv" => Some("text/csv"),
        "json" => Some("application/json"),
        "html" | "htm" => Some("text/html"),
        "xml" => Some("application/xml"),
        "doc" => Some("application/msword"),
        "docx" => Some("application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
        "ppt" => Some("application/vnd.ms-powerpoint"),
        "pptx" => Some("application/vnd.openxmlformats-officedocument.presentationml.presentation"),
        "xls" => Some("application/vnd.ms-excel"),
        "xlsx" => Some("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"),
        _ => None,
    }
}

fn managed_video_mime(path: &Path) -> Option<&'static str> {
    match path.extension()?.to_str()?.to_ascii_lowercase().as_str() {
        "mp4" | "m4v" | "mov" | "webm" | "mkv" => Some("video/*"),
        _ => None,
    }
}

fn strip_attachment_metadata<'a>(content: &'a str, files: &[String]) -> &'a str {
    if files.is_empty() {
        return content;
    }
    let Some((user_text, metadata)) = content.rsplit_once(AIONUI_FILES_MARKER) else {
        return content;
    };
    let metadata_files = metadata.lines().map(str::trim).filter(|line| !line.is_empty());
    if metadata_files.eq(files.iter().map(String::as_str)) {
        user_text
    } else {
        content
    }
}

#[cfg(test)]
#[path = "content_test.rs"]
mod content_test;
