use super::*;
use futures_util::FutureExt;
use tokio::sync::broadcast::Receiver;

fn fixture() -> (Arc<Questions>, QuestionTurn, Receiver<AgentStreamEvent>) {
    let (tx, rx) = broadcast::channel(32);
    let questions = Questions::new("desktop-conversation".into(), tx);
    let guard = questions.start_turn();
    (questions, guard, rx)
}

fn answer(question: &str, label: &str) -> AskQuestionAnswer {
    AskQuestionAnswer {
        question: question.into(),
        labels: vec![label.into()],
    }
}

fn tool_event(rx: &mut Receiver<AgentStreamEvent>, status: ToolCallStatus) -> ToolCallEventData {
    let AgentStreamEvent::ToolCall(event) = rx.try_recv().unwrap() else {
        panic!("Expected a question history event");
    };
    assert_eq!(event.name, "AskUser");
    assert_eq!(event.status, status);
    assert!(event.call_id.starts_with("ask_"));
    assert_eq!(event.input.as_ref(), Some(&event.args));
    assert!(event.parent_call_id.is_none());
    event
}

fn card_event(rx: &mut Receiver<AgentStreamEvent>) -> Value {
    let tool = tool_event(rx, ToolCallStatus::Running);
    assert!(tool.output.is_none());
    let AgentStreamEvent::Ask(card) = rx.try_recv().unwrap() else {
        panic!("Expected a live question card");
    };
    assert_eq!(card["session_id"], "desktop-conversation");
    assert_eq!(card["request_id"], tool.call_id);
    assert_eq!(tool.args, json!({"questions":card["questions"]}));
    card
}

async fn ask(q: &Arc<Questions>, questions: Value, wait: bool) -> Value {
    let result = q.tool().execute(json!({"questions":questions, "wait":wait})).await;
    assert!(!result.is_error, "{}", result.content);
    serde_json::from_str(&result.content).unwrap()
}

#[tokio::test]
async fn live_recovery_and_history_agree_and_reply_is_delivered_once_in_question_order() {
    let (q, _guard, mut rx) = fixture();
    let tool = q.tool();
    assert_eq!(tool.name(), "AskUser");
    assert_eq!(tool.category(), ToolCategory::Info);
    assert!(tool.is_concurrency_safe(&Value::Null));
    let prompts = json!([{"question":" Which? ", "options":[" Red ", "Blue"]}, {"question":"备注?"}]);
    assert_eq!(
        ask(&q, prompts.clone(), false).await,
        json!({"status":"pending", "wait":false})
    );
    let card = card_event(&mut rx);
    let id = card["request_id"].as_str().unwrap();
    assert_eq!(
        card["questions"],
        json!([
            {"question":"Which?", "options":[{"label":"Red"},{"label":"Blue"}], "multiSelect":false},
            {"question":"备注?", "options":[], "multiSelect":false}
        ])
    );
    let recovered = q.confirmations();
    assert_eq!(recovered.len(), 1);
    assert_eq!(recovered[0].id, id);
    assert_eq!(recovered[0].call_id, id);
    assert_eq!(recovered[0].questions.as_ref(), Some(&card["questions"]));
    assert!(recovered[0].action.is_none());
    assert!(recovered[0].options.is_empty());
    assert!(q.is_pending(id));
    assert_eq!(q.take_input(false).await, None);

    // Repeating the same request switches to waiting without duplicating it.
    assert_eq!(ask(&q, prompts, false).await, json!({"status":"pending","wait":true}));
    assert!(rx.try_recv().is_err());
    let mut blocked = q.take_input(false);
    assert!(blocked.as_mut().now_or_never().is_none());
    let free_text = "First line\n\"quoted\" 💡";
    q.answer_ask(id, Some(vec![answer("备注?", free_text), answer("Which?", "Blue")]))
        .unwrap();
    let completed = tool_event(&mut rx, ToolCallStatus::Completed);
    assert_eq!(completed.call_id, id);
    let input = blocked.await.unwrap();
    assert_eq!(completed.output.as_deref(), Some(input.as_str()));
    assert_eq!(
        serde_json::from_str::<Value>(&input).unwrap(),
        json!({
            "source":"AskUser", "responses":[
                {"question":"Which?", "answer":"Blue"}, {"question":"备注?", "answer":free_text}
            ]
        })
    );
    assert!(q.confirmations().is_empty());
    assert!(matches!(q.answer_ask(id, None), Err(AgentError::Conflict(_))));
    assert!(rx.try_recv().is_err());
    assert_eq!(q.take_input(true).await, None);
}

