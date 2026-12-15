use calamine::{Data, Reader, Xlsx, XlsxFormulaMetadata};
use quick_xml::{Reader as XmlReader, events::Event};
use std::io::{Cursor, Read};
use zip::ZipArchive;

use super::{Extract, MIB, Report, report::OUTPUT_LIMIT};

pub(super) const BAD_OFFICE: &str = "DOCUMENT_INVALID_OFFICE";
pub(super) const LIMIT: &str = "DOCUMENT_OFFICE_LIMIT";
pub(super) const MAX_XML: usize = 16 * MIB;
pub(super) type Package<'a> = ZipArchive<Cursor<&'a [u8]>>;

// A small compressed file may contain a disproportionately large XML payload.
pub(super) fn package(bytes: &[u8]) -> Extract<Package<'_>> {
    let mut zip = ZipArchive::new(Cursor::new(bytes)).map_err(|_| BAD_OFFICE)?;
    if zip.len() > 4096 {
        return Err(LIMIT);
    }
    let mut left = 96 * MIB as u64;
    for i in 0..zip.len() {
        let file = zip.by_index_raw(i).map_err(|_| BAD_OFFICE)?;
        left = left.checked_sub(file.size()).ok_or(LIMIT)?;
    }
    Ok(zip)
}

pub(super) fn entry(zip: &mut Package<'_>, path: &str, limit: usize) -> Extract<Vec<u8>> {
    let file = zip.by_name(path).map_err(|_| BAD_OFFICE)?;
    if file.size() > limit as u64 {
        return Err(LIMIT);
    }
    let mut bytes = Vec::new();
    file.take(limit as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| BAD_OFFICE)?;
    if bytes.len() > limit {
        return Err(LIMIT);
    }
    Ok(bytes)
}

pub(super) fn excel(bytes: &[u8], out: &mut Report<'_>) -> Extract<()> {
    check_workbook(package(bytes)?)?;
    let mut book = Xlsx::new(Cursor::new(bytes)).map_err(|_| BAD_OFFICE)?;
    let names = book.sheet_names();
    out.data["sheets"] = names.len().into();
    for part in out.select(names.len())? {
        out.begin_part(part)?;
        let name = &names[part - 1];
        let rows = sheet(&mut book, name, out);
        out.push_window(part, name, "cells", rows, 0)?;
    }
    Ok(())
}

fn check_workbook(mut zip: Package<'_>) -> Extract<()> {
    // Calamine reserves sharedStrings.uniqueCount before reading any cells.
    // Bound that metadata separately from the ZIP central-directory sizes.
    for i in 0..zip.len() {
        let file = zip.by_index_raw(i).map_err(|_| BAD_OFFICE)?;
        if !file.name().to_ascii_lowercase().ends_with("sharedstrings.xml") {
            continue;
        }
        let path = file.name().to_owned();
        drop(file);
        let xml = entry(&mut zip, &path, MAX_XML)?;
        let mut reader = XmlReader::from_reader(xml.as_slice());
        loop {
            match reader.read_event().map_err(|_| BAD_OFFICE)? {
                Event::Start(e) | Event::Empty(e) if e.local_name().as_ref() == b"sst" => {
                    if let Some(attr) = e.try_get_attribute("uniqueCount").map_err(|_| BAD_OFFICE)? {
                        let count: usize = std::str::from_utf8(&attr.value)
                            .map_err(|_| BAD_OFFICE)?
                            .parse()
                            .map_err(|_| LIMIT)?;
                        if count > 1_000_000 {
                            return Err(LIMIT);
                        }
                    }
                    break;
                }
                Event::Eof | Event::DocType(_) => return Err(BAD_OFFICE),
                _ => {}
            }
        }
    }
    Ok(())
}

// Read cell records directly. A dense range for A1 and XFD1048576 alone would
// allocate billions of empty cells. Formulas are inert text, never evaluated.
fn sheet(book: &mut Xlsx<Cursor<&[u8]>>, name: &str, out: &Report<'_>) -> Extract<String> {
    let mut cells = book.worksheet_cells_reader(name).map_err(|_| "sheet_unavailable")?;
    let mut rows = String::new();
    let mut row = None;
    let mut skip = out.request.offset;
    // Keep shared IDs as metadata: expanding them would allocate by an untrusted index.
    while let Some(cell) = cells.next_cell_with_formula_metadata().map_err(|_| "sheet_invalid")? {
        let (r, c) = cell.pos;
        let has_value = !matches!(cell.value, calamine::DataRef::Empty);
        let value = match Data::from(cell.value) {
            Data::Empty if cell.formula.is_none() => continue,
            Data::DateTime(d) if !d.is_duration() => {
                let (y, m, d, h, min, s, _) = d.to_ymd_hms_milli();
                if (h, min, s) == (0, 0, 0) {
                    format!("{y:04}-{m:02}-{d:02}")
                } else {
                    format!("{y:04}-{m:02}-{d:02} {h:02}:{min:02}:{s:02}")
                }
            }
            other => other.to_string(),
        };
        if row != Some(r) {
            out.check()?;
            if row.is_some() {
                rows.push('\n');
            }
            row = Some(r);
        } else {
            rows.push('\t');
        }
        rows.push_str(&column(c));
        rows.push_str(&(u64::from(r) + 1).to_string());
        rows.push('=');
        if let Some(formula) = cell.formula {
            match formula {
                XlsxFormulaMetadata::Normal { formula } => push_field(&mut rows, &formula),
                XlsxFormulaMetadata::Shared {
                    formula, shared_index, ..
                } => {
                    push_field(&mut rows, &formula);
                    rows.push_str(&format!(" [shared={shared_index}]"));
                }
                XlsxFormulaMetadata::SharedDerived { shared_index } => {
                    rows.push_str(&format!("[shared={shared_index}]"))
                }
                _ => rows.push_str("[formula]"),
            }
            if has_value {
                rows.push_str(" [cached=");
                push_field(&mut rows, &value);
                rows.push(']');
            } else {
                rows.push_str(" [no cached value]");
            }
        } else {
            push_field(&mut rows, &value);
        }
        if rows.len() >= OUTPUT_LIMIT {
            if skip == 0 {
                break;
            }
            let consumed = rows.chars().take(skip).count();
            let offset = rows.char_indices().nth(consumed).map_or(rows.len(), |(at, _)| at);
            rows.drain(..offset);
            skip -= consumed;
        }
    }
    if skip > 0 {
        let Some((offset, _)) = rows.char_indices().nth(skip) else {
            return Err("DOCUMENT_OFFSET_OUT_OF_RANGE");
        };
        rows.drain(..offset);
    }
    Ok(rows)
}

// Keep row and cell delimiters unambiguous, including in the offset used to
// resume a large sheet. Literal backslashes must be distinguishable too.
fn push_field(rows: &mut String, field: &str) {
    for c in field.chars() {
        match c {
            '\\' => rows.push_str(r"\\"),
            '\r' => rows.push_str(r"\r"),
            '\n' => rows.push_str(r"\n"),
            '\t' => rows.push_str(r"\t"),
            _ => rows.push(c),
        }
    }
}

fn column(mut index: u32) -> String {
    let mut name = String::new();
    loop {
        name.insert(0, (b'A' + (index % 26) as u8) as char);
        if index < 26 {
            return name;
        }
        index = index / 26 - 1;
    }
}
