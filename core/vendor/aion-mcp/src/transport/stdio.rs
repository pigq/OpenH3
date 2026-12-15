use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};

use async_trait::async_trait;
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWriteExt, BufReader, Lines};
use tokio::process::{Child, ChildStdin, ChildStdout};
use tokio::sync::{Mutex, mpsc, oneshot};

use super::{McpError, McpTransport};
use crate::protocol::{JsonRpcRequest, JsonRpcResponse};

/// Stdio transport: communicates with MCP server via child process stdin/stdout
pub struct StdioTransport {
    stdin: mpsc::Sender<Frame>,
    stdout: Mutex<Lines<BufReader<ChildStdout>>>,
    child: Mutex<Child>,
    next_id: AtomicU64,
}

struct Frame {
    bytes: Vec<u8>,
    sent: Option<oneshot::Sender<std::io::Result<()>>>,
}

impl Frame {
    fn new(req: &JsonRpcRequest, sent: Option<oneshot::Sender<std::io::Result<()>>>) -> Result<Self, McpError> {
        let mut bytes = serde_json::to_vec(req).map_err(|_| McpError::Transport("Invalid JSON-RPC request".into()))?;
        bytes.push(b'\n');
        Ok(Self { bytes, sent })
    }
}

// One writer owns the child pipe. Dropping the request future can never
// leave half a JSON frame in front of the cancellation or next request.
async fn write_frames(mut pipe: ChildStdin, mut frames: mpsc::Receiver<Frame>) {
    while let Some(frame) = frames.recv().await {
        if frame.sent.as_ref().is_some_and(oneshot::Sender::is_closed) {
            continue;
        }
        let result = pipe.write_all(&frame.bytes).await;
        let failed = result.is_err();
        if let Some(done) = frame.sent {
            let _ = done.send(result);
        }
        if failed {
            break;
        }
    }
}

struct Pending<'a> {
    stdin: &'a mpsc::Sender<Frame>,
    tool_id: Option<u64>,
}

impl Drop for Pending<'_> {
    fn drop(&mut self) {
        if let Some(id) = self.tool_id {
            let cancel =
                JsonRpcRequest::notification("notifications/cancelled", Some(serde_json::json!({"requestId":id})));
            if let Ok(frame) = Frame::new(&cancel, None) {
                let _ = self.stdin.try_send(frame);
            }
        }
    }
}

impl StdioTransport {
    /// Spawn a child process and return the transport
    pub async fn spawn(command: &str, args: &[String], env: &HashMap<String, String>) -> Result<Self, McpError> {
        let mut cmd = tokio::process::Command::new(command);
        cmd.kill_on_drop(true)
            .args(args)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::inherit())
            .envs(env);

        let mut child = cmd
            .spawn()
            .map_err(|e| McpError::Transport(format!("Failed to spawn '{}': {}", command, e)))?;

        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| McpError::Transport("Failed to capture child stdin".into()))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| McpError::Transport("Failed to capture child stdout".into()))?;

        let (writer, frames) = mpsc::channel(8);
        tokio::spawn(write_frames(stdin, frames));
        Ok(Self {
            stdin: writer,
            stdout: Mutex::new(BufReader::new(stdout).lines()),
            child: Mutex::new(child),
            next_id: AtomicU64::new(1),
        })
    }

    /// Get the next request ID
    pub fn next_id(&self) -> u64 {
        self.next_id.fetch_add(1, Ordering::Relaxed)
    }

    /// Send a JSON-RPC message (request or notification) via stdin
    async fn send(&self, req: &JsonRpcRequest) -> Result<Pending<'_>, McpError> {
        let (sent, ack) = oneshot::channel();
        let closed = || McpError::Transport("Child process stdin closed".into());
        self.stdin
            .send(Frame::new(req, Some(sent))?)
            .await
            .map_err(|_| closed())?;
        let pending = Pending {
            stdin: &self.stdin,
            tool_id: req.id.filter(|_| req.method == "tools/call"),
        };
        ack.await.map_err(|_| closed())??;
        Ok(pending)
    }
}

// Lines::next_line retains partial frames across cancellation. A notification or
// a late reply from a cancelled call must not satisfy the next request.
async fn read_response(
    stdout: &mut Lines<impl AsyncBufRead + Unpin>,
    expected: u64,
) -> Result<JsonRpcResponse, McpError> {
    while let Some(line) = stdout.next_line().await? {
        if line.trim().is_empty() {
            continue;
        }
        let response: JsonRpcResponse =
            serde_json::from_str(&line).map_err(|_| McpError::Transport("Invalid JSON-RPC frame".into()))?;
        if response.id == Some(expected) && (response.result.is_some() || response.error.is_some()) {
            return Ok(response);
        }
    }
    Err(McpError::Transport("Child process stdout closed".into()))
}

