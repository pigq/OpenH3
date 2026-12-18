use crate::types::{MANAGED_MEDIA_REFERENCE_OWNER, PromptMediaCaps};
use std::path::Path;
use std::time::Duration;

use aion_providers::ProviderError;
use aion_tools::{Tool, view_image::ViewImageTool};
use aion_types::message::{ContentBlock, extension_to_image_media_type};
use openh3_common::constants::AIONUI_FILES_MARKER;

mod attachments;
mod media;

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

fn native_reference(path: &Path, caps: PromptMediaCaps) -> Option<&'static str> {
    use crate::types::{MANAGED_AUDIO_REFERENCE_TYPE, MANAGED_FILE_REFERENCE_TYPE, MANAGED_VIDEO_REFERENCE_TYPE};
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    match ext.as_str() {
        "wav" | "mp3" if caps.audio => Some(MANAGED_AUDIO_REFERENCE_TYPE),
        "m4a" | "ogg" if caps.audio && !caps.audio_wav_mp3_only => Some(MANAGED_AUDIO_REFERENCE_TYPE),
        "mp4" | "m4v" | "mov" | "webm" | "mkv" if caps.video => Some(MANAGED_VIDEO_REFERENCE_TYPE),
        "webm" if caps.audio && !caps.audio_wav_mp3_only => Some(MANAGED_AUDIO_REFERENCE_TYPE),
        "pdf" if caps.file => Some(MANAGED_FILE_REFERENCE_TYPE),
        "txt" | "md" | "markdown" | "csv" | "json" | "html" | "htm" | "xml" | "doc" | "docx" | "ppt" | "pptx"
        | "xls" | "xlsx"
            if caps.file && !caps.file_pdf_only =>
        {
            Some(MANAGED_FILE_REFERENCE_TYPE)
        }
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

/// Only resolved attachments from this send are inputs. Never read a path
/// mentioned in the prompt, a tool result or replayed historical text.
pub(super) async fn build_managed_content_blocks(
    content: &str,
    files: &[String],
    workspace: &str,
    caps: PromptMediaCaps,
    context_limit: Option<u64>,
) -> Result<Vec<ContentBlock>, ProviderError> {
    if files.is_empty() {
        return Ok(build_content_blocks(content, files));
    }
    let supports_images = caps.image;
    let mut blocks = {
        let mut text = strip_attachment_metadata(content, files).trim().to_owned();
        if !text.is_empty() {
            text.push_str("\n\n");
        }
        text.push_str(ATTACHED_FILES_HEADER);
        for (index, path) in files.iter().enumerate() {
            let name = Path::new(path)
                .file_name()
                .and_then(|name| name.to_str())
                .unwrap_or("attachment");
            let name: String = name
                .chars()
                .take(120)
                .map(|c| if c.is_control() { ' ' } else { c })
                .collect();
            let label = serde_json::to_string(&name).unwrap_or_else(|_| "\"attachment\"".to_owned());
            text.push_str(&format!("\n{}. attachment:{} {}", index + 1, index + 1, label));
        }
        vec![ContentBlock::Text { text }]
    };
    let images: Vec<_> = files
        .iter()
        .map(Path::new)
        .filter(|path| {
            path.extension()
                .and_then(|ext| ext.to_str())
                .and_then(extension_to_image_media_type)
                .is_some()
        })
        .collect();
    let mut remaining = 20 * 1024 * 1024_u64;
    if !images.is_empty() && !supports_images {
        if let Some(ContentBlock::Text { text }) = blocks.first_mut() {
            text.push_str("\n[No image pixels are attached to this message. For text in this image, use local ReadDocument OCR if available. Report its limitations. Do not infer visual details from file names.]");
        }
    } else if !images.is_empty() {
        append_images(&mut blocks, images, workspace, &mut remaining).await?;
    }
    // Only non-native inputs need local previews. Preserve original attachment numbers.
    let mut local = Vec::new();
    for (index, value) in files.iter().enumerate() {
        let path = Path::new(value);
        if let Some(kind) = native_reference(path, caps) {
            blocks.push(ContentBlock::ProviderItem {
                provider: MANAGED_MEDIA_REFERENCE_OWNER.into(),
                item: serde_json::json!({"type": kind, "path": value}),
            });
        } else {
            local.push((index + 1, path));
        }
    }
    attachments::append(
        &mut blocks,
        local,
        Path::new(workspace),
        supports_images,
        context_limit,
        remaining,
    )
    .await;
    Ok(blocks)
}

async fn append_images(
    blocks: &mut Vec<ContentBlock>,
    images: Vec<&Path>,
    workspace: &str,
    remaining: &mut u64,
) -> Result<(), ProviderError> {
    let invalid = || ProviderError::Api {
        status: 422,
        message: "Managed image attachment invalid".into(),
    };
    // Reuse the native image decoder's validation, including format signature
    // and MIME checks. Keep the same 20 MiB limit across this entire turn.
    let decoder = ViewImageTool::new();
    let load = async {
        for path in images {
            let file = Path::new(workspace).join(path);
            if !file.is_absolute() || path.components().any(|c| c == std::path::Component::ParentDir) {
                return Err(invalid());
            }
            #[cfg(windows)]
            crate::services::document::validate_local_path(&file).map_err(|_| invalid())?;
            let meta = tokio::fs::metadata(&file).await.map_err(|_| invalid())?;
            if !meta.is_file() || meta.len() > *remaining {
                return Err(invalid());
            }
            let mut output = decoder
                .execute_with_follow_up(serde_json::json!({"file_path":file}))
                .await;
            let Some(ContentBlock::Image { image_url }) = output.follow_up_blocks.pop() else {
                return Err(invalid());
            };
            let length = image_url
                .url
                .split_once(',')
                .map(|(_, data)| {
                    (data.len() / 4 * 3).saturating_sub(data.bytes().rev().take_while(|c| *c == b'=').count()) as u64
                })
                .ok_or_else(invalid)?;
            *remaining = remaining.checked_sub(length).ok_or_else(invalid)?;
            blocks.push(ContentBlock::Image { image_url });
        }
        Ok(())
    };
    tokio::time::timeout(Duration::from_secs(10), load)
        .await
        .map_err(|_| invalid())?
}

#[cfg(test)]
#[path = "content_test.rs"]
mod content_test;
