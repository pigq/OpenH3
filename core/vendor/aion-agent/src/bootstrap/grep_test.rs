use super::*;
use serde_json::json;
use tempfile::tempdir;

fn request(root: &Path, pattern: &str) -> SearchRequest {
    SearchRequest {
        root: root.to_path_buf(),
        pattern: pattern.into(),
        glob: None,
        case_insensitive: false,
    }
}

fn run(request: SearchRequest, limits: SearchLimits) -> ToolResult {
    search(
        request,
        limits,
        Arc::new(AtomicBool::new(false)),
        Instant::now() + Duration::from_secs(5),
    )
}

#[test]
fn invalid_patterns_and_missing_paths_report_errors() {
    let directory = tempdir().unwrap();
    let invalid_regex = run(request(directory.path(), "["), SearchLimits::default());
    assert!(invalid_regex.is_error);
    assert!(invalid_regex.content.contains("Invalid regex"));
    let mut invalid_glob = request(directory.path(), "match");
    invalid_glob.glob = Some("[".into());
    let result = run(invalid_glob, SearchLimits::default());
    assert!(result.is_error);
    assert!(result.content.contains("Invalid glob"));
    assert!(
        run(
            request(&directory.path().join("missing"), "match"),
            SearchLimits::default()
        )
        .is_error
    );
}

#[test]
fn single_file_roots_honor_glob_and_real_no_match_is_success() {
    let directory = tempdir().unwrap();
    let path = directory.path().join("route.json");
    std::fs::write(&path, "bindingIndex\n").unwrap();
    let mut input = request(&path, "bindingIndex");
    input.glob = Some("*.json".into());
    let result = run(input, SearchLimits::default());
    assert!(!result.is_error, "{}", result.content);
    assert!(result.content.contains("route.json:1:bindingIndex"));
    let mut input = request(&path, "bindingIndex");
    input.glob = Some("*.txt".into());
    let result = run(input, SearchLimits::default());
    assert!(!result.is_error);
    assert!(result.content.contains("No matches found"));
    assert!(result.content.contains("read bytes=0"));
}

#[test]
fn line_anchors_do_not_invent_an_empty_line_after_final_newline() {
    let directory = tempdir().unwrap();
    let path = directory.path().join("lines.txt");
    std::fs::write(&path, "first\n").unwrap();
    let result = run(request(&path, "^$"), SearchLimits::default());
    assert!(!result.is_error);
    assert!(result.content.contains("No matches found"), "{}", result.content);
    std::fs::write(&path, "first\r\n\r\nlast\r\n").unwrap();
    let result = run(request(&path, "^$|^last$"), SearchLimits::default());
    assert!(!result.is_error);
    assert!(result.content.contains("lines.txt:2:"));
    assert!(result.content.contains("lines.txt:3:last"));
    assert!(result.content.contains("matched lines=2"));
}

#[test]
fn ignores_binary_hidden_and_ignored_files_without_reading_model_weights() {
    let directory = tempdir().unwrap();
    std::fs::write(directory.path().join("route.json"), "bindingIndex\n").unwrap();
    std::fs::write(directory.path().join(".ignore"), "ignored.json\n").unwrap();
    std::fs::write(directory.path().join("ignored.json"), "bindingIndex IGNORED").unwrap();
    std::fs::write(directory.path().join(".hidden.json"), "bindingIndex HIDDEN").unwrap();
    std::fs::write(directory.path().join("binary.json"), b"\0bindingIndex BINARY").unwrap();
    std::fs::File::create(directory.path().join("weights.safetensors"))
        .unwrap()
        .set_len(20 * 1024 * 1024)
        .unwrap();
    let mut input = request(directory.path(), "bindingIndex");
    input.glob = Some("**/*.json".into());
    let result = run(input, SearchLimits::default());
    assert!(!result.is_error, "{}", result.content);
    assert!(result.content.contains("route.json:1:bindingIndex"));
    for unwanted in ["IGNORED", "HIDDEN", "BINARY", "weights.safetensors"] {
        assert!(!result.content.contains(unwanted), "{}", result.content);
    }
    assert!(result.content.contains("skipped binary=1"));
    assert!(result.content.contains("skipped oversized=0"));
}

