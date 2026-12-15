use super::*;
use lopdf::{Document, Object, Stream, dictionary};
use std::{
    fs,
    io::{Cursor, Write},
    path::Path,
};
use zip::{ZipWriter, write::SimpleFileOptions};

fn docx(path: &Path, content: &str, images: &[Vec<u8>]) {
    let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
    let opt = SimpleFileOptions::default();
    zip.start_file("word/document.xml", opt).unwrap();
    write!(zip, r#"<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>{content}</w:body></w:document>"#).unwrap();
    zip.start_file("word/vbaProject.bin", opt).unwrap();
    zip.write_all(b"NEVER_RETURN_OR_EXECUTE").unwrap();
    for (i, bytes) in images.iter().enumerate() {
        zip.start_file(format!("word/media/image{}.bmp", i + 1), opt).unwrap();
        zip.write_all(bytes).unwrap();
    }
    fs::write(path, zip.finish().unwrap().into_inner()).unwrap();
}

async fn read(path: &Path, args: Value) -> Value {
    let output = ReadDocument(path.to_owned()).execute_with_follow_up(args).await;
    assert!(output.follow_up_blocks.is_empty());
    assert!(!output.result.is_error, "{}", output.result.content);
    assert!(output.result.content.len() <= 32_768);
    serde_json::from_str(&output.result.content).unwrap()
}

#[tokio::test]
async fn native_document_reader_validates_parameters_types_paths_sizes_and_archives() {
    let root = tempfile::tempdir().unwrap();
    let tool = ReadDocument(root.path().into());
    fs::write(root.path().join("bad.docx"), "NEVER_ECHO").unwrap();
    fs::write(root.path().join("bad.pdf"), "NEVER_ECHO").unwrap();
    fs::File::create(root.path().join("big.docx"))
        .unwrap()
        .set_len(40 * 1024 * 1024)
        .unwrap();
    fs::create_dir(root.path().join("folder.pdf")).unwrap();
    for (args, code) in [
        (json!({}), "DOCUMENT_INVALID_INPUT"),
        (json!({"file_path":" "}), "DOCUMENT_INVALID_INPUT"),
        (json!({"file_path":32}), "DOCUMENT_INVALID_INPUT"),
        (json!({"file_path":"bad.docx","part":0}), "DOCUMENT_INVALID_INPUT"),
        (json!({"file_path":"bad.docx","offset":1}), "DOCUMENT_INVALID_INPUT"),
        (
            json!({"file_path":"bad.docx","ocr":"network"}),
            "DOCUMENT_INVALID_INPUT",
        ),
        (json!({"file_path":"bad.docx","extra":true}), "DOCUMENT_INVALID_INPUT"),
        (
            json!({"file_path":"https://example.invalid/a.docx"}),
            "DOCUMENT_LOCAL_ONLY",
        ),
        (json!({"file_path":r"\\server\share\x.xlsx"}), "DOCUMENT_LOCAL_ONLY"),
        (json!({"file_path":"//server/share/x.xlsx"}), "DOCUMENT_LOCAL_ONLY"),
        (json!({"file_path":r"\\.\pipe\x.pdf"}), "DOCUMENT_LOCAL_ONLY"),
        (json!({"file_path":"folder.pdf"}), "DOCUMENT_NOT_FILE"),
        (json!({"file_path":"big.docx"}), "DOCUMENT_TOO_LARGE"),
        (json!({"file_path":"missing.docx"}), "DOCUMENT_NOT_FOUND"),
        (json!({"file_path":"legacy.xls"}), "DOCUMENT_UNSUPPORTED"),
        (json!({"file_path":"bad.docx"}), "DOCUMENT_INVALID_OFFICE"),
        (json!({"file_path":"bad.pdf"}), "DOCUMENT_INVALID_PDF"),
    ] {
        let output = tool.execute(args.clone()).await;
        assert!(
            output.is_error && output.content.starts_with(code),
            "{args} -> {}",
            output.content
        );
        assert!(!output.content.contains("NEVER_ECHO"));
    }
}

#[tokio::test]
async fn native_document_reader_docx_body_entities_tables_and_skipped_media() {
    let root = tempfile::tempdir().unwrap();
    let file = root.path().join("会议.DOCX");
    docx(
        &file,
        r#"<w:p><w:r><w:t>甲 &amp; </w:t></w:r><w:r><w:t>&#x4E59;</w:t><w:br/><w:t>下一行</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>项目</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>内容</w:t></w:r></w:p></w:tc></w:tr></w:tbl>"#,
        &[vec![1; 10]],
    );
    let result = read(root.path(), json!({"file_path":"会议.DOCX","ocr":"off"})).await;
    assert_eq!(result["images"], 1);
    assert_eq!(result["parts"][0]["source"], "word/document.xml");
    assert_eq!(result["parts"][0]["text"], "甲 & 乙\n下一行\n项目\t内容");
    assert_eq!(result["parts"][1]["status"], "ocr_disabled");
    assert!(!result.to_string().contains("NEVER_RETURN"));
    let result = read(root.path(), json!({"file_path":file})).await;
    let status = result["parts"][1]["status"].as_str().unwrap();
    assert!(
        ["ocr_unavailable", "ocr_failed", "invalid_image"].contains(&status),
        "{result}"
    );
    assert_eq!(result["parts"][0]["status"], "ok");
}

#[tokio::test]
async fn native_document_reader_uses_spare_space_from_short_parts_before_truncating_body() {
    let root = tempfile::tempdir().unwrap();
    let body = "会议纪要".repeat(900);
    docx(
        &root.path().join("body.docx"),
        &format!("<w:p><w:r><w:t>{body}</w:t></w:r></w:p>"),
        &vec![vec![]; 9],
    );
    let report = read(root.path(), json!({"file_path":"body.docx","ocr":"off"})).await;
    assert_eq!(report["truncated"], false);
    assert_eq!(report["parts"][0]["text"], body);
    assert_eq!(report["parts"].as_array().unwrap().len(), 10);
}

#[tokio::test]
async fn native_document_reader_large_sheets_are_resumable_instead_of_dropped() {
    let root = tempfile::tempdir().unwrap();
    let mut book = rust_xlsxwriter::Workbook::new();
    let sheet = book.add_worksheet();
    let long = "x".repeat(20_000);
    for r in 0..900 {
        sheet.write_string(r, 0, &long).unwrap();
    }
    let path = root.path().join("large.xlsx");
    book.save(&path).unwrap();
    let report = read(root.path(), json!({"file_path":path})).await;
    assert_eq!(report["parts"][0]["status"], "truncated");
    assert!(report["parts"][0]["text"].as_str().unwrap().starts_with("A1=xx"));
    let next = read(
        root.path(),
        json!({"file_path":path,"part":1,"offset":report["parts"][0]["next_offset"]}),
    )
    .await;
    assert!(next["parts"][0]["text"].as_str().unwrap().contains("A3=xx"));
}

#[tokio::test]
async fn native_document_reader_bounded_utf8_and_part_continuation() {
    let root = tempfile::tempdir().unwrap();
    let file = root.path().join("long.docx");
    let original = format!("{}尾部", "大\"\\\n".repeat(5_000));
    docx(&file, &format!("<w:p><w:r><w:t>{original}</w:t></w:r></w:p>"), &[]);
    let first = read(root.path(), json!({"file_path":file})).await;
    assert_eq!(first["truncated"], true);
    let prefix = first["parts"][0]["text"].as_str().unwrap();
    let offset = first["parts"][0]["next_offset"].as_u64().unwrap();
    assert_eq!(prefix.chars().count(), offset as usize);
    let next = read(root.path(), json!({"file_path":file,"part":1,"offset":offset})).await;
    assert!(original.starts_with(&format!("{prefix}{}", next["parts"][0]["text"].as_str().unwrap())));
    assert!(!next["parts"][0]["text"].as_str().unwrap().is_empty());
    let invalid = ReadDocument(root.path().into())
        .execute(json!({"file_path":file,"part":2}))
        .await;
    assert!(invalid.is_error && invalid.content.starts_with("DOCUMENT_PART_OUT_OF_RANGE"));
}

fn pdf(path: &Path, scan: Option<(usize, usize, Vec<u8>)>) {
    let mut doc = Document::with_version("1.5");
    let pages = doc.new_object_id();
    let font = doc.add_object(dictionary! {"Type"=>"Font", "Subtype"=>"Type1", "BaseFont"=>"Helvetica"});
    let mut kids = Vec::<Object>::new();
    for n in 1..=2 {
        let mut resources = dictionary! { "Font"=>dictionary!{"F1"=>font} };
        let mut data = format!("BT /F1 30 Tf 50 50 Td (Contract {n}) Tj ET");
        if n == 2
            && let Some((w, h, pixels)) = &scan
        {
            let image = doc.add_object(Stream::new(
                dictionary! {
                    "Type"=>"XObject", "Subtype"=>"Image", "Width"=>*w as i64, "Height"=>*h as i64,
                    "ColorSpace"=>"DeviceGray", "BitsPerComponent"=>8,
                },
                pixels.clone(),
            ));
            resources.set("XObject", dictionary! {"Pic"=>image});
            data = "q 500 0 0 150 0 0 cm /Pic Do Q".into();
        }
        let contents = doc.add_object(Stream::new(dictionary! {}, data.into_bytes()));
        let page = doc.add_object(dictionary! {
            "Type"=>"Page", "Contents"=>contents, "Parent"=>pages, "Resources"=>resources,
            "MediaBox"=>vec![0.into(),0.into(),500.into(),150.into()],
        });
        kids.push(page.into());
    }
    doc.objects
        .insert(pages, dictionary! {"Type"=>"Pages","Kids"=>kids,"Count"=>2}.into());
    let catalog = doc.add_object(dictionary! {"Type"=>"Catalog","Pages"=>pages});
    doc.trailer.set("Root", catalog);
    doc.save(path).unwrap();
}

#[tokio::test]
async fn native_document_reader_rejects_broken_xml_and_unreasonable_workbook_metadata() {
    let root = tempfile::tempdir().unwrap();
    let tool = ReadDocument(root.path().into());
    let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
    zip.start_file("word/document.xml", SimpleFileOptions::default())
        .unwrap();
    zip.write_all(b"<document><body><t>Incomplete").unwrap();
    fs::write(root.path().join("broken.docx"), zip.finish().unwrap().into_inner()).unwrap();
    let broken = tool.execute(json!({"file_path":"broken.docx"})).await;
    assert!(
        broken.is_error && broken.content.starts_with("DOCUMENT_INVALID_OFFICE"),
        "{}",
        broken.content
    );
    let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
    zip.start_file("xl/sharedStrings.xml", SimpleFileOptions::default())
        .unwrap();
    zip.write_all(br#"<sst uniqueCount="1200000"></sst>"#).unwrap();
    fs::write(root.path().join("huge.xlsx"), zip.finish().unwrap().into_inner()).unwrap();
    let huge = tool.execute(json!({"file_path":"huge.xlsx"})).await;
    assert!(
        huge.is_error && huge.content.starts_with("DOCUMENT_OFFICE_LIMIT"),
        "{}",
        huge.content
    );
}

#[tokio::test]
async fn native_document_reader_ignores_non_images_and_reports_more_parts() {
    let root = tempfile::tempdir().unwrap();
    let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
    zip.start_file("word/document.xml", SimpleFileOptions::default())
        .unwrap();
    zip.write_all(b"<document><body><t/>   <t>Only body</t></body><t>Hidden</t></document>")
        .unwrap();
    zip.start_file("word/media/clip.mp4", SimpleFileOptions::default())
        .unwrap();
    zip.write_all(b"video").unwrap();
    for i in 1..=35 {
        zip.start_file(format!("word/media/photo{i}.png"), SimpleFileOptions::default())
            .unwrap();
    }
    fs::write(root.path().join("many.docx"), zip.finish().unwrap().into_inner()).unwrap();
    let result = read(root.path(), json!({"file_path":"many.docx","ocr":"off"})).await;
    assert_eq!(result["images"], 35);
    assert_eq!(result["parts"][0]["text"], "Only body");
    assert_eq!(result["truncated"], true);
    assert_eq!(result["next_part"], 33);
    assert_eq!(result["parts"].as_array().unwrap().len(), 32);
    let selected = read(root.path(), json!({"file_path":"many.docx","ocr":"off","part":36})).await;
    assert_eq!(selected["parts"][0]["source"], "word/media/photo35.png");
    assert_eq!(selected["parts"][0]["status"], "ocr_disabled");
}

#[tokio::test]
async fn native_document_reader_does_not_treat_text_as_an_image() {
    let root = tempfile::tempdir().unwrap();
    fs::write(root.path().join("bad.png"), "file-list.txt\nprivate-path\n").unwrap();
    let result = read(root.path(), json!({"file_path":"bad.png"})).await;
    assert_eq!(result["parts"][0]["status"], "invalid_image");
}

#[tokio::test]
async fn native_document_reader_pdf_preserves_pages_and_selection() {
    let root = tempfile::tempdir().unwrap();
    pdf(&root.path().join("contract.pdf"), None);
    let result = read(root.path(), json!({"file_path":"contract.pdf"})).await;
    assert_eq!(result["pages"], 2);
    assert_eq!(result["parts"][0]["text"], "Contract 1");
    assert_eq!(result["parts"][1]["text"], "Contract 2");
    assert_eq!(result["parts"][1]["source"], "page 2");
    assert_eq!(result["parts"][0]["method"], "text");
    let part = read(root.path(), json!({"file_path":"contract.pdf","part":2})).await;
    assert_eq!(part["pages"], 2);
    assert_eq!(part["parts"].as_array().unwrap().len(), 1);
    assert_eq!(part["parts"][0]["text"], "Contract 2");
    assert_eq!(part["truncated"], false);
}

// Render actual printed numerals. A 5x7 block-font "6" looks like an "E" to
// some installed language packs and isn't representative of an office scan.
#[cfg(windows)]
fn sample(text: &str) -> (usize, usize, Vec<u8>) {
    use windows::{Win32::Graphics::Gdi::*, core::w};
    let (w, h) = (500, 150);
    // SAFETY: all handles are local to this test, selected into one memory DC,
    // restored before deletion. No desktop, screen pixels or external files.
    unsafe {
        let dc = CreateCompatibleDC(HDC::default());
        let bitmap = CreateCompatibleBitmap(dc, w, h);
        let font = CreateFontW(-68, 0, 0, 0, 400, 0, 0, 0, 1, 0, 0, 0, 0, w!("Arial"));
        assert!(!dc.is_invalid() && !bitmap.is_invalid() && !font.is_invalid());
        let old_bitmap = SelectObject(dc, bitmap);
        let old_font = SelectObject(dc, font);
        assert!(PatBlt(dc, 0, 0, w, h, WHITENESS).as_bool());
        assert!(TextOutW(dc, 60, 35, &text.encode_utf16().collect::<Vec<_>>()).as_bool());
        let pixels = (0..h)
            .flat_map(|y| (0..w).map(move |x| GetPixel(dc, x, y).0 as u8))
            .collect();
        SelectObject(dc, old_font);
        SelectObject(dc, old_bitmap);
        let _ = DeleteObject(font);
        let _ = DeleteObject(bitmap);
        let _ = DeleteDC(dc);
        (w as usize, h as usize, pixels)
    }
}

#[cfg(windows)]
fn bitmap((w, h, pixels): (usize, usize, Vec<u8>)) -> Vec<u8> {
    let mut bmp = vec![0; 54];
    bmp[..2].copy_from_slice(b"BM");
    bmp[2..6].copy_from_slice(&((54 + w * h * 3) as u32).to_le_bytes());
    bmp[10] = 54;
    bmp[14] = 40;
    bmp[18..22].copy_from_slice(&(w as u32).to_le_bytes());
    bmp[22..26].copy_from_slice(&(h as u32).to_le_bytes());
    bmp[26] = 1;
    bmp[28] = 24;
    for row in pixels.chunks(w).rev() {
        for v in row {
            bmp.extend_from_slice(&[*v; 3]);
        }
    }
    bmp
}

#[cfg(windows)]
#[tokio::test]
#[ignore = "requires a local Windows OCR language pack"]
async fn native_document_reader_windows_ocr_nine_images_and_mixed_pdf() {
    let root = tempfile::tempdir().unwrap();
    let images: Vec<_> = (1..=9).map(|i| bitmap(sample(&format!("202688{i}")))).collect();
    fs::write(root.path().join("scan.bmp"), bitmap(sample("202688"))).unwrap();
    docx(
        &root.path().join("images.docx"),
        "<w:p><w:r><w:t>Invoice</w:t></w:r></w:p>",
        &images,
    );
    pdf(&root.path().join("mixed.pdf"), Some(sample("202688")));
    let verify = |part: &Value, expected: &str| {
        assert_eq!(part["method"], "ocr");
        assert_eq!(part["status"], "ok", "{part}");
        let digits: String = part["text"]
            .as_str()
            .unwrap()
            .chars()
            .filter(char::is_ascii_digit)
            .collect();
        assert_eq!(digits, expected, "{part}");
    };
    let scan = read(root.path(), json!({"file_path":"scan.bmp"})).await;
    verify(&scan["parts"][0], "202688");
    let word = read(root.path(), json!({"file_path":"images.docx"})).await;
    assert_eq!(word["images"], 9);
    assert_eq!(word["parts"][0]["text"], "Invoice");
    for i in 1..=9 {
        assert_eq!(word["parts"][i]["source"], format!("word/media/image{i}.bmp"));
        verify(&word["parts"][i], &format!("202688{i}"));
    }
    assert_eq!(word["truncated"], false);
    let pdf = read(root.path(), json!({"file_path":"mixed.pdf"})).await;
    assert_eq!(pdf["pages"], 2);
    assert_eq!(pdf["parts"][0]["text"], "Contract 1");
    verify(&pdf["parts"][1], "202688");
}
