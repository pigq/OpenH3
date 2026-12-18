//! Resolve body image placements, without dereferencing links or package paths on disk.
use super::{
    Extract, MIB, Ocr, Report,
    office::{BAD_OFFICE, LIMIT, MAX_XML, entry, package},
};
use quick_xml::{
    NsReader, Reader as XmlReader, XmlVersion,
    escape::resolve_predefined_entity,
    events::{BytesStart, Event},
};
use std::collections::HashMap;

const DOCUMENT: &str = "word/document.xml";
const RELS: &str = "word/_rels/document.xml.rels";
const MAX_IMAGE: usize = 16 * MIB;
const MAX_REFS: usize = 16_384;

pub(super) fn read(bytes: &[u8], out: &mut Report<'_>) -> Extract<()> {
    let mut zip = package(bytes)?;
    let mut refs = Vec::new();
    let mut body = word_text(&entry(&mut zip, DOCUMENT, MAX_XML)?, &mut refs)?;
    let images: Vec<_> = if zip.index_for_name(RELS).is_some() {
        let targets = relationships(&entry(&mut zip, RELS, MAX_XML)?)?;
        out.data["image_order"] = "body".into();
        refs.into_iter().filter_map(|id| targets.get(&id).cloned()).collect()
    } else if out.visuals.is_some() {
        // Unplaced media can include deleted content or other material
        // not visible to the sender. Only use explicit body relationships.
        out.data["image_order"] = "no_body_relationships".into();
        Vec::new()
    } else {
        // Some exporters produce media-only packages. This cannot establish
        // which drawings were visible, their order, or repeated placements.
        out.data["image_order"] = "media_only_unverified".into();
        zip.file_names()
            .filter(|name| name.starts_with("word/media/") && image_name(name))
            .map(std::sync::Arc::<str>::from)
            .collect()
    };
    out.data["images"] = images.len().into();
    let mut cache = HashMap::new();
    for part in out.select(1 + images.len())? {
        out.begin_part(part)?;
        if part == 1 {
            out.push(part, DOCUMENT, "text", Ok(std::mem::take(&mut body)))?;
        } else {
            let name = images[part - 2].as_ref();
            // Repeated placements retain their part numbers but share one
            // image or OCR result in the document preview.
            let method = if out.visuals.is_some() { "image" } else { "ocr" };
            let result = cache.entry(name).or_insert_with(|| {
                if let Some(visuals) = &mut out.visuals {
                    return visuals.picture(part, || entry(&mut zip, name, MAX_IMAGE));
                }
                if out.request.ocr == Ocr::Off {
                    return Err("ocr_disabled");
                }
                entry(&mut zip, name, MAX_IMAGE)
                    .map_err(|code| {
                        if code == LIMIT {
                            "image_too_large"
                        } else {
                            "invalid_image"
                        }
                    })
                    .and_then(|bytes| out.image(&bytes))
            });
            out.push(part, name, method, result.clone())?;
        }
    }
    Ok(())
}

fn image_name(name: &str) -> bool {
    let Some((_, ext)) = name.rsplit_once('.') else {
        return false;
    };
    [
        "png", "jpeg", "jpg", "bmp", "tif", "tiff", "gif", "webp", "emf", "wmf", "svg", "heic",
    ]
    .iter()
    .any(|format| ext.eq_ignore_ascii_case(format))
}

fn attribute(element: &BytesStart<'_>, name: &str) -> Extract<String> {
    let Some(attr) = element.try_get_attribute(name).map_err(|_| BAD_OFFICE)? else {
        return Ok(String::new());
    };
    attr.decoded_and_normalized_value(XmlVersion::Implicit1_0, element.decoder())
        .map(|s| s.into_owned())
        .map_err(|_| BAD_OFFICE)
}

