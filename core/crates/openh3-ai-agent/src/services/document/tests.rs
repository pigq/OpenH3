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
    write!(zip, r#"<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body>{content}"#).unwrap();
    for n in 1..=images.len() {
        write!(zip,r#"<w:p><w:r><w:drawing><a:graphic><a:graphicData><a:blip r:embed="img{n}"/></a:graphicData></a:graphic></w:drawing></w:r></w:p>"#).unwrap();
    }
    zip.write_all(b"</w:body></w:document>").unwrap();
    zip.start_file("word/_rels/document.xml.rels", opt).unwrap();
    zip.write_all(br#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">"#)
        .unwrap();
    for n in 1..=images.len() {
        write!(zip,r#"<Relationship Id="img{n}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image{n}.bmp"/>"#).unwrap();
    }
    zip.write_all(b"</Relationships>").unwrap();
    zip.start_file("word/vbaProject.bin", opt).unwrap();
    zip.write_all(b"NEVER_RETURN_OR_EXECUTE").unwrap();
    for (i, bytes) in images.iter().enumerate().rev() {
        zip.start_file(format!("word/media/image{}.bmp", i + 1), opt).unwrap();
        zip.write_all(bytes).unwrap();
    }
    fs::write(path, zip.finish().unwrap().into_inner()).unwrap();
}

#[tokio::test]
async fn native_visual_preview_uses_placed_word_images_without_ocr() {
    use base64::{Engine, engine::general_purpose::STANDARD};
    let png = STANDARD
        .decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+yhzsAAAAASUVORK5CYII=")
        .unwrap();
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("report.docx");
    docx(
        &file,
        r#"<w:p><w:r><w:t>Meeting</w:t><w:drawing><a:blip r:embed="img1"/></w:drawing></w:r></w:p>"#,
        &[png.clone(), png.clone()],
    );
    let (data, pictures) = ReadDocument::preview(&file, 1, 2048).await.unwrap();
    assert_eq!(pictures.len(), 1);
    assert_eq!(pictures[0].bytes, png);
    assert_eq!(pictures[0].part, 2);
    assert_eq!(pictures[0].mime, "image/png");
    assert_eq!(data["parts"][1]["method"], "image");
    assert_eq!(data["parts"][1]["text"], "image 1");
    assert_eq!(data["parts"][2]["text"], "image 1");
    assert_eq!(data["parts"][3]["status"], "image_limit_reached");
    assert!(!data.to_string().contains("ocr"));
    assert!(data.to_string().contains("Meeting"));
    let (text_only, pictures) = ReadDocument::preview(&file, 0, 2048).await.unwrap();
    assert!(pictures.is_empty());
    assert_eq!(text_only["parts"][1]["status"], "image_input_unavailable");
    let (limited, pictures) = ReadDocument::preview(&file, 2, 16).await.unwrap();
    assert!(pictures.is_empty());
    assert_eq!(limited["parts"][1]["status"], "image_limit_reached");
}

#[tokio::test]
async fn native_document_reader_resolves_only_current_attachment_numbers() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("report.docx");
    docx(&file, "<w:p><w:r><w:t>Meeting</w:t></w:r></w:p>", &[]);
    let refs = Arc::new(RwLock::new(vec![file, "report.docx".into()]));
    let reader = ReadDocument::new(dir.path().to_owned(), refs.clone());
    for name in ["attachment:1", "attachment:2"] {
        let result = reader.execute_with_follow_up(json!({"file_path":name})).await;
        assert!(!result.result.is_error, "{}", result.result.content);
        assert!(result.follow_up_blocks.is_empty());
        let data: Value = serde_json::from_str(&result.result.content).unwrap();
        assert_eq!(data["file"], name);
        assert_eq!(data["parts"][0]["text"], "Meeting");
    }
    refs.write().unwrap().clear();
    let stale = reader.execute_with_follow_up(json!({"file_path":"attachment:1"})).await;
    assert!(stale.result.is_error && stale.result.content.starts_with("ATTACHMENT_NOT_FOUND"));
    for name in [
        "attachment:0",
        "attachment:",
        "attachment:-2",
        "attachment:1/report.docx",
    ] {
        let invalid = reader.execute(json!({"file_path":name})).await;
        assert!(invalid.is_error && invalid.content == BAD_INPUT);
    }
}

#[tokio::test]
async fn native_visual_preview_marks_missing_pdf_images_without_losing_text() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("scan.pdf");
    pdf_with_form(&path, Some((2, 2, vec![0, 255, 255, 0])), true, true);
    let (data, pictures) = ReadDocument::preview(&path, 0, 2048).await.unwrap();
    assert!(pictures.is_empty());
    assert_eq!(data["parts"][0]["status"], "ok");
    assert_eq!(data["parts"][1]["text"], "Page 2");
    assert_eq!(data["parts"][1]["status"], "partial");
    assert_eq!(data["parts"][1]["page_image_status"], "image_input_unavailable");
    assert!(!data.to_string().contains("ocr"));
}

#[cfg(windows)]
#[tokio::test]
async fn native_visual_preview_converts_embedded_bitmaps_without_ocr() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pictures.docx");
    docx(&path, "", &[bitmap((4, 1, vec![0, 255, 255, 0]))]);
    let (data, pictures) = ReadDocument::preview(&path, 1, 64 * 1024).await.unwrap();
    assert_eq!(pictures.len(), 1, "{data}");
    assert_eq!(pictures[0].mime, "image/png");
    assert!(pictures[0].bytes.starts_with(b"\x89PNG\r\n\x1a\n"));
    assert!(!data.to_string().contains("ocr"));
}

