use calamine::{Data, Reader, Xlsx};
use quick_xml::{Reader as XmlReader, escape::resolve_predefined_entity, events::Event};
use std::io::{Cursor, Read};
use zip::ZipArchive;

use super::{Extract, MIB, Ocr, Report, report::OUTPUT_LIMIT};

const BAD_OFFICE: &str = "DOCUMENT_INVALID_OFFICE";
const LIMIT: &str = "DOCUMENT_OFFICE_LIMIT";
const MAX_XML: usize = 16 * MIB;
const MAX_IMAGE: usize = 16 * MIB;
type Package<'a> = ZipArchive<Cursor<&'a [u8]>>;

// A small compressed file may contain a disproportionately large XML payload.
fn package(bytes: &[u8]) -> Extract<Package<'_>> {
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

fn entry(zip: &mut Package<'_>, path: &str, limit: usize) -> Extract<Vec<u8>> {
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

pub(super) fn docx(bytes: &[u8], out: &mut Report<'_>) -> Extract<()> {
    let mut zip = package(bytes)?;
    let body = "word/document.xml";
    if zip.index_for_name(body).is_none() {
        return Err(BAD_OFFICE);
    }
    // Only archive members, never relationship targets, local paths, linked URLs or VBA.
    let images: Vec<_> = zip
        .file_names()
        .filter(|path| {
            path.starts_with("word/media/")
                && path.rsplit_once('.').is_some_and(|(_, ext)| {
                    matches!(
                        ext.to_ascii_lowercase().as_str(),
                        "png"
                            | "jpeg"
                            | "jpg"
                            | "bmp"
                            | "tif"
                            | "tiff"
                            | "gif"
                            | "webp"
                            | "emf"
                            | "wmf"
                            | "svg"
                            | "heic"
                    )
                })
        })
        .map(str::to_owned)
        .collect();
    out.data["images"] = images.len().into();
    for part in out.select(1 + images.len())? {
        out.check()?;
        if part == 1 {
            let xml = entry(&mut zip, body, MAX_XML)?;
            out.push(part, body, "text", Ok(word_text(&xml)?))?;
        } else {
            let name = &images[part - 2];
            let text = if out.request.ocr == Ocr::Off {
                Err("ocr_disabled")
            } else {
                entry(&mut zip, name, MAX_IMAGE)
                    .map_err(|code| {
                        if code == LIMIT {
                            "image_too_large"
                        } else {
                            "invalid_image"
                        }
                    })
                    .and_then(|image| out.image(&image))
            };
            out.push(part, name, "ocr", text)?;
        }
    }
    Ok(())
}

fn word_text(xml: &[u8]) -> Extract<String> {
    let mut reader = XmlReader::from_reader(xml);
    reader.config_mut().expand_empty_elements = true;
    let mut text = String::new();
    let mut inside = false;
    let mut body = false;
    let mut closed = false;
    let mut depth = 0usize;
    loop {
        match reader.read_event().map_err(|_| BAD_OFFICE)? {
            Event::Start(e) => {
                depth += 1;
                if depth > 256 {
                    return Err(LIMIT);
                }
                match e.local_name().as_ref() {
                    b"body" if !closed => body = true,
                    b"t" if body => inside = true,
                    b"br" | b"cr" if body => text.push('\n'),
                    b"tab" if body => text.push('\t'),
                    _ => {}
                }
            }
            Event::End(e) => {
                depth = depth.checked_sub(1).ok_or(BAD_OFFICE)?;
                if !body {
                    continue;
                }
                match e.local_name().as_ref() {
                    b"body" => {
                        body = false;
                        inside = false;
                        closed = true;
                    }
                    b"t" => inside = false,
                    b"p" => text.push('\n'),
                    b"tc" => {
                        if text.ends_with('\n') {
                            text.pop();
                        }
                        text.push('\t');
                    }
                    b"tr" => {
                        if text.ends_with('\t') {
                            text.pop();
                        }
                        text.push('\n');
                    }
                    _ => {}
                }
            }
            Event::Text(e) if inside => text.push_str(&e.decode().map_err(|_| BAD_OFFICE)?),
            Event::CData(e) if inside => text.push_str(&e.decode().map_err(|_| BAD_OFFICE)?),
            Event::GeneralRef(e) if inside => {
                if let Some(ch) = e.resolve_char_ref().map_err(|_| BAD_OFFICE)? {
                    text.push(ch);
                } else {
                    let name = e.decode().map_err(|_| BAD_OFFICE)?;
                    text.push_str(resolve_predefined_entity(&name).ok_or(BAD_OFFICE)?);
                }
            }
            Event::DocType(_) => return Err(BAD_OFFICE),
            Event::Eof if !closed || depth != 0 => return Err(BAD_OFFICE),
            Event::Eof => break,
            _ => {}
        }
    }
    Ok(text.trim_end_matches('\n').to_owned())
}

pub(super) fn excel(bytes: &[u8], out: &mut Report<'_>) -> Extract<()> {
    check_workbook(package(bytes)?)?;
    let mut book = Xlsx::new(Cursor::new(bytes)).map_err(|_| BAD_OFFICE)?;
    let names = book.sheet_names();
    out.data["sheets"] = names.len().into();
    for part in out.select(names.len())? {
        out.check()?;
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
    while let Some(cell) = cells.next_cell_with_formula().map_err(|_| "sheet_invalid")? {
        let (r, c) = cell.pos;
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
        rows.push_str(&value);
        if let Some(formula) = cell.formula {
            rows.push_str(" [=");
            rows.push_str(&formula);
            rows.push(']');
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
