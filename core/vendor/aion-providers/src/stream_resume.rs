use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
use std::time::Duration;

use bytes::Bytes;
use reqwest::header::CONTENT_TYPE;
use reqwest::{Client, Response, StatusCode};
use tokio::time::{Instant, sleep, timeout_at};

use crate::ProviderError;

pub(crate) const RESUME_HEADER: &str = "x-openh3-stream-resume";
const OFFSET_HEADER: &str = "x-openh3-stream-offset";
const MAX_RECONNECTS: usize = 5;
const RECONNECT_WINDOW: Duration = Duration::from_secs(25);

#[derive(Clone)]
pub(crate) struct StreamResume {
    request: Arc<ResumeRequest>,
}

struct ResumeRequest {
    client: Client,
    url: String,
    api_key: String,
    armed: AtomicBool,
}

impl StreamResume {
    pub(crate) fn from_response(response: &Response, client: &Client, issuer: &str, api_key: &str) -> Option<Self> {
        if !is_event_stream(response) {
            return None;
        }
        let stream_id = response.headers().get(RESUME_HEADER)?.to_str().ok()?;
        let suffix = stream_id.strip_prefix("resume_")?;
        if suffix.len() != 26
            || !suffix
                .bytes()
                .all(|byte| byte.is_ascii_uppercase() || (b'2'..=b'7').contains(&byte))
        {
            return None;
        }
        Some(Self {
            request: Arc::new(ResumeRequest {
                client: client.clone(),
                url: format!("{}/v1/openh3/streams/{stream_id}", issuer.trim_end_matches('/')),
                api_key: api_key.to_owned(),
                armed: AtomicBool::new(true),
            }),
        })
    }
}

fn is_event_stream(response: &Response) -> bool {
    response
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next())
        .is_some_and(|value| value.trim().eq_ignore_ascii_case("text/event-stream"))
}

pub(crate) struct OpenAiStreamBody {
    response: Response,
    resume: Option<StreamResume>,
    offset: u64,
    reconnects: usize,
}

impl OpenAiStreamBody {
    pub(crate) fn new(mut response: Response) -> Self {
        let resume = response.extensions_mut().remove::<StreamResume>();
        Self {
            response,
            resume,
            offset: 0,
            reconnects: 0,
        }
    }

    pub(crate) fn completed(&mut self) {
        if let Some(resume) = self.resume.take() {
            resume.request.armed.store(false, Ordering::Relaxed);
        }
    }

    pub(crate) async fn next(&mut self) -> Option<Result<Bytes, ProviderError>> {
        let error = match self.response.chunk().await {
            Ok(Some(bytes)) => {
                self.offset += bytes.len() as u64;
                return Some(Ok(bytes));
            }
            Ok(None) => None,
            Err(error) => Some(error),
        };
        let Some(resume) = self.resume.as_ref() else {
            return error.map(|error| Err(ProviderError::Connection(error.to_string())));
        };
        let resume = &resume.request;
        let deadline = Instant::now() + RECONNECT_WINDOW;
        while self.reconnects < MAX_RECONNECTS {
            let attempt = self.reconnects;
            self.reconnects += 1;
            sleep(Duration::from_millis(250u64 << attempt)).await;
            if Instant::now() >= deadline {
                break;
            }
            tracing::info!(
                attempt = attempt + 1,
                max_reconnects = MAX_RECONNECTS,
                "reattaching managed response stream"
            );
            let offset = self.offset.to_string();
            let request = resume
                .client
                .get(&resume.url)
                .bearer_auth(&resume.api_key)
                .header(OFFSET_HEADER, &offset);
            let headers_deadline = deadline.min(Instant::now() + Duration::from_secs(4));
            let response = match timeout_at(headers_deadline, request.send()).await {
                Ok(Ok(response)) => response,
                _ if Instant::now() < deadline => continue,
                _ => break,
            };
            match response.status() {
                StatusCode::NO_CONTENT => {
                    self.completed();
                    return None;
                }
                StatusCode::OK
                    if is_event_stream(&response)
                        && response
                            .headers()
                            .get(OFFSET_HEADER)
                            .is_some_and(|value| value.as_bytes() == offset.as_bytes()) =>
                {
                    self.response = response;
                    match self.response.chunk().await {
                        Ok(Some(bytes)) => {
                            self.offset += bytes.len() as u64;
                            return Some(Ok(bytes));
                        }
                        Ok(None) | Err(_) if Instant::now() < deadline => continue,
                        _ => break,
                    }
                }
                status if status.is_server_error() || status == StatusCode::TOO_MANY_REQUESTS => continue,
                _ => break,
            }
        }
        Some(Err(ProviderError::Connection(
            "Unable to reattach to the managed response stream".into(),
        )))
    }
}

impl Drop for ResumeRequest {
    fn drop(&mut self) {
        if self.armed.load(Ordering::Relaxed)
            && let Ok(runtime) = tokio::runtime::Handle::try_current()
        {
            let request = self
                .client
                .delete(&self.url)
                .bearer_auth(&self.api_key)
                .timeout(Duration::from_secs(3));
            runtime.spawn(async move {
                let _ = request.send().await;
            });
        }
    }
}