#[tokio::test]
async fn finishing_waits_for_async_questions_and_decline_is_explicit() {
    let (q, _guard, mut rx) = fixture();
    ask(&q, json!([{"question":"Source?"},{"question":"Target?"}]), false).await;
    let card = card_event(&mut rx);
    assert_eq!(q.take_input(false).await, None);
    let mut blocked = q.take_input(true);
    assert!(blocked.as_mut().now_or_never().is_none());
    q.answer_ask(card["request_id"].as_str().unwrap(), None).unwrap();
    let canceled = tool_event(&mut rx, ToolCallStatus::Canceled);
    let input = blocked.await.unwrap();
    assert_eq!(canceled.output.as_deref(), Some(input.as_str()));
    assert_eq!(
        serde_json::from_str::<Value>(&input).unwrap(),
        json!({
            "source":"AskUser", "responses":[
                {"question":"Source?", "declined":true}, {"question":"Target?", "declined":true}
            ]
        })
    );
    assert_eq!(q.take_input(false).await, None);
}

#[tokio::test]
async fn overlapping_groups_and_early_answers_share_one_input_without_stale_wakes() {
    let (q, _guard, mut rx) = fixture();
    ask(&q, json!([{"question":"A"}]), false).await;
    let first = card_event(&mut rx);
    ask(&q, json!([{"question":"A"},{"question":"B"}]), false).await;
    let second = card_event(&mut rx);
    assert_eq!(
        second["questions"],
        json!([{"question":"B","options":[],"multiSelect":false}])
    );
    assert_eq!(q.confirmations().len(), 2);
    q.answer_ask(first["request_id"].as_str().unwrap(), Some(vec![answer("A", "red")]))
        .unwrap();
    q.answer_ask(second["request_id"].as_str().unwrap(), None).unwrap();
    tool_event(&mut rx, ToolCallStatus::Completed);
    tool_event(&mut rx, ToolCallStatus::Canceled);
    assert_eq!(
        ask(&q, json!([{"question":"A"}]), false).await["status"],
        "reply_queued"
    );
    assert!(rx.try_recv().is_err());
    let input = q.take_input(false).await.unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&input).unwrap()["responses"],
        json!([
            {"question":"A", "answer":"red"}, {"question":"B", "declined":true}
        ])
    );

    ask(&q, json!([{"question":"A"},{"question":"B"},{"question":"C"}]), false).await;
    let third = card_event(&mut rx);
    assert_eq!(
        third["questions"],
        json!([{"question":"C","options":[],"multiSelect":false}])
    );
    ask(&q, json!([]), true).await;
    assert!(rx.try_recv().is_err());
    let mut blocked = q.take_input(false);
    assert!(blocked.as_mut().now_or_never().is_none());
    q.answer_ask(third["request_id"].as_str().unwrap(), Some(vec![answer("C", "blue")]))
        .unwrap();
    let input = blocked.await.unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&input).unwrap()["responses"],
        json!([{"question":"C","answer":"blue"}])
    );
}