fn relationships(xml: &[u8]) -> Extract<HashMap<String, std::sync::Arc<str>>> {
    let mut reader = XmlReader::from_reader(xml);
    let mut map = HashMap::new();
    loop {
        match reader.read_event().map_err(|_| BAD_OFFICE)? {
            Event::Start(e) | Event::Empty(e) if e.local_name().as_ref() == b"Relationship" => {
                if !matches!(
                    attribute(&e, "Type")?.as_str(),
                    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/image"
                        | "http://purl.oclc.org/ooxml/officeDocument/relationships/image"
                ) || !matches!(attribute(&e, "TargetMode")?.as_str(), "" | "Internal")
                {
                    continue;
                }
                let target = attribute(&e, "Target")?;
                if target.is_empty() || target.contains([':', '\\', '?', '#', '\0']) || target.starts_with("//") {
                    continue;
                }
                let mut parts = if target.starts_with('/') {
                    Vec::new()
                } else {
                    vec!["word"]
                };
                for part in target.trim_start_matches('/').split('/') {
                    match part {
                        "." => {}
                        ".." => {
                            parts.pop().ok_or(BAD_OFFICE)?;
                        }
                        value => parts.push(value),
                    }
                }
                let target = parts.join("/");
                let id = attribute(&e, "Id")?;
                // The relationship supplies the media type even for extensionless
                // parts. The decoder validates raster bytes before starting OCR.
                if !id.is_empty() && !target.is_empty() {
                    if map.len() >= MAX_REFS {
                        return Err(LIMIT);
                    }
                    if map.insert(id, target.into()).is_some() {
                        return Err(BAD_OFFICE);
                    }
                }
            }
            Event::DocType(_) => return Err(BAD_OFFICE),
            Event::Eof => break,
            _ => {}
        }
    }
    Ok(map)
}

fn image_id(e: &BytesStart<'_>, reader: &NsReader<&[u8]>, key: &[u8]) -> Extract<Option<String>> {
    use quick_xml::name::ResolveResult;
    for attribute in e.attributes() {
        let attribute = attribute.map_err(|_| BAD_OFFICE)?;
        let (ns, name) = reader.resolver().resolve_attribute(attribute.key);
        if name.as_ref() != key {
            continue;
        }
        let ResolveResult::Bound(ns) = ns else {
            continue;
        };
        if !matches!(
            ns.as_ref(),
            b"http://schemas.openxmlformats.org/officeDocument/2006/relationships"
                | b"http://purl.oclc.org/ooxml/officeDocument/relationships"
        ) {
            continue;
        }
        return attribute
            .decoded_and_normalized_value(XmlVersion::Implicit1_0, e.decoder())
            .map(|s| Some(s.into_owned()))
            .map_err(|_| BAD_OFFICE);
    }
    Ok(None)
}

fn word_text(xml: &[u8], refs: &mut Vec<String>) -> Extract<String> {
    let mut reader = NsReader::from_reader(xml);
    let mut alternatives = Vec::new();
    reader.config_mut().expand_empty_elements = true;
    let mut text = String::new();
    let mut inside = false;
    let mut body = false;
    let mut closed = false;
    let mut depth = 0usize;
    loop {
        match reader.read_event().map_err(|_| BAD_OFFICE)? {
            Event::Start(e) => {
                // A compatibility block represents a single placement. Prefer
                // its first choice, never OCR the corresponding preview as well.
                match e.local_name().as_ref() {
                    b"AlternateContent" => alternatives.push(false),
                    b"Choice" | b"Fallback" if !alternatives.is_empty() => {
                        let used = alternatives.last_mut().unwrap();
                        if *used {
                            reader.read_to_end(e.name()).map_err(|_| BAD_OFFICE)?;
                            continue;
                        }
                        *used = true;
                    }
                    b"blip" | b"imagedata" if body => {
                        let key: &[u8] = if e.local_name().as_ref() == b"blip" {
                            b"embed"
                        } else {
                            b"id"
                        };
                        if let Some(id) = image_id(&e, &reader, key)? {
                            if refs.len() >= MAX_REFS {
                                return Err(LIMIT);
                            }
                            refs.push(id);
                        }
                    }
                    _ => {}
                }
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
                if e.local_name().as_ref() == b"AlternateContent" {
                    alternatives.pop();
                }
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
