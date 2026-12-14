//! The Electron parent alone owns the write end of Core's stdin. The agent,
//! HTTP handlers and Python worker have no mechanism to answer this prompt.
use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use hmac::{Hmac, Mac};
use sha2::Sha256;
use std::io::{BufRead, Write};
use tokio::sync::broadcast;

const DENIED: &str = "PAPERBANANA_NOT_APPROVED";
const PREFIX: &str = "OPENH3_PAPERBANANA_V1 ";

pub(super) enum Approval {
    Parent {
        key: Arc<str>,
        answers: broadcast::Sender<String>,
        open: Mutex<()>,
    },
    #[cfg(test)]
    Fixture(bool),
}

impl Approval {
    pub(super) fn desktop(key: Arc<str>) -> Self {
        let (answers, _) = broadcast::channel(4);
        let sender = answers.clone();
        // A detached reader avoids keeping the async runtime alive on exit.
        let _ = std::thread::Builder::new()
            .name("paper-approval".into())
            .spawn(move || {
                for line in std::io::stdin().lock().lines().map_while(std::result::Result::ok) {
                    if line.len() <= 64 {
                        let _ = sender.send(line);
                    }
                }
            });
        Self::Parent {
            key,
            answers,
            open: Mutex::new(()),
        }
    }

    pub(super) async fn confirm(&self, quote: &Quote, bytes: usize) -> Result<()> {
        match self {
            #[cfg(test)]
            Self::Fixture(accepted) => {
                if *accepted {
                    Ok(())
                } else {
                    Err(DENIED)
                }
            }
            Self::Parent { key, answers, open } => {
                let _guard = open.try_lock().map_err(|_| "PAPERBANANA_BUSY")?;
                let mut receiver = answers.subscribe();
                let id = Uuid::now_v7().to_string();
                let (texts, images) = quote.job.budget();
                // Only public catalog data and counts. The random correlation ID
                // cannot authorize anything outside this particular private pipe.
                let summary = json!({
                    "id":id, "plot":quote.job.task == Task::Plot, "bytes":bytes,
                    "text":quote.text.model_id, "texts":texts, "images":images,
                    "image":quote.image.as_ref().map(|m| &m.model_id),
                    "price":quote.image.as_ref().and_then(|m| m.price.as_ref()),
                });
                let payload = STANDARD.encode(summary.to_string());
                let mut mac = Hmac::<Sha256>::new_from_slice(key.as_bytes()).map_err(|_| DENIED)?;
                mac.update(PREFIX.as_bytes());
                mac.update(payload.as_bytes());
                let proof = STANDARD.encode(mac.finalize().into_bytes());
                {
                    let mut pipe = std::io::stdout().lock();
                    writeln!(pipe, "{PREFIX}{payload} {proof}").map_err(|_| DENIED)?;
                    pipe.flush().map_err(|_| DENIED)?;
                }
                tokio::time::timeout(Duration::from_secs(300), wait(&mut receiver, &id))
                    .await
                    .map_err(|_| DENIED)?
            }
        }
    }
}

async fn wait(receiver: &mut broadcast::Receiver<String>, id: &str) -> Result<()> {
    while let Ok(line) = receiver.recv().await {
        if let Some((nonce, decision)) = line.split_once(' ')
            && nonce == id
        {
            return if decision == "approve" { Ok(()) } else { Err(DENIED) };
        }
    }
    Err(DENIED)
}

#[cfg(test)]
#[tokio::test]
async fn late_or_foreign_approval_never_applies_to_another_run() {
    let (tx, mut rx) = broadcast::channel(4);
    tx.send("first approve".to_owned()).unwrap();
    tx.send("second cancel".to_owned()).unwrap();
    assert_eq!(wait(&mut rx, "second").await, Err(DENIED));
    tx.send("third approve".to_owned()).unwrap();
    assert_eq!(wait(&mut rx, "third").await, Ok(()));
    drop(tx);
    assert_eq!(wait(&mut rx, "third").await, Err(DENIED));
}
