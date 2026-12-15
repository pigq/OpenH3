use lopdf::{Document, LoadOptions};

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
        // A page number or footer alone can mask the scanned body.
        let sparse_scan = text.chars().take(97).count() <= 96
            && pages
                .get(&page)
                .is_some_and(|id| pdf.get_page_images(*id).is_ok_and(|images| !images.is_empty()));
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
