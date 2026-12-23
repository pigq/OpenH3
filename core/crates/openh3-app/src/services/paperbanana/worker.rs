use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use openh3_api_types::{CloudMediaImageRequestV2, CloudMediaReferenceRole, CloudMediaReferenceV2};
use std::process::Stdio;
use tokio::{
    fs,
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdin},
};

const FILE: &str = "PAPERBANANA_WORKSPACE_INPUT_REQUIRED";
const OUTPUT: &str = "PAPERBANANA_OUTPUT_INVALID";
const PROCESS: &str = "PAPERBANANA_ENGINE_OR_DATA_FAILED";
const LIMIT: &str = "PAPERBANANA_REQUEST_LIMIT";
const FRAME_LIMIT: u64 = 24 * 1024 * 1024;

pub(super) async fn read_input(workspace: &Path, name: &str, limit: u64) -> Result<String> {
    let root = dunce::canonicalize(workspace).map_err(|_| FILE)?;
    let path = dunce::canonicalize(root.join(name)).map_err(|_| FILE)?;
    if !path.starts_with(&root) || !path.is_file() {
        return Err(FILE);
    }
    let mut data = String::new();
    fs::File::open(path)
        .await
        .map_err(|_| FILE)?
        .take(limit + 1)
        .read_to_string(&mut data)
        .await
        .map_err(|_| FILE)?;
    let text = data.trim_start_matches('\u{feff}').trim();
    if data.len() as u64 > limit || text.is_empty() {
        return Err(FILE);
    }
    Ok(text.into())
}

pub(super) async fn new_output(workspace: &Path) -> Result<PathBuf> {
    let mut path = dunce::canonicalize(workspace).map_err(|_| OUTPUT)?;
    for part in ["output", "paper-figures"] {
        path.push(part);
        match fs::create_dir(&path).await {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                if dunce::canonicalize(&path).map_err(|_| OUTPUT)? != path {
                    return Err(OUTPUT);
                }
            }
            Err(_) => return Err(OUTPUT),
        }
    }
    path.push(Uuid::now_v7().to_string());
    fs::create_dir(&path).await.map_err(|_| OUTPUT)?;
    Ok(path)
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub(super) enum Frame {
    Text { system: String, prompt: String },
    Image { prompt: String, references: Vec<String> },
    Done { saved: Vec<usize> },
}

async fn send(input: &mut ChildStdin, value: Value) -> Result<()> {
    let mut line = serde_json::to_vec(&value).map_err(|_| PROCESS)?;
    line.push(b'\n');
    input.write_all(&line).await.map_err(|_| PROCESS)
}

// Dropping a tool future on Stop must also terminate matplotlib descendants.
struct Running(Option<Child>);
impl Drop for Running {
    fn drop(&mut self) {
        if let Some(mut child) = self.0.take()
            && child.id().is_some()
            && let Ok(handle) = tokio::runtime::Handle::try_current()
        {
            handle.spawn(async move {
                let _ = openh3_runtime::kill_process_tree(&mut child).await;
            });
        }
    }
}

impl Session {
    pub(super) async fn run(&self, quote: Quote, content: String, caption: String) -> Result<Value> {
        let root = &self.desktop.root;
        let python = root.join(if cfg!(windows) {
            "venv/Scripts/python.exe"
        } else {
            "venv/bin/python"
        });
        let entry = root.join("engine/skill/run.py");
        if !python.is_file() || !entry.is_file() || !root.join("engine/skill/cloud.py").is_file() {
            return Err("PAPERBANANA_SETUP_REQUIRED");
        }
        let output = new_output(&self.workspace).await?;
        let mut command = openh3_runtime::Builder::new(python);
        command.env_clear();
        for key in [
            "PATH",
            "PATHEXT",
            "SYSTEMROOT",
            "WINDIR",
            "COMSPEC",
            "SYSTEMDRIVE",
            "USERPROFILE",
            "HOMEDRIVE",
            "HOMEPATH",
            "HOME",
            "APPDATA",
            "LOCALAPPDATA",
            "TEMP",
            "TMP",
            "TMPDIR",
            "LANG",
            "LC_ALL",
            "LC_CTYPE",
            "SSL_CERT_FILE",
            "SSL_CERT_DIR",
            "REQUESTS_CA_BUNDLE",
            "HF_HUB_OFFLINE",
            "XDG_CACHE_HOME",
        ] {
            if let Some(value) = std::env::var_os(key) {
                command.env(key, value);
            }
        }
        command
            .args(["-I", "-B", "-X", "utf8"])
            .arg(entry)
            .arg("--cloud-pipe")
            .arg("--output")
            .arg(output.join("figure.png"))
            .arg("--num-candidates")
            .arg(quote.job.candidates.to_string())
            .arg("--max-critic-rounds")
            .arg(quote.job.rounds.to_string())
            .current_dir(&output)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        if quote.job.task == Task::Plot {
            command.args(["--task", "plot", "--allow-plot-code"]);
        }
        if !quote.job.retrieve {
            command.args(["--retrieval-setting", "none"]);
        }
        let mut worker = Running(Some(command.spawn().map_err(|_| "PAPERBANANA_SETUP_REQUIRED")?));
        let child = worker.0.as_mut().ok_or(PROCESS)?;
        let mut input = child.stdin.take().ok_or(PROCESS)?;
        let mut reader = BufReader::new(child.stdout.take().ok_or(PROCESS)?);
        let mut remaining = quote.job.budget();
        let work = async {
            send(
                &mut input,
                json!({"content":content,"caption":caption,"max_refs":quote.max_refs(),
                "context":paper_context(&quote.text),"max_output":CloudAccountService::paper_output_limit(&quote.text)}),
            )
            .await?;
            loop {
                let mut bytes = Vec::new();
                (&mut reader)
                    .take(FRAME_LIMIT + 1)
                    .read_until(b'\n', &mut bytes)
                    .await
                    .map_err(|_| PROCESS)?;
                if bytes.len() as u64 > FRAME_LIMIT || bytes.last() != Some(&b'\n') {
                    return Err(PROCESS);
                }
                let request: Frame = serde_json::from_slice(&bytes).map_err(|_| PROCESS)?;
                if let Frame::Done { saved } = request {
                    if saved.is_empty()
                        || saved.len() > quote.job.candidates
                        || saved.windows(2).any(|pair| pair[0] >= pair[1])
                        || !child.wait().await.map_err(|_| PROCESS)?.success()
                    {
                        return Err(OUTPUT);
                    }
                    let mut paths = Vec::new();
                    for index in saved {
                        if index >= quote.job.candidates {
                            return Err(OUTPUT);
                        }
                        let path = output.join(if quote.job.candidates == 1 {
                            "figure.png".to_owned()
                        } else {
                            format!("figure_{index}.png")
                        });
                        if !valid_png(&path).await {
                            return Err(OUTPUT);
                        }
                        paths.push(path);
                    }
                    let budget = quote.job.budget();
                    return Ok(json!({"paths": paths,"requested": quote.job.candidates,
                        "text_calls":budget.0-remaining.0,"image_calls":budget.1-remaining.1}));
                }
                if !self.desktop.permits(&self.conversation).await {
                    return Err(SCOPE);
                }
                let reply = self.dispatch(&quote, request, &mut remaining).await?;
                send(&mut input, json!({"value":reply})).await?;
            }
        };
        let result = tokio::time::timeout(Duration::from_secs(3 * 3600), work)
            .await
            .unwrap_or(Err("PAPERBANANA_TIMEOUT"));
        match result {
            Ok(done) => Ok(done),
            Err(code) => recover_drafts(&output, quote.job.candidates, code).await,
        }
    }