#[tokio::test]
async fn explicit_wait_and_finish_hold_early_replies_until_all_open_groups_resolve() {
    for finishing in [false, true] {
        let (q, _guard, mut rx) = fixture();
        for prompt in ["A", "B", "C"] {
            ask(&q, json!([{"question":prompt}]), false).await;
            card_event(&mut rx);
        }
        let cards = q.confirmations();
        q.answer_ask(&cards[0].call_id, Some(vec![answer("A", "first")]))
            .unwrap();
        if !finishing {
            ask(&q, json!([]), true).await;
        }
        let mut blocked = q.take_input(finishing);
        assert!(blocked.as_mut().now_or_never().is_none());
        q.answer_ask(&cards[1].call_id, None).unwrap();
        assert!(blocked.as_mut().now_or_never().is_none());
        q.answer_ask(&cards[2].call_id, Some(vec![answer("C", "last")]))
            .unwrap();
        let input = blocked.await.unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&input).unwrap()["responses"],
            json!([
                {"question":"A","answer":"first"}, {"question":"B","declined":true}, {"question":"C","answer":"last"}
            ])
        );
        assert_eq!(q.take_input(true).await, None);
    }
}

#[tokio::test]
async fn async_delivery_includes_ready_groups_without_holding_independent_work() {
    let (q, _guard, mut rx) = fixture();
    ask(&q, json!([{"question":"A"}]), false).await;
    let first = card_event(&mut rx);
    ask(&q, json!([{"question":"B"}]), false).await;
    let second = card_event(&mut rx);
    q.answer_ask(first["request_id"].as_str().unwrap(), Some(vec![answer("A", "ready")]))
        .unwrap();
    let input = q.take_input(false).await.unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&input).unwrap()["responses"],
        json!([{"question":"A","answer":"ready"}])
    );
    assert_eq!(q.take_input(false).await, None);
    assert!(q.is_pending(second["request_id"].as_str().unwrap()));
    UserInput::cancel_pending(q.as_ref());
    assert!(q.confirmations().is_empty());
    assert_eq!(q.take_input(true).await, None);
}

#[tokio::test]
async fn malformed_or_misrouted_answers_leave_the_entire_card_retryable() {
    let (q, _guard, mut rx) = fixture();
    let (other, _other_guard, mut other_rx) = fixture();
    ask(&q, json!([{"question":"A"},{"question":"B"}]), true).await;
    ask(&other, json!([{"question":"A"},{"question":"B"}]), true).await;
    let card = card_event(&mut rx);
    let other_card = card_event(&mut other_rx);
    let id = card["request_id"].as_str().unwrap();
    assert!(matches!(other.answer_ask(id, None), Err(AgentError::Conflict(_))));
    assert!(other.is_pending(other_card["request_id"].as_str().unwrap()));
    assert!(matches!(
        q.answer_ask("write-approval-id", None),
        Err(AgentError::Conflict(_))
    ));
    for invalid in [
        vec![],
        vec![answer("A", "a")],
        vec![answer("A", "a"), answer("A", "b")],
        vec![answer("A", "a"), answer("B ", "b")],
        vec![answer("A", "a"), answer("B", "b"), answer("C", "c")],
        vec![answer("A", "a"), answer("B", "  ")],
        vec![answer("A", "a"), answer("B", &"字".repeat(MAX_ANSWER + 1))],
        vec![
            answer("A", "a"),
            AskQuestionAnswer {
                question: "B".into(),
                labels: vec![],
            },
        ],
        vec![
            answer("A", "a"),
            AskQuestionAnswer {
                question: "B".into(),
                labels: vec!["b".into(), "c".into()],
            },
        ],
    ] {
        assert!(matches!(
            q.answer_ask(id, Some(invalid)),
            Err(AgentError::BadRequest(_))
        ));
        assert!(q.is_pending(id));
        assert!(rx.try_recv().is_err());
    }
    // Even text shaped like an approval can only become a human answer.
    q.answer_ask(id, Some(vec![answer("A", "proceed_always"), answer("B", "allow")]))
        .unwrap();
    let input = q.take_input(false).await.unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&input).unwrap()["responses"][0]["answer"],
        "proceed_always"
    );
    tool_event(&mut rx, ToolCallStatus::Completed);
    assert!(rx.try_recv().is_err());
}