#[test]
fn read_entry_and_matching_line_budgets_return_explicit_partial_results() {
    let directory = tempdir().unwrap();
    std::fs::write(directory.path().join("route.json"), "bindingIndex\n".repeat(300)).unwrap();
    let result = run(request(directory.path(), "bindingIndex"), SearchLimits::default());
    assert!(result.is_error);
    assert!(
        result
            .content
            .starts_with("Search incomplete: matching line limit reached")
    );
    assert_eq!(
        result
            .content
            .lines()
            .filter(|line| line.contains("route.json:"))
            .count(),
        250
    );
    let result = run(
        request(directory.path(), "bindingIndex"),
        SearchLimits {
            total_bytes: 20,
            ..SearchLimits::default()
        },
    );
    assert!(result.is_error);
    assert!(result.content.contains("total read limit reached"));
    assert!(result.content.contains("read bytes=20"));
    let result = run(
        request(directory.path(), "bindingIndex"),
        SearchLimits {
            entries: 0,
            ..SearchLimits::default()
        },
    );
    assert!(result.is_error);
    assert!(result.content.contains("entry limit reached"));
}

#[test]
fn long_minified_line_keeps_match_preview_and_incomplete_marker_within_output_budget() {
    let directory = tempdir().unwrap();
    std::fs::write(
        directory.path().join("route.json"),
        format!("{}bindingIndex{}", "a".repeat(30_000), "b".repeat(30_000)),
    )
    .unwrap();
    let result = run(request(directory.path(), "bindingIndex"), SearchLimits::default());
    assert!(result.is_error);
    assert!(result.content.starts_with("Search incomplete"));
    assert!(result.content.contains("bindingIndex"));
    assert!(result.content.contains("[line truncated]"));
    assert!(result.content.len() < 20_000);
    let result = run(
        request(directory.path(), "bindingIndex"),
        SearchLimits {
            output_bytes: 10,
            ..SearchLimits::default()
        },
    );
    assert!(result.is_error);
    assert!(result.content.contains("output limit reached"));
}

#[tokio::test]
async fn expired_deadline_and_caller_drop_cancel_search_without_absence_claims() {
    let directory = tempdir().unwrap();
    let cancelled = Arc::new(AtomicBool::new(false));
    let result = run_search(
        request(directory.path(), "match"),
        SearchLimits {
            duration: Duration::ZERO,
            ..SearchLimits::default()
        },
        cancelled.clone(),
    )
    .await;
    assert!(result.is_error);
    assert!(result.content.contains("time limit reached"));
    assert!(cancelled.load(Ordering::Relaxed));

    let cancelled = Arc::new(AtomicBool::new(false));
    let mut future = Box::pin(run_search(
        request(directory.path(), "match"),
        SearchLimits::default(),
        cancelled.clone(),
    ));
    let _ = futures::poll!(&mut future);
    drop(future);
    assert!(cancelled.load(Ordering::Relaxed));
    let result = search(
        request(directory.path(), "match"),
        SearchLimits::default(),
        cancelled,
        Instant::now() + Duration::from_secs(5),
    );
    assert!(result.is_error);
    assert!(result.content.contains("search cancelled"));
    assert!(!result.content.contains("No matches found"));
}

#[tokio::test]
async fn native_grep_runs_without_search_executables() {
    const FIXTURE: &str = "OPENH3_NATIVE_GREP_TEST_FIXTURE";
    if let Some(root) = std::env::var_os(FIXTURE) {
        let tool = GrepTool::new(PathBuf::from(root));
        let result = tool
            .execute(json!({"pattern":"bindingIndex|ref_images", "glob":"**/*.json"}))
            .await;
        assert!(!result.is_error, "{}", result.content);
        assert!(result.content.contains("bindingIndex"));
        return;
    }
    let directory = tempdir().unwrap();
    std::fs::write(directory.path().join("route.json"), "bindingIndex\n").unwrap();
    let output = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "bootstrap::grep::tests::native_grep_runs_without_search_executables",
            "--nocapture",
        ])
        .env("PATH", "")
        .env(FIXTURE, directory.path())
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
}

#[cfg(unix)]
#[test]
fn symlinks_and_special_roots_are_not_searched() {
    let directory = tempdir().unwrap();
    std::fs::write(directory.path().join("route.json"), "bindingIndex\n").unwrap();
    let link = directory.path().join("link.json");
    std::os::unix::fs::symlink(directory.path().join("route.json"), &link).unwrap();
    let result = run(request(&link, "bindingIndex"), SearchLimits::default());
    assert!(result.is_error);
    assert!(result.content.contains("symlink or special file"));
    let result = run(request(Path::new("/dev/null"), "bindingIndex"), SearchLimits::default());
    assert!(result.is_error);
}
