use std::sync::atomic::{AtomicUsize, Ordering};

use super::*;

#[tokio::test]
async fn denied_after_backoff_stops_unmodified_and_repaired_retries_without_a_second_post() {
    for (mode, status) in [
        (OpenAiApiMode::ChatCompletions, 429),
        (OpenAiApiMode::Responses, 503),
        (OpenAiApiMode::Responses, 400),
        (OpenAiApiMode::ChatCompletions, 200),
    ] {
        let rejection = match status {
            400 => ResponseTemplate::new(400).set_body_json(json!({"error":{"code":"invalid_encrypted_content"}})),
            200 => ResponseTemplate::new(200).set_body_json(json!({"error":{"code":503,"message":SENTINEL}})),
            _ => ResponseTemplate::new(status),
        };
        let server = scripted_server(vec![
            rejection.insert_header("retry-after", "1"),
            successful_stream(mode),
        ])
        .await;
        let checks = Arc::new(AtomicUsize::new(0));
        let started = tokio::time::Instant::now();
        let client = provider(&server.uri(), mode).with_managed_retry_guard({
            let checks = Arc::clone(&checks);
            move || {
                assert!(
                    started.elapsed() >= Duration::from_secs(1),
                    "authorization ran before backoff"
                );
                checks.fetch_add(1, Ordering::SeqCst);
                async {
                    Err(ProviderError::Api {
                        status: 403,
                        message: "Managed model unavailable".into(),
                    })
                }
            }
        });
        let result = client.stream(&document_continuation()).await;
        assert_one(&server).await;
        assert_eq!(checks.load(Ordering::SeqCst), 1);
        assert!(
            matches!(result, Err(ProviderError::Api {status:403, message}) if message == "Managed model unavailable")
        );
    }
}

#[tokio::test]
async fn cancelling_during_local_authorization_drops_the_retry() {
    let mode = OpenAiApiMode::Responses;
    let server = scripted_server(vec![ResponseTemplate::new(503), successful_stream(mode)]).await;
    let checking = Arc::new(tokio::sync::Notify::new());
    let client = provider(&server.uri(), mode).with_managed_retry_guard({
        let checking = Arc::clone(&checking);
        move || {
            checking.notify_one();
            std::future::pending()
        }
    });
    let mut send = Box::pin(collect(&client));
    tokio::select! {
        result = &mut send => panic!("authorization did not block: {result:?}"),
        wait = timeout(DEADLINE, checking.notified()) => wait.unwrap(),
    }
    drop(send);
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert_one(&server).await;
}

#[tokio::test]
async fn no_guard_poll_for_a_successful_first_post_or_byok_provider() {
    let mode = OpenAiApiMode::ChatCompletions;
    let server = server(successful_stream(mode)).await;
    for client in [
        provider(&server.uri(), mode),
        OpenAIProvider::new("byok", &server.uri(), ProviderCompat::openai_defaults()),
    ] {
        let client = client.with_managed_retry_guard(|| async { panic!("unexpected retry validation") });
        let events = collect(&client).await.unwrap();
        assert!(matches!(events.last(), Some(LlmEvent::Done { .. })));
    }
    assert_eq!(server.received_requests().await.unwrap().len(), 2);
}

#[tokio::test]
async fn every_eligible_attempt_checks_again_even_after_a_prior_grant() {
    let mode = OpenAiApiMode::Responses;
    let server = scripted_server(vec![
        ResponseTemplate::new(400).set_body_json(json!({"error":{"code":"invalid_encrypted_content"}})),
        ResponseTemplate::new(503),
        successful_stream(mode),
    ])
    .await;
    let checks = Arc::new(AtomicUsize::new(0));
    let client = provider(&server.uri(), mode).with_managed_retry_guard({
        let checks = checks.clone();
        move || {
            let attempt = checks.fetch_add(1, Ordering::SeqCst);
            async move {
                if attempt == 0 {
                    Ok(Box::new(()) as Box<dyn Send + Sync>)
                } else {
                    Err(ProviderError::Api {
                        status: 422,
                        message: "Managed image input unavailable".into(),
                    })
                }
            }
        }
    });
    let error = client.stream(&document_continuation()).await.unwrap_err();
    assert!(matches!(error, ProviderError::Api {status: 422, message} if message == "Managed image input unavailable"));
    assert_eq!(checks.load(Ordering::SeqCst), 2);
    let requests = server.received_requests().await.unwrap();
    assert_eq!(requests.len(), 2);
    assert!(requests.iter().all(|request| request.url.path() == "/v1/responses"));
}

#[tokio::test]
async fn retry_permit_drops_before_waiting_for_response_headers_or_stream_data() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let root = format!("http://{}", listener.local_addr().unwrap());
    let lock = Arc::new(tokio::sync::RwLock::new(()));
    let client = provider(&root, OpenAiApiMode::ChatCompletions).with_managed_retry_guard({
        let lock = lock.clone();
        move || {
            let lock = lock.clone();
            async move { Ok(Box::new(lock.read_owned().await) as Box<dyn Send + Sync>) }
        }
    });
    let upstream = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        read_request(&mut socket).await;
        socket
            .write_all(b"HTTP/1.1 503 Busy\r\ncontent-length: 0\r\nconnection: close\r\n\r\n")
            .await
            .unwrap();
        drop(socket);
        let (mut socket, _) = timeout(DEADLINE, listener.accept()).await.unwrap().unwrap();
        read_request(&mut socket).await;
        let _can_update_catalog = lock.try_write().expect("retry permit outlived dispatch");
        let body = sse(&[json!({"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]})]);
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
    });
    let events = timeout(DEADLINE, collect(&client)).await.unwrap().unwrap();
    upstream.await.unwrap();
    assert!(matches!(events.as_slice(), [LlmEvent::TextDelta(text), LlmEvent::Done { .. }] if text == "ok"));
}