#[tokio::test]
async fn changed_choices_or_excessive_outstanding_prompts_never_replace_an_open_card() {
    let (q, _guard, mut rx) = fixture();
    ask(&q, json!([{"question":"A", "options":["original"]}]), false).await;
    let original = card_event(&mut rx);
    let conflict = q
        .tool()
        .execute(json!({
            "questions":[{"question":"B"}, {"question":"A", "options":["different"]}], "wait":true
        }))
        .await;
    assert!(conflict.is_error);
    assert!(conflict.content.contains("different choices"));
    let more: Vec<_> = (0..MAX_QUESTIONS).map(|i| json!({"question":i.to_string()})).collect();
    let excess = q.tool().execute(json!({"questions":more, "wait":true})).await;
    assert!(excess.is_error);
    assert!(excess.content.contains("Too many outstanding questions"));
    assert!(rx.try_recv().is_err());
    let cards = q.confirmations();
    assert_eq!(cards.len(), 1);
    assert_eq!(cards[0].questions.as_ref(), Some(&original["questions"]));
    assert_eq!(q.take_input(false).await, None);
}

#[tokio::test]
async fn pending_question_survives_a_stream_disconnect_until_an_explicit_reply() {
    let (q, _guard, rx) = fixture();
    drop(rx);
    ask(&q, json!([{"question":"Format?"}]), true).await;
    let card = q.confirmations().pop().unwrap();
    let mut reconnected = q.events.subscribe();
    q.answer_ask(&card.call_id, Some(vec![answer("Format?", "PDF")]))
        .unwrap();
    let completed = tool_event(&mut reconnected, ToolCallStatus::Completed);
    assert_eq!(completed.call_id, card.call_id);
    assert_eq!(completed.output, q.take_input(false).await);
    assert!(q.confirmations().is_empty());
}

#[tokio::test]
async fn two_clients_cannot_resolve_the_same_question_twice() {
    let (q, _guard, mut rx) = fixture();
    ask(&q, json!([{"question":"Which?"}]), true).await;
    let card = card_event(&mut rx);
    let id = card["request_id"].as_str().unwrap();
    let barrier = std::sync::Barrier::new(2);
    let submit = |value: &str| {
        barrier.wait();
        q.answer_ask(id, Some(vec![answer("Which?", value)]))
    };
    let winner = std::thread::scope(|scope| {
        let first = scope.spawn(|| submit("first"));
        let second = submit("second");
        match (first.join().unwrap(), second) {
            (Ok(()), Err(AgentError::Conflict(_))) => "first",
            (Err(AgentError::Conflict(_)), Ok(())) => "second",
            _ => panic!("Expected one accepted reply and one stale request"),
        }
    });
    let history = tool_event(&mut rx, ToolCallStatus::Completed);
    let input = q.take_input(false).await.unwrap();
    assert_eq!(history.output.as_deref(), Some(input.as_str()));
    assert_eq!(
        serde_json::from_str::<Value>(&input).unwrap()["responses"],
        json!([{"question":"Which?","answer":winner}])
    );
    assert!(rx.try_recv().is_err());
    assert_eq!(q.take_input(true).await, None);
}

#[tokio::test]
async fn stop_invalidates_waiters_queued_replies_and_cards_before_the_next_turn() {
    let (q, guard, mut rx) = fixture();
    ask(&q, json!([{"question":"Old"}]), true).await;
    let card = card_event(&mut rx);
    let id = card["request_id"].as_str().unwrap();
    let mut blocked = q.take_input(false);
    assert!(blocked.as_mut().now_or_never().is_none());
    q.cancel_pending();
    assert!(q.confirmations().is_empty());
    assert!(matches!(q.answer_ask(id, None), Err(AgentError::Conflict(_))));
    let closed = tool_event(&mut rx, ToolCallStatus::Canceled);
    assert_eq!(closed.call_id, id);
    assert!(closed.output.is_none());
    assert_eq!(q.take_input(true).await, None);
    let late = q
        .tool()
        .execute(json!({"questions":[{"question":"Late"}],"wait":true}))
        .await;
    assert_eq!(late.content, "No active interactive turn.");
    assert!(late.is_error);

    let next = q.start_turn();
    ask(&q, json!([{"question":"Old"}]), false).await;
    let current = card_event(&mut rx);
    let current_id = current["request_id"].as_str().unwrap();
    assert_ne!(current_id, id);
    drop(guard);
    assert_eq!(blocked.await, None);
    assert!(q.is_pending(current_id));
    assert!(matches!(q.answer_ask(id, None), Err(AgentError::Conflict(_))));
    q.answer_ask(current_id, Some(vec![answer("Old", "reply before stop")]))
        .unwrap();
    tool_event(&mut rx, ToolCallStatus::Completed);
    q.cancel_pending();
    drop(next);
    let _new = q.start_turn();
    assert_eq!(q.take_input(false).await, None);
    assert!(rx.try_recv().is_err());
}