    async fn dispatch(&self, quote: &Quote, frame: Frame, remaining: &mut (usize, usize)) -> Result<String> {
        let account = &self.desktop.account;
        match frame {
            Frame::Text { system, prompt } => {
                remaining.0 = remaining.0.checked_sub(1).ok_or(LIMIT)?;
                account
                    .paper_text(OWNER, &quote.binding, &quote.text, &system, &prompt)
                    .await
                    .map_err(failure)
            }
            Frame::Image { prompt, references } => {
                remaining.1 = remaining.1.checked_sub(1).ok_or(LIMIT)?;
                let image = quote.image.as_ref().ok_or(LIMIT)?;
                if references.len() > quote.max_refs() as usize {
                    return Err(LIMIT);
                }
                self.desktop
                    .limiter
                    .check_and_increment(OWNER)
                    .map_err(|_| "CLOUD_RATE_LIMITED")?;
                let input = CloudMediaImageRequestV2 {
                    binding: quote.binding.clone(),
                    model: image.model_id.clone(),
                    prompt,
                    mode: if references.is_empty() {
                        CloudMediaMode::TextToImage
                    } else {
                        CloudMediaMode::ImageEdit
                    },
                    size: image.sizes.iter().find(|s| *s == "1024x1024").cloned(),
                    ratio: image.ratios.iter().find(|s| *s == "21:9").cloned(),
                    references: references
                        .into_iter()
                        .map(|data| CloudMediaReferenceV2 {
                            mime_type: "image/jpeg".into(),
                            role: CloudMediaReferenceRole::Reference,
                            data,
                        })
                        .collect(),
                    options: None,
                };
                let (_, bytes) = account.generate_image_v2(OWNER, input).await.map_err(failure)?;
                Ok(STANDARD.encode(bytes))
            }
            Frame::Done { .. } => Err(PROCESS),
        }
    }
}

async fn valid_png(path: &Path) -> bool {
    if !path.is_file() || dunce::canonicalize(path).ok().as_deref() != Some(path) {
        return false;
    }
    let Ok(mut file) = fs::File::open(path).await else {
        return false;
    };
    let mut signature = [0; 8];
    file.read_exact(&mut signature).await.is_ok() && &signature == b"\x89PNG\r\n\x1a\n"
}

async fn recover_drafts(output: &Path, candidates: usize, code: &'static str) -> Result<Value> {
    let mut paths = Vec::new();
    for index in 0..candidates {
        let path = output.join(format!("draft_{index}.png"));
        if valid_png(&path).await {
            paths.push(path);
        }
    }
    if paths.is_empty() {
        Err(code)
    } else {
        Ok(json!({"paths":paths,"requested":candidates,"partial":true,"error":code,"retry":false}))
    }
}

#[cfg(test)]
#[tokio::test]
async fn failure_only_recovers_committed_drafts_from_this_run() {
    let dir = tempfile::tempdir().unwrap();
    let output = dir.path();
    std::fs::write(output.join("draft_0.png"), b"broken").unwrap();
    std::fs::write(output.join("draft_9.png"), b"\x89PNG\r\n\x1a\n").unwrap();
    assert_eq!(recover_drafts(output, 2, PROCESS).await, Err(PROCESS));
    std::fs::write(output.join("draft_1.png"), b"\x89PNG\r\n\x1a\n").unwrap();
    let partial = recover_drafts(output, 2, PROCESS).await.unwrap();
    assert_eq!(partial["paths"], json!([output.join("draft_1.png")]));
    assert_eq!(partial["error"], PROCESS);
    assert_eq!(partial["retry"], false);
}
