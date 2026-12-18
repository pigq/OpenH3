use std::collections::HashSet;

use lopdf::{Document, LoadOptions, ObjectId};

use super::{Extract, MIB, Ocr, Report};

pub(super) fn read(bytes: &[u8], out: &mut Report<'_>) -> Extract<()> {
    const INVALID: &str = "DOCUMENT_INVALID_PDF";
    let options = LoadOptions {
        max_decompressed_size: Some(16 * MIB),
        ..Default::default()
    };
    let pdf = Document::load_mem_with_options(bytes, options).map_err(|_| INVALID)?;
    if pdf.is_encrypted() {
        return Err("DOCUMENT_ENCRYPTED");
    }
    let pages = pdf.get_pages();
    if pages.is_empty() {
        return Err(INVALID);
    }
    out.data["pages"] = pages.len().into();
    for number in out.select(pages.len())? {
        out.begin_part(number)?;
        let page = number as u32;
        let source = format!("page {page}");
        let text = pdf
            .extract_text_with_limit(&[page], 8 * MIB)
            .map(|s| {
                s.trim_matches(|c: char| c.is_whitespace() || c == '\u{fffd}' || c == '\0')
                    .to_owned()
            })
            .unwrap_or_default();
        if let Some(visuals) = &mut out.visuals {
            // Render the whole page so diagrams, embedded scans and nearby
            // labels reach the same model together. Keep searchable text too.
            if text.is_empty() || pages.get(&page).is_some_and(|id| has_image(&pdf, *id)) {
                let visual = visuals.page(number, bytes);
                if text.is_empty() {
                    out.push(number, &source, "page_image", visual)?;
                } else {
                    out.push(number, &source, "text", Ok(text))?;
                    let part = out.data["parts"].as_array_mut().unwrap().last_mut().unwrap();
                    match visual {
                        Ok(image) => part["page_image"] = image.into(),
                        Err(status) => part["page_image_status"] = status.into(),
                    }
                }
            } else {
                out.push(number, &source, "text", Ok(text))?;
            }
            continue;
        }
        // A page number or footer alone can mask the scanned body.
        let sparse_scan = !text.is_empty()
            && text.chars().take(97).count() <= 96
            && pages.get(&page).is_some_and(|id| has_image(&pdf, *id));
        if !text.is_empty() && !sparse_scan && out.request.ocr != Ocr::Always {
            out.push(number, &source, "text", Ok(text))?;
        } else {
            let result = out.ocr().and_then(|engine| engine.page(bytes, page));
            if text.is_empty() {
                out.push(number, &source, "ocr", result)?;
            } else {
                match result {
                    Ok(recognized) if !recognized.trim().is_empty() => {
                        out.push(number, &source, "text+ocr", Ok(format!("{text}\n[OCR]\n{recognized}")))?;
                    }
                    other => {
                        out.push(number, &source, "text", Ok(text))?;
                        let part = out.data["parts"].as_array_mut().unwrap().last_mut().unwrap();
                        part["ocr_status"] = other.err().unwrap_or("no_text_recognized").into();
                    }
                }
            }
        }
    }
    Ok(())
}

/// Inspect resource dictionaries only. A scanner can wrap the page bitmap in
/// nested Form XObjects, which a top-level image lookup would miss.
fn has_image(pdf: &Document, page: ObjectId) -> bool {
    let Ok((direct, inherited)) = pdf.get_page_resources(page) else {
        return true;
    };
    let Some(root) = direct.or_else(|| inherited.first().and_then(|id| pdf.get_dictionary(*id).ok())) else {
        return false;
    };
    let mut pending = vec![root];
    let mut seen = HashSet::new();
    let mut remaining = 1024;
    while let Some(resources) = pending.pop() {
        let Ok(objects) = pdf.get_dict_in_dict(resources, b"XObject") else {
            continue;
        };
        for (_, item) in objects.iter() {
            // Never recurse, decompress or allocate by an input-provided count.
            // An inconclusive search on a sparse page should err toward OCR.
            if remaining == 0 {
                return true;
            }
            remaining -= 1;
            let Ok((id, object)) = pdf.dereference(item) else {
                continue;
            };
            if id.is_some_and(|id| !seen.insert(id)) {
                continue;
            }
            let Ok(stream) = object.as_stream() else {
                continue;
            };
            match stream.dict.get(b"Subtype").and_then(|kind| kind.as_name()) {
                Ok(b"Image") => return true,
                Ok(b"Form") => {
                    if let Ok(inner) = pdf.get_dict_in_dict(&stream.dict, b"Resources") {
                        pending.push(inner);
                    }
                }
                _ => {}
            }
        }
    }
    false
}