#[async_trait]
impl McpTransport for StdioTransport {
    async fn request(&self, req: &JsonRpcRequest) -> Result<JsonRpcResponse, McpError> {
        let id = req.id.ok_or_else(|| McpError::Transport("Missing request id".into()))?;
        // Serialize the write with its read on this child only. Other MCP servers
        // have separate transports and can still work concurrently.
        let mut stdout = self.stdout.lock().await;
        let mut pending = self.send(req).await?;
        let response = read_response(&mut stdout, id).await?;
        pending.tool_id = None;

        // Check for JSON-RPC error in response
        if let Some(err) = &response.error {
            return Err(McpError::JsonRpc {
                code: err.code,
                message: err.message.clone(),
            });
        }

        Ok(response)
    }

    async fn notify(&self, req: &JsonRpcRequest) -> Result<(), McpError> {
        self.send(req).await.map(|_| ())
    }

    async fn close(&self) -> Result<(), McpError> {
        // Drop stdin to signal EOF, then wait for child
        let mut child = self.child.lock().await;
        // kill the child process gracefully
        let _ = child.kill().await;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    #[ignore = "requires Node.js for a real child stdio transport"]
    async fn dropping_a_dispatched_call_cancels_only_its_id_and_preserves_the_next_reply() {
        use tokio::time::{Duration, timeout};
        let script = r#"
            const stdin=require('node:readline').createInterface({input:process.stdin});
            let stopped=[];
            const reply=(id,result)=>console.log(JSON.stringify({jsonrpc:'2.0',id,result}));
            stdin.on('line',line=>{
                const m=JSON.parse(line);
                if (m.method==='notifications/cancelled') {
                    stopped.push(m.params.requestId);
                    reply(m.params.requestId, {late:true});
                } else if (m.id===10) {
                    console.log(JSON.stringify({jsonrpc:'2.0',method:'notifications/progress',params:{}}));
                } else reply(m.id,{stopped});
            });
        "#;
        let client = StdioTransport::spawn("node", &["-e".into(), script.into()], &HashMap::new())
            .await
            .unwrap();
        let call = |id| JsonRpcRequest::new(id, "tools/call", Some(serde_json::json!({"name":"fetch"})));
        timeout(Duration::from_secs(10), async {
            client.request(&call(9)).await.unwrap();
            assert!(
                timeout(Duration::from_millis(75), client.request(&call(10)))
                    .await
                    .is_err()
            );
            for id in [11, 12] {
                let response = client.request(&call(id)).await.unwrap();
                assert_eq!(response.id, Some(id));
                assert_eq!(response.result.unwrap()["stopped"], serde_json::json!([10]));
            }
        })
        .await
        .unwrap();
        client.close().await.unwrap();
    }

    #[tokio::test]
    async fn notifications_and_late_replies_cannot_replace_the_expected_response() {
        let wire = concat!(
            "{\"jsonrpc\":\"2.0\",\"method\":\"notifications/tools/list_changed\"}\n",
            "{\"jsonrpc\":\"2.0\",\"method\":\"notifications/tools/list_changed\"}\n",
            "{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocolVersion\":\"2025-03-26\"}}\n",
            "{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"tools\":[]}}\n",
            "{\"jsonrpc\":\"2.0\",\"id\":10,\"result\":{\"cancelled\":true}}\n",
            "{\"jsonrpc\":\"2.0\",\"method\":\"notifications/progress\",\"params\":{}}\n",
            "{\"jsonrpc\":\"2.0\",\"id\":11,\"result\":{\"completed\":true}}\n",
        );
        let mut reader = BufReader::new(wire.as_bytes()).lines();
        for (id, key) in [(1, "protocolVersion"), (2, "tools"), (11, "completed")] {
            let response = read_response(&mut reader, id).await.unwrap();
            assert_eq!(response.id, Some(id));
            assert!(response.result.unwrap().get(key).is_some());
        }
        assert!(read_response(&mut reader, 12).await.is_err());
    }

    #[tokio::test]
    async fn rejects_invalid_frames_without_logging_the_payload() {
        let mut reader = BufReader::new(&b"private contents\n"[..]).lines();
        let error = read_response(&mut reader, 1).await.unwrap_err();
        assert!(!error.to_string().contains("private contents"));
    }
}
