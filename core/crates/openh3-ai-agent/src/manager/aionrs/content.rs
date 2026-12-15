use std::path::Path;
use std::time::Duration;

use aion_providers::ProviderError;
use aion_tools::{Tool, view_image::ViewImageTool};
use aion_types::message::{ContentBlock, extension_to_image_media_type};
use openh3_common::constants::AIONUI_FILES_MARKER;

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
    supports_images: bool,
) -> Result<Vec<ContentBlock>, ProviderError> {
    let mut blocks = build_content_blocks(content, files);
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
    if images.is_empty() {
        return Ok(blocks);
    }
    if !supports_images {
        if let Some(ContentBlock::Text { text }) = blocks.first_mut() {
            text.push_str("\n[This cloud endpoint accepts text only. For text in an image, use local ReadDocument OCR if available. Report its limitations. Do not claim to have seen visual details or infer them from the file name.]");
        }
        return Ok(blocks);
    }
    let invalid = || ProviderError::Api {
        status: 422,
        message: "Managed image attachment invalid".into(),
    };
    // Reuse the native image decoder's validation, including format signature
    // and MIME checks. Keep the same 20 MiB limit across this entire turn.
    let decoder = ViewImageTool::new();
    let load = async {
        let mut remaining = 20 * 1024 * 1024_u64;
        for path in images {
            let file = Path::new(workspace).join(path);
            if !file.is_absolute() || path.components().any(|c| c == std::path::Component::ParentDir) {
                return Err(invalid());
            }
            #[cfg(windows)]
            crate::services::document::validate_local_path(&file).map_err(|_| invalid())?;
            let meta = tokio::fs::metadata(&file).await.map_err(|_| invalid())?;
            if !meta.is_file() || meta.len() > remaining {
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
            remaining = remaining.checked_sub(length).ok_or_else(invalid)?;
            blocks.push(ContentBlock::Image { image_url });
        }
        Ok(blocks)
    };
    tokio::time::timeout(Duration::from_secs(10), load)
        .await
        .map_err(|_| invalid())?
}

#[cfg(test)]
#[path = "content_test.rs"]
mod content_test;
