//! End-to-end test: a stateful Streamable-HTTP MCP server that emits SSE with
//! CRLF (`\r\n`) line endings, exactly like Python `fastmcp` / the MCP Python
//! SDK do via `sse-starlette` (whose default separator is `\r\n`).
//!
//! Regression guard for the issue where such servers connect successfully but
//! expose no tools to the model: the runtime SSE parser searched for `\n\n`
//! event boundaries, which never appear in a `\r\n\r\n`-delimited stream.

use std::collections::HashMap;
use std::sync::Arc;

use aion_mcp::config::{McpServerConfig, TransportType};
use aion_mcp::manager::McpManager;
use aion_mcp::tool_proxy::register_mcp_tools;
use aion_tools::registry::ToolRegistry;
use aion_types::tool::ToolResult;
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

/// Build an HTTP response whose body is a single SSE `message` event using
/// CRLF separators — byte-for-byte what `sse-starlette` produces.
fn sse_response(json_rpc: &str, session_id: Option<&str>) -> Vec<u8> {
    let body = format!("event: message\r\ndata: {json_rpc}\r\n\r\n");
    let mut head = String::from("HTTP/1.1 200 OK\r\n");
    head.push_str("Content-Type: text/event-stream\r\n");
    if let Some(sid) = session_id {
        head.push_str(&format!("mcp-session-id: {sid}\r\n"));
    }
    head.push_str(&format!("Content-Length: {}\r\n", body.len()));
    head.push_str("Connection: close\r\n\r\n");
    head.push_str(&body);
    head.into_bytes()
}

fn accepted_204() -> Vec<u8> {
    b"HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_vec()
}

/// Read one full HTTP request (headers + Content-Length body) from the socket.
async fn read_http_request(socket: &mut tokio::net::TcpStream) -> String {
    let mut buf = Vec::new();
    let mut tmp = [0u8; 1024];
    // Read headers.
    let header_end = loop {
        let n = socket.read(&mut tmp).await.unwrap();
        if n == 0 {
            return String::from_utf8_lossy(&buf).into_owned();
        }
        buf.extend_from_slice(&tmp[..n]);
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos + 4;
        }
    };
    let headers = String::from_utf8_lossy(&buf[..header_end]).to_lowercase();
    let content_length = headers
        .lines()
        .find_map(|l| l.strip_prefix("content-length:"))
        .and_then(|v| v.trim().parse::<usize>().ok())
        .unwrap_or(0);
    while buf.len() < header_end + content_length {
        let n = socket.read(&mut tmp).await.unwrap();
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&tmp[..n]);
    }
    String::from_utf8_lossy(&buf).into_owned()
}

#[tokio::test]
async fn stateful_fastmcp_style_server_exposes_tools() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let url = format!("http://{addr}/mcp");

    // Faithful stateful server: returns Mcp-Session-Id on initialize and serves
    // every JSON-RPC response as CRLF-delimited SSE.
    tokio::spawn(async move {
        loop {
            let (mut socket, _) = listener.accept().await.unwrap();
            let request = read_http_request(&mut socket).await;

            let response = if request.contains("\"initialize\"") {
                sse_response(
                    r#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-03-26","capabilities":{"tools":{}},"serverInfo":{"name":"fastmcp-test","version":"1.0"}}}"#,
                    Some("session-abc-123"),
                )
            } else if request.contains("\"tools/list\"") {
                sse_response(
                    r#"{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"meta_ads_query","description":"Query Meta ads","inputSchema":{"type":"object"}}]}}"#,
                    Some("session-abc-123"),
                )
            } else {
                // notifications/initialized and anything else
                accepted_204()
            };

            socket.write_all(&response).await.unwrap();
            let _ = socket.flush().await;
        }
    });

    let config = McpServerConfig {
        transport: TransportType::StreamableHttp,
        command: None,
        args: None,
        env: None,
        url: Some(url),
        headers: None,
        deferred: None,
        startup_timeout_ms: Some(5_000),
    };
    let configs = HashMap::from([("meta-ads".to_string(), config)]);

    let manager = McpManager::connect_all(&configs).await.unwrap();

    assert!(
        manager.has_tool_name("meta_ads_query"),
        "stateful CRLF-SSE server tools must be discovered and exposed to the model"
    );
    assert_eq!(manager.tool_name_count("meta_ads_query"), 1);
}