#[tokio::test]
async fn interrupted_turn_drains_an_accepted_reply_and_closes_unanswered_cards() {
    let (q, guard, mut rx) = fixture();
    ask(&q, json!([{"question":"A"}]), false).await;
    let first = card_event(&mut rx);
    ask(&q, json!([{"question":"B"}]), false).await;
    let second = card_event(&mut rx);
    q.answer_ask(first["request_id"].as_str().unwrap(), Some(vec![answer("A", "yes")]))
        .unwrap();
    tool_event(&mut rx, ToolCallStatus::Completed);
    let ready = q.finish_interrupted().expect("already accepted");
    assert_eq!(
        serde_json::from_str::<Value>(&ready).unwrap()["responses"],
        json!([{"question":"A","answer":"yes"}])
    );
    assert_eq!(
        tool_event(&mut rx, ToolCallStatus::Canceled).call_id,
        second["request_id"]
    );
    assert!(q.finish_interrupted().is_none());
    assert!(q.confirmations().is_empty());
    assert!(q.answer_ask(second["request_id"].as_str().unwrap(), None).is_err());
    drop(guard);
    assert!(rx.try_recv().is_err());
}

#[tokio::test]
async fn dropping_turn_closes_only_outstanding_questions() {
    let (q, guard, mut rx) = fixture();
    ask(&q, json!([{"question":"Unfinished"}]), false).await;
    let card = card_event(&mut rx);
    drop(guard);
    assert!(q.confirmations().is_empty());
    assert_eq!(
        tool_event(&mut rx, ToolCallStatus::Canceled).call_id,
        card["request_id"]
    );
    assert!(rx.try_recv().is_err());
}

#[tokio::test]
async fn invalid_tool_input_never_posts_a_partial_card_or_waits_for_nothing() {
    let (q, _guard, mut rx) = fixture();
    for input in [
        json!({}),
        json!([[{"question":"A"}],true]),
        json!({"questions":[["A"]],"wait":true}),
        json!({"questions":[{"question":"A"}]}),
        json!({"questions":[],"wait":false}),
        json!({"questions":[],"wait":true}),
        json!({"questions":[{"question":"A"}],"wait":"true"}),
        json!({"questions":[{"question":"A"}],"wait":true,"allow":true}),
        json!({"questions":[{"question":"A","action":"Write"}],"wait":true}),
        json!({"questions":[{"question":"A"},{"question":" "}],"wait":true}),
        json!({"questions":[{"question":"A"},{"question":" A "}],"wait":true}),
        json!({"questions":[{"question":"é".repeat(MAX_QUESTION+1)}],"wait":true}),
        json!({"questions":[{"question":"A","options":["first"," first "]}],"wait":true}),
        json!({"questions":[{"question":"A","options":[" "]}],"wait":true}),
        json!({"questions":[{"question":"A","options":["a".repeat(MAX_OPTION + 1)]}],"wait":true}),
        json!({"questions":[{"question":"A","options": [1]}],"wait":true}),
        json!({"questions":[{"question":"A","options": vec!["x";MAX_OPTIONS+1]}],"wait":true}),
        json!({"questions":vec![json!({"question":"A"});MAX_QUESTIONS+1],"wait":true}),
    ] {
        let result = q.tool().execute(input).await;
        assert!(result.is_error, "{}", result.content);
        assert!(!result.content.is_empty());
        assert_eq!(q.take_input(true).await, None);
        assert!(q.confirmations().is_empty());
        assert!(rx.try_recv().is_err());
    }
}
