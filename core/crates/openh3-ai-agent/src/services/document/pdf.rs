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
    let count = pdf.page_iter().count();
    if count == 0 {
        return Err(INVALID);
    }
    out.data["pages"] = count.into();
    for number in out.select(count)? {
        out.check()?;
        let page = number as u32;
        let source = format!("page {page}");
        let text = pdf
            .extract_text_with_limit(&[page], 8 * MIB)
            .map(|s| s.trim().to_owned());
        if out.request.ocr != Ocr::Always
            && let Ok(text) = &text
            && !text.trim_matches(['\u{fffd}', '\0', '\n', ' ']).is_empty()
        {
            out.push(number, &source, "text", Ok(text.clone()))?;
            continue;
        }
        let result = out.ocr().and_then(|engine| engine.page(bytes, page));
        out.push(number, &source, "ocr", result)?;
    }
    Ok(())
}