async fn execute_registered_tool(call_response: Value) -> ToolResult {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        loop {
            let (mut socket, _) = listener.accept().await.unwrap();
            let request = read_http_request(&mut socket).await;
            let (_, body) = request.split_once("\r\n\r\n").unwrap();
            let rpc: Value = serde_json::from_str(body).unwrap();
            let result = match rpc["method"].as_str().unwrap() {
                "initialize" => json!({"result": {
                    "protocolVersion": "2025-03-26",
                    "capabilities": {"tools": {}},
                    "serverInfo": {"name": "tool-result-test", "version": "1.0"}
                }}),
                "tools/list" => json!({"result": {"tools": [{
                    "name": "generate",
                    "description": "Generate media",
                    "inputSchema": {"type": "object"}
                }]}}),
                "tools/call" => {
                    assert_eq!(rpc["params"]["name"], "generate");
                    assert_eq!(rpc["params"]["arguments"], json!({"prompt": "a scene"}));
                    call_response.clone()
                }
                "notifications/initialized" => {
                    socket.write_all(&accepted_204()).await.unwrap();
                    continue;
                }
                method => panic!("unexpected MCP method: {method}"),
            };
            let mut response = json!({"jsonrpc": "2.0", "id": rpc["id"]});
            response
                .as_object_mut()
                .unwrap()
                .extend(result.as_object().unwrap().clone());
            socket
                .write_all(&sse_response(&response.to_string(), None))
                .await
                .unwrap();
        }
    });

    let configs = HashMap::from([(
        "media".to_string(),
        McpServerConfig {
            transport: TransportType::StreamableHttp,
            command: None,
            args: None,
            env: None,
            url: Some(format!("http://{addr}/mcp")),
            headers: None,
            deferred: Some(false),
            startup_timeout_ms: Some(5_000),
        },
    )]);
    let result = tokio::time::timeout(std::time::Duration::from_secs(5), async {
        let manager = Arc::new(McpManager::connect_all(&configs).await.unwrap());
        let mut registry = ToolRegistry::new();
        register_mcp_tools(&mut registry, &manager, &[], &configs);
        registry
            .get("generate")
            .expect("tool must be discovered")
            .execute(json!({"prompt": "a scene"}))
            .await
    })
    .await;
    server.abort();
    result.expect("MCP tool call should finish")
}

#[tokio::test]
async fn registered_proxy_preserves_mcp_execution_error_and_content() {
    let result = execute_registered_tool(json!({"result": {
        "content": [{"type": "text", "text": "Missing workflow"}, {"type": "text", "text": "Repair required"}],
        "isError": true
    }}))
    .await;

    assert_eq!(result.content, "Missing workflow\nRepair required");
    assert!(
        result.is_error,
        "MCP execution failures must reach the agent failure guard"
    );
}

#[tokio::test]
async fn registered_proxy_preserves_success_with_explicit_false() {
    let result = execute_registered_tool(json!({"result": {
        "content": [{"type": "text", "text": "job-123"}],
        "isError": false
    }}))
    .await;

    assert_eq!(result.content, "job-123");
    assert!(!result.is_error);
}

#[tokio::test]
async fn registered_proxy_defaults_missing_error_flag_to_success() {
    let result = execute_registered_tool(json!({"result": {
        "content": [{"type": "text", "text": "legacy job"}]
    }}))
    .await;

    assert_eq!(result.content, "legacy job");
    assert!(!result.is_error);
}

#[tokio::test]
async fn registered_proxy_retains_jsonrpc_error_handling() {
    let result = execute_registered_tool(json!({"error": {
        "code": -32602,
        "message": "Invalid tool arguments"
    }}))
    .await;

    assert!(result.is_error);
    assert_eq!(
        result.content,
        "MCP tool error: JSON-RPC error -32602: Invalid tool arguments"
    );
}
