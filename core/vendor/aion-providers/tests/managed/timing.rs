use super::*;

#[tokio::test]
async fn managed_admission_retry_window_does_not_cut_off_inflight_headers() {
    for mode in [OpenAiApiMode::ChatCompletions, OpenAiApiMode::Responses] {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let root = format!("http://{}", listener.local_addr().unwrap());
        let (submitted, in_flight) = tokio::sync::oneshot::channel();
        let (release, waiting) = tokio::sync::oneshot::channel();
        let upstream = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            read_request(&mut socket).await;
            submitted.send(()).unwrap();
            waiting.await.unwrap();
            let body = successful_body(mode);
            socket
                .write_all(
                    format!(
                        "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ncontent-length: {}\r\n\r\n{body}",
                        body.len()
                    )
                    .as_bytes(),
                )
                .await
                .unwrap();
            socket.shutdown().await.unwrap();
            assert!(timeout(Duration::from_millis(200), listener.accept()).await.is_err());
        });
        let client = tokio::spawn(async move { collect(&provider(&root, mode)).await });
        timeout(DEADLINE, in_flight).await.unwrap().unwrap();
        tokio::time::pause();
        tokio::time::advance(Duration::from_secs(150)).await;
        tokio::time::resume();
        release.send(()).unwrap();
        let events = timeout(DEADLINE, client).await.unwrap().unwrap().unwrap();
        assert!(matches!(events.as_slice(), [LlmEvent::TextDelta(text), LlmEvent::Done { .. }] if text == "finished"));
        upstream.await.unwrap();
    }
}

#[tokio::test]
async fn cancelling_after_heartbeat_closes_both_sockets_and_cannot_submit_again() {
    for mode in [OpenAiApiMode::ChatCompletions, OpenAiApiMode::Responses] {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let root = format!("http://{}", listener.local_addr().unwrap());
        let upstream = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            read_request(&mut socket).await;
            socket
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n: ping\n\n")
                .await
                .unwrap();
            let mut buf = [0u8; 1];
            assert!(matches!(
                timeout(DEADLINE, socket.read(&mut buf)).await.unwrap(),
                Ok(0) | Err(_)
            ));
            assert!(timeout(Duration::from_millis(300), listener.accept()).await.is_err());
        });
        let mut stream = provider(&root, mode).stream(&request()).await.unwrap();
        assert!(timeout(Duration::from_millis(50), stream.recv()).await.is_err());
        drop(stream);
        upstream.await.unwrap();
    }
}

fn successful_body(mode: OpenAiApiMode) -> String {
    match mode {
        OpenAiApiMode::ChatCompletions => {
            sse(&[json!({"choices":[{"delta":{"content":"finished"},"finish_reason":"stop"}]})])
        }
        OpenAiApiMode::Responses => sse(&[
            json!({"type":"response.output_text.delta","delta":"finished"}),
            json!({"type":"response.completed","response":{"output":[]}}),
        ]),
    }
}

// A wall-clock check for the native HTTP client and real read deadlines.
// Run explicitly alongside the deterministic budget tests in stream_process.
#[tokio::test]
#[ignore = "125 seconds on a loopback socket"]
async fn managed_real_heartbeats_exceed_two_minutes_before_both_native_protocols_succeed() {
    tokio::join!(
        heartbeat_success(OpenAiApiMode::ChatCompletions),
        heartbeat_success(OpenAiApiMode::Responses)
    );
}

async fn heartbeat_success(mode: OpenAiApiMode) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let root = format!("http://{}", listener.local_addr().unwrap());
    let upstream = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        read_request(&mut socket).await;
        socket
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n")
            .await
            .unwrap();
        for _ in 0..6 {
            tokio::time::sleep(Duration::from_secs(20)).await;
            socket.write_all(b": ping\n\n").await.unwrap();
        }
        tokio::time::sleep(Duration::from_secs(5)).await;
        let body = successful_body(mode);
        socket.write_all(body.as_bytes()).await.unwrap();
        socket.shutdown().await.unwrap();
        assert!(timeout(Duration::from_millis(300), listener.accept()).await.is_err());
    });
    let start = tokio::time::Instant::now();
    let mut stream = provider(&root, mode).stream(&request()).await.unwrap();
    let first = timeout(Duration::from_secs(145), stream.recv()).await.unwrap();
    assert!(start.elapsed() >= Duration::from_secs(125));
    assert!(matches!(first, Some(LlmEvent::TextDelta(delta)) if delta == "finished"));
    assert!(matches!(
        stream.recv().await,
        Some(LlmEvent::Done {
            stop_reason: StopReason::EndTurn,
            ..
        })
    ));
    assert!(stream.recv().await.is_none());
    upstream.await.unwrap();
}
