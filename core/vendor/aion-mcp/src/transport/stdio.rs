use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};

use async_trait::async_trait;
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWriteExt, BufReader, BufWriter, Lines};
use tokio::process::{Child, ChildStdin, ChildStdout};
use tokio::sync::Mutex;

use super::{McpError, McpTransport};
use crate::protocol::{JsonRpcRequest, JsonRpcResponse};

/// Stdio transport: communicates with MCP server via child process stdin/stdout
pub struct StdioTransport {
    stdin: Mutex<BufWriter<ChildStdin>>,
    stdout: Mutex<Lines<BufReader<ChildStdout>>>,
    child: Mutex<Child>,
    next_id: AtomicU64,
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

        Ok(Self {
            stdin: Mutex::new(BufWriter::new(stdin)),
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
    async fn send(&self, req: &JsonRpcRequest) -> Result<(), McpError> {
        let json =
            serde_json::to_string(req).map_err(|e| McpError::Transport(format!("JSON serialize error: {}", e)))?;

        let mut stdin = self.stdin.lock().await;
        stdin
            .write_all(json.as_bytes())
            .await
            .map_err(|e| McpError::Transport(format!("Write to stdin failed: {}", e)))?;
        stdin
            .write_all(b"\n")
            .await
            .map_err(|e| McpError::Transport(format!("Write newline failed: {}", e)))?;
        stdin
            .flush()
            .await
            .map_err(|e| McpError::Transport(format!("Flush stdin failed: {}", e)))?;
        Ok(())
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
        self.send(req).await?;
        let response = read_response(&mut stdout, id).await?;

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
        self.send(req).await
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
