//! A local provider exercises the native attachment → tool → text-only response path.
use std::{
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::{Json, Router, routing::post};
use openh3_ai_agent::{
    AgentStreamEvent, IAgentTask,
    manager::aionrs::AionrsAgentManager,
    types::{AionrsResolvedConfig, SendMessageData},
};
use serde_json::{Value, json};

#[tokio::test]
async fn native_document_reader_returns_excel_sheets_in_one_read_without_uploading_the_file() {
    exercise_spreadsheet(false).await;
}

#[cfg(windows)]
#[tokio::test]
async fn transient_document_lock_needs_one_confirmation_and_one_model_tool_call() {
    exercise_spreadsheet(true).await;
}

async fn exercise_spreadsheet(simulate_lock: bool) {
    let root = tempfile::tempdir().unwrap();
    let workspace = root.path().join("workspace");
    std::fs::create_dir(&workspace).unwrap();
    if simulate_lock {
        std::fs::write(workspace.join(".aionrs.toml"), "[tools]\nallow_list = []\n").unwrap();
    }
    let path = root.path().join("报价.xlsx");
    let mut book = rust_xlsxwriter::Workbook::new();
    let data = book.add_worksheet().set_name("数据").unwrap();
    data.write_string(0, 0, "Coffee").unwrap();
    data.write_number(1, 1, 75).unwrap();
    data.write_formula(2, 2, "=B2*2").unwrap();
    data.write_string(1_048_575, 16_383, "Last").unwrap();
    book.add_worksheet().set_name("空表").unwrap();
    book.save(&path).unwrap();
    let original = std::fs::read(&path).unwrap();
    let requests = Arc::new(Mutex::new(Vec::<Value>::new()));
    let app = Router::new().route(
        "/v1/chat/completions",
        post({
            let requests = requests.clone();
            let arguments = json!({"file_path":path}).to_string();
            move |Json(body): Json<Value>| {
                let mut requests = requests.lock().unwrap();
                requests.push(body);
                let first = requests.len() == 1;
                let delta = if first {
                    json!({"tool_calls":[{"index":0,"id":"read","type":"function",
                    "function":{"name":"ReadDocument","arguments":arguments}}]})
                } else {
                    json!({"content":"OK"})
                };
                let finish = if first { "tool_calls" } else { "stop" };
                async move {
                    (
                        [("content-type", "text/event-stream")],
                        format!(
                            "data: {}\n\ndata: {}\n\ndata: [DONE]\n\n",
                            json!({"choices":[{"delta":delta,"finish_reason":null}]}),
                            json!({"choices":[{"delta":{},"finish_reason":finish}]})
                        ),
                    )
                }
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let config = AionrsResolvedConfig {
        thought_level: None,
        provider: "openai".into(),
        api_key: "local-fixture".into(),
        model: "fixture".into(),
        base_url: Some(format!("http://{addr}/v1")),
        system_prompt: None,
        max_tokens: None,
        max_turns: Some(3),
        max_tool_call_malformed_turns: None,
        max_tool_call_failure_turns: None,
        compat_overrides: Default::default(),
        session_directory: root.path().join("sessions"),
        session_mode: Some("default".into()),
        skills: vec![],
        extra_mcp_servers: Default::default(),
        bedrock_config: None,
        runtime_env: vec![],
        prompt_dump_dir: None,
    };
    let agent = AionrsAgentManager::new(
        "workbook".into(),
        workspace.to_string_lossy().into_owned(),
        config,
        None,
    )
    .await
    .unwrap();
    let message = SendMessageData {
        msg_id: "workbook".into(),
        content: "Read the quote".into(),
        turn_id: None,
        raw_command_input: None,
        files: vec![path.to_string_lossy().into_owned()],
        inject_skills: vec![],
    };
    let mut events = agent.subscribe();
    let turn = agent.send_message(message);
    tokio::pin!(turn);
    let mut approvals = 0;
    tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            tokio::select! {
                result = &mut turn => {result.unwrap();break;}
                event = events.recv() => if let AgentStreamEvent::AcpPermission(permission)=event.unwrap() {
                    approvals+=1;
                    assert!(simulate_lock && approvals==1, "unexpected or duplicate permission");
                    let card=permission.as_confirmation().unwrap();
                    // Hold the file exactly when the native read is approved,
                    // simulating a short exclusive lock while Office saves it.
                    #[cfg(windows)]
                    let lock={
                        use std::os::windows::fs::OpenOptionsExt;
                        let handle=std::fs::OpenOptions::new().read(true).share_mode(0).open(&path).unwrap();
                        assert_eq!(std::fs::File::open(&path).unwrap_err().raw_os_error(),Some(32));
                        handle
                    };
                    agent.confirm_and_wait("workbook",&card.call_id,
                        json!({"value":"proceed_once","confirmation_id":card.id})).await.unwrap();
                    #[cfg(windows)]
                    tokio::spawn(async move {
                        tokio::time::sleep(Duration::from_millis(40)).await;
                        drop(lock);
                    });
                }
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(approvals, usize::from(simulate_lock));
    server.abort();
    assert_eq!(std::fs::read(path).unwrap(), original);
    let requests = requests.lock().unwrap();
    assert_eq!(requests.len(), 2);
    assert_eq!(
        requests[1]["messages"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|m| m["role"] == "tool")
            .count(),
        1
    );
    assert!(
        requests[0]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["function"]["name"] == "ReadDocument")
    );
    let text = requests[1]["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|message| message["role"] == "tool")
        .unwrap()["content"]
        .as_str()
        .unwrap();
    assert!(
        text.contains("数据") && text.contains("空表") && text.contains("empty"),
        "{text}"
    );
    for value in ["A1=Coffee", "B2=75", "B2*2", "cached=0", "XFD1048576=Last"] {
        assert!(text.contains(value), "{text}");
    }
    assert!(!text.contains("base64") && text.len() < 1000);
}
