use super::*;

#[cfg(test)]
mod tests {
    use super::*;

    /// Servers built on the MCP Python SDK / `fastmcp` use `sse-starlette`,
    /// whose default SSE line separator is CRLF (`\r\n`). The event terminator
    /// is therefore `\r\n\r\n`, which does not contain `\n\n`. The parser must
    /// still recover the JSON-RPC response, otherwise such servers connect but
    /// expose no tools to the model.
    #[test]
    fn extracts_jsonrpc_from_crlf_delimited_sse() {
        let body = "event: message\r\ndata: {\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"tools\":[]}}\r\n\r\n";
        let resp = SseReplies::default()
            .push(body.as_bytes(), 2)
            .expect("should parse CRLF SSE");
        assert_eq!(resp.id, Some(2));
        assert!(resp.result.is_some());
    }

    /// Node `@modelcontextprotocol/sdk` servers emit LF-delimited SSE.
    #[test]
    fn extracts_jsonrpc_from_lf_delimited_sse() {
        let body = "event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{}}\n\n";
        let resp = SseReplies::default()
            .push(body.as_bytes(), 1)
            .expect("should parse LF SSE");
        assert_eq!(resp.id, Some(1));
    }

    #[test]
    fn skips_other_ids_and_preserves_split_utf8_in_the_expected_event() {
        let mut pending = SseReplies::default();
        let data = concat!(
            "data: {\"jsonrpc\":\"2.0\",\"id\":3,\"result\":{}}\n\n",
            "data: {\"jsonrpc\":\"2.0\",\"id\":4,\"result\":{\"name\":\"班度科技\"}}\r\n\r\n",
        );
        let split = data.find('班').unwrap() + 1;
        assert!(pending.push(&data.as_bytes()[..split], 4).is_none());
        let reply = pending.push(&data.as_bytes()[split..], 4).unwrap();
        assert_eq!(reply.result.unwrap()["name"], "班度科技");
    }

    #[test]
    fn skips_tool_notifications_before_the_reply() {
        let response = SseReplies::default()
            .push(
                concat!(
                    "data: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/tools/list_changed\"}\n\n",
                    "data: {\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"tools\":[]}}\n\n"
                )
                .as_bytes(),
                2,
            )
            .unwrap();
        assert_eq!(response.id, Some(2));
    }

    /// Data split across multiple `data:` lines must be reassembled.
    #[test]
    fn reassembles_multiline_data() {
        let body = "data: {\"jsonrpc\":\"2.0\",\r\ndata: \"id\":7,\"result\":{}}\r\n\r\n";
        let resp = SseReplies::default()
            .push(body.as_bytes(), 7)
            .expect("should join data lines");
        assert_eq!(resp.id, Some(7));
    }

    /// Notifications (no `id`) and comment/ping lines must be skipped.
    #[test]
    fn returns_none_without_complete_response() {
        let body = ": keep-alive\r\n\r\nevent: message\r\ndata: not-json\r\n\r\n";
        assert!(SseReplies::default().push(body.as_bytes(), 1).is_none());
    }
}