#[cfg(windows)]
#[tokio::test]
async fn native_visual_preview_preserves_pdf_text_and_scan_without_ocr() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("scan.pdf");
    pdf_with_form(&path, Some((2, 2, vec![0, 255, 255, 0])), true, true);
    let (data, pictures) = ReadDocument::preview(&path, 3, 2 * 1024 * 1024).await.unwrap();
    assert_eq!(pictures.len(), 1, "{data}");
    assert_eq!(pictures[0].part, 2);
    assert!(pictures[0].bytes.starts_with(b"\x89PNG\r\n\x1a\n"));
    assert!(data["parts"][0]["text"].as_str().unwrap().contains("Contract 1"));
    assert!(data["parts"][1]["text"].as_str().unwrap().contains("Page 2"));
    assert!(!data.to_string().contains("ocr"));
}

async fn read(path: &Path, args: Value) -> Value {
    let output = ReadDocument::new(path.to_owned(), Default::default())
        .execute_with_follow_up(args)
        .await;
    assert!(output.follow_up_blocks.is_empty());
    assert!(!output.result.is_error, "{}", output.result.content);
    assert!(output.result.content.len() <= 32_768);
    serde_json::from_str(&output.result.content).unwrap()
}

#[tokio::test]
async fn native_document_reader_validates_parameters_types_paths_sizes_and_archives() {
    let root = tempfile::tempdir().unwrap();
    let tool = ReadDocument::new(root.path().into(), Default::default());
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
#[cfg(windows)]
async fn native_document_reader_accepts_canonical_local_attachments_and_rejects_devices() {
    let root = tempfile::tempdir().unwrap();
    let file = root.path().join("attachments.docx");
    docx(&file, "<w:p><w:r><w:t>Contract</w:t></w:r></w:p>", &[]);
    let canonical = fs::canonicalize(file).unwrap();
    let report = read(root.path(), json!({"file_path":canonical})).await;
    assert_eq!(report["parts"][0]["text"], "Contract");
    let tool = ReadDocument::new(root.path().to_owned(), Default::default());
    for bad in [
        r"\\?\UNC\server\share\contract.pdf",
        r"\\?\GLOBALROOT\Device\HarddiskVolume1\x.pdf",
        r"\\?\C:\NUL.pdf",
        r"\\?\C:\local.docx:stream.pdf",
        r"\\.\C:\file.docx",
    ] {
        let result = tool.execute(json!({"file_path":bad})).await;
        assert!(
            result.is_error && result.content.starts_with("DOCUMENT_LOCAL_ONLY"),
            "{bad}: {}",
            result.content
        );
    }
}

#[tokio::test]
#[cfg(windows)]
async fn native_document_reader_survives_brief_windows_sharing_violation() {
    use std::os::windows::fs::OpenOptionsExt;
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("locked.docx");
    docx(&path, "<w:p><w:r><w:t>Saved</w:t></w:r></w:p>", &[]);
    let lock = fs::OpenOptions::new().read(true).share_mode(0).open(&path).unwrap();
    assert_eq!(fs::File::open(&path).unwrap_err().raw_os_error(), Some(32));
    let (report, ()) = tokio::join!(read(root.path(), json!({"file_path":path})), async move {
        tokio::time::sleep(Duration::from_millis(25)).await;
        drop(lock);
    });
    assert_eq!(report["parts"][0]["text"], "Saved");
    let _lock = fs::OpenOptions::new().read(true).share_mode(0).open(&path).unwrap();
    let failed = ReadDocument::new(root.path().into(), Default::default())
        .execute(json!({"file_path":path}))
        .await;
    assert!(failed.is_error && failed.content == "DOCUMENT_LOCKED");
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
async fn native_document_reader_docx_resolves_only_body_placements_in_reading_order() {
    let root = tempfile::tempdir().unwrap();
    let file = root.path().join("report.docx");
    let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
    let opt = SimpleFileOptions::default();
    zip.start_file("word/document.xml", opt).unwrap();
    zip.write_all(br#"<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
        xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
        xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"
        xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"
        xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"
        xmlns:v="urn:schemas-microsoft-com:vml"
        xmlns:rel="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
        <w:body><w:p><w:r><w:t>Invoice</w:t></w:r></w:p>
        <w:p><w:r><mc:AlternateContent>
          <mc:Choice Requires="wp"><w:drawing><wp:inline><a:graphic><a:graphicData>
          <pic:pic><pic:blipFill><a:blip rel:embed="B"/></pic:blipFill></pic:pic>
          </a:graphicData></a:graphic></wp:inline></w:drawing></mc:Choice>
          <mc:Fallback><w:pict><v:shape><v:imagedata rel:id="Preview"/></v:shape></w:pict></mc:Fallback>
        </mc:AlternateContent></w:r></w:p>
        <w:p><w:r><w:pict><v:shape><v:imagedata rel:id="A"/></v:shape></w:pict></w:r></w:p>
        <w:p><w:r><w:drawing><a:blip rel:embed="B"/><a:blip rel:link="Outside"/>
        <a:blip rel:embed="Outside"/><a:blip rel:embed="External"/><a:blip rel:embed="NotImage"/></w:drawing></w:r></w:p>
        <w:sectPr><w:headerReference rel:id="Header"/></w:sectPr></w:body></w:document>"#).unwrap();
    zip.start_file("word/_rels/document.xml.rels", opt).unwrap();
    zip.write_all(br#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
        <Relationship Id="A" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="/word/media/one.bmp"/>
        <Relationship Id="B" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="./media/two.bmp"/>
        <Relationship Id="Preview" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/preview.bmp"/>
        <Relationship Id="Outside" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="https://example.invalid/private.png" TargetMode="External"/>
        <Relationship Id="External" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/orphan.bmp" TargetMode="External"/>
        <Relationship Id="NotImage" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="media/orphan.bmp"/>
        <Relationship Id="Header" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header1.xml"/>
        </Relationships>"#).unwrap();
    zip.start_file("word/_rels/header1.xml.rels", opt).unwrap();
    zip.write_all(br#"<Relationships><Relationship Id="A" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/logo.bmp"/></Relationships>"#).unwrap();
    for name in ["logo", "orphan", "preview", "one", "two"] {
        zip.start_file(format!("word/media/{name}.bmp"), opt).unwrap();
        zip.write_all(b"not-an-image").unwrap();
    }
    fs::write(&file, zip.finish().unwrap().into_inner()).unwrap();
    let result = read(root.path(), json!({"file_path":file,"ocr":"off"})).await;
    assert_eq!(result["images"], 3, "{result}");
    assert_eq!(result["image_order"], "body");
    assert_eq!(result["parts"][0]["text"], "Invoice");
    for (i, name) in ["two", "one", "two"].iter().enumerate() {
        assert_eq!(result["parts"][i + 1]["source"], format!("word/media/{name}.bmp"));
    }
    assert!(!result.to_string().contains("private.png"));
    let selected = read(root.path(), json!({"file_path":file,"part":4,"ocr":"off"})).await;
    assert_eq!(selected["parts"][0]["source"], "word/media/two.bmp");
}

#[tokio::test]
async fn native_document_reader_preserves_explicit_images_without_known_extensions() {
    let root = tempfile::tempdir().unwrap();
    let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
    let opt = SimpleFileOptions::default();
    zip.start_file("word/document.xml", opt).unwrap();
    zip.write_all(br#"<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
      xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
      <w:body><w:drawing><a:blip r:embed="A"/><a:blip r:embed="B"/></w:drawing></w:body></w:document>"#).unwrap();
    zip.start_file("word/_rels/document.xml.rels", opt).unwrap();
    zip.write_all(br#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
     <Relationship Id="A" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/photo.jfif"/>
     <Relationship Id="B" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/unnamed"/>
    </Relationships>"#).unwrap();
    for file in ["photo.jfif", "unnamed"] {
        zip.start_file(format!("word/media/{file}"), opt).unwrap();
        zip.write_all(b"not image bytes").unwrap();
    }
    fs::write(root.path().join("pictures.docx"), zip.finish().unwrap().into_inner()).unwrap();
    let result = read(root.path(), json!({"file_path":"pictures.docx"})).await;
    assert_eq!(result["images"], 2);
    assert_eq!(result["parts"][1]["source"], "word/media/photo.jfif");
    assert_eq!(result["parts"][2]["source"], "word/media/unnamed");
    assert_eq!(result["parts"][1]["status"], "invalid_image");
    assert_eq!(result["parts"][2]["status"], "invalid_image");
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
async fn native_document_reader_xlsm_cached_and_shared_formula_metadata() {
    let root = tempfile::tempdir().unwrap();
    let mut book = rust_xlsxwriter::Workbook::new();
    book.add_worksheet().write_formula(0, 0, "=2*3").unwrap();
    let mut source = zip::ZipArchive::new(Cursor::new(book.save_to_buffer().unwrap())).unwrap();
    let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
    for i in 0..source.len() {
        let entry = source.by_index(i).unwrap();
        if entry.name() == "xl/worksheets/sheet1.xml" {
            zip.start_file(entry.name(), SimpleFileOptions::default()).unwrap();
            zip.write_all(
                br#"<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
              <row r="1"><c r="A1"><f t="shared" si="913" ref="A1:A2">B1*2</f><v>6</v></c><c r="B1"><v>3</v></c></row>
              <row r="2"><c r="A2"><f t="shared" si="913"/><v>10</v></c><c r="B2"><v>5</v></c></row>
              <row r="3"><c r="A3"><f>B2+1</f></c></row>
              <row r="4"><c r="A4" t="str"><v>Quote&#10;A5=100&#9;B1=9&#13;C:\draft</v></c>
                <c r="B4" t="str"><f>"line&#10;a&#9;b\c"</f><v>answer&#10;B5=6&#9;x&#13;end\here</v></c></row>
            </sheetData></worksheet>"#,
            )
            .unwrap();
        } else {
            zip.raw_copy_file(entry).unwrap();
        }
    }
    zip.start_file("xl/vbaProject.bin", SimpleFileOptions::default())
        .unwrap();
    zip.write_all(b"INERT_MACRO").unwrap();
    fs::write(root.path().join("formulas.xlsm"), zip.finish().unwrap().into_inner()).unwrap();
    let report = read(root.path(), json!({"file_path":"formulas.xlsm"})).await;
    let text = report["parts"][0]["text"].as_str().unwrap();
    for expected in [
        "A1=B1*2 [shared=913] [cached=6]",
        "A2=[shared=913] [cached=10]",
        "B1=3",
        "A3=B2+1 [no cached value]",
        r"A4=Quote\nA5=100\tB1=9\rC:\\draft",
        r#"B4="line\na\tb\\c" [cached=answer\nB5=6\tx\rend\\here]"#,
    ] {
        assert!(text.contains(expected), "{text}");
    }
    assert!(!report.to_string().contains("INERT_MACRO"));
    assert_eq!(text.lines().count(), 4);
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
    let invalid = ReadDocument::new(root.path().into(), Default::default())
        .execute(json!({"file_path":file,"part":2}))
        .await;
    assert!(invalid.is_error && invalid.content.starts_with("DOCUMENT_PART_OUT_OF_RANGE"));
}

fn pdf(path: &Path, scan: Option<(usize, usize, Vec<u8>)>) {
    pdf_with_footer(path, scan, false)
}
pub(super) fn pdf_with_footer(path: &Path, scan: Option<(usize, usize, Vec<u8>)>, footer: bool) {
    pdf_with_form(path, scan, footer, false);
}
pub(super) fn pdf_with_form(path: &Path, scan: Option<(usize, usize, Vec<u8>)>, footer: bool, nested: bool) {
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
            if nested {
                let mut drawing = image;
                for _ in 0..2 {
                    let objects = doc.add_object(dictionary! {"Pic"=>drawing});
                    let inner = doc.add_object(dictionary! {"XObject"=>objects});
                    drawing = doc.add_object(Stream::new(
                        dictionary! {
                            "Type"=>"XObject","Subtype"=>"Form","Resources"=>inner,
                            "BBox"=>vec![0.into(),0.into(),500.into(),150.into()],
                        },
                        data.into_bytes(),
                    ));
                    data = "/Pic Do".into();
                }
                resources.set("XObject", dictionary! {"Pic"=>drawing});
            }
            if footer {
                data.push_str(" BT /F1 8 Tf 10 8 Td (Page 2) Tj ET");
            }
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
    let tool = ReadDocument::new(root.path().into(), Default::default());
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
    assert_eq!(result["image_order"], "media_only_unverified");
    assert_eq!(result["parts"][0]["text"], "Only body");
    assert_eq!(result["truncated"], true);
    assert_eq!(result["next_part"], 33);
    assert_eq!(result["parts"].as_array().unwrap().len(), 32);
    let selected = read(root.path(), json!({"file_path":"many.docx","ocr":"off","part":36})).await;
    assert_eq!(selected["parts"][0]["source"], "word/media/photo35.png");
    assert_eq!(selected["parts"][0]["status"], "ocr_disabled");
    let (preview, pictures) = ReadDocument::preview(&root.path().join("many.docx"), 3, 2048)
        .await
        .unwrap();
    assert!(pictures.is_empty());
    assert_eq!(preview["image_order"], "no_body_relationships");
    assert_eq!(preview["images"], 0);
    assert_eq!(preview["parts"][0]["text"], "Only body");
}

#[tokio::test]
async fn native_document_reader_does_not_treat_text_as_an_image() {
    let root = tempfile::tempdir().unwrap();
    fs::write(root.path().join("bad.png"), "file-list.txt\nprivate-path\n").unwrap();
    let result = read(root.path(), json!({"file_path":"bad.png"})).await;
    assert_eq!(result["parts"][0]["status"], "invalid_image");
}

#[tokio::test]
async fn native_document_reader_sparse_pdf_retains_text_when_ocr_is_off() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("scan.pdf");
    pdf_with_footer(&path, Some((500, 150, vec![255; 500 * 150])), true);
    let report = read(root.path(), json!({"file_path":path,"ocr":"off"})).await;
    assert_eq!(report["parts"][0]["status"], "ok");
    assert_eq!(report["parts"][1]["text"], "Page 2");
    assert_eq!(report["parts"][1]["status"], "partial");
    assert_eq!(report["parts"][1]["ocr_status"], "ocr_disabled");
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
    pdf_with_footer(&root.path().join("footer.pdf"), Some(sample("202688")), true);
    let footer = read(root.path(), json!({"file_path":"footer.pdf"})).await;
    let page = &footer["parts"][1];
    assert_eq!(page["method"], "text+ocr");
    assert!(page["text"].as_str().unwrap().contains("Page 2"), "{page}");
    assert!(page["text"].as_str().unwrap().contains("202688"), "{page}");
    pdf_with_form(&root.path().join("nested.pdf"), Some(sample("202688")), true, true);
    let nested = read(root.path(), json!({"file_path":"nested.pdf"})).await;
    let page = &nested["parts"][1];
    assert_eq!(page["method"], "text+ocr");
    assert!(page["text"].as_str().unwrap().contains("Page 2"), "{page}");
    assert!(page["text"].as_str().unwrap().contains("202688"), "{page}");
}
