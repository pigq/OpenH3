use aion_types::llm::LlmEvent;
use serde_json::{Value, json};

use crate::openai_responses;
use crate::projector::valid_video_call;

pub(super) fn is_call(item: &Value) -> bool {
    matches!(
        item["type"].as_str(),
        Some("function_call" | "video_metadata_call" | "video_read_call")
    )
}

pub(super) fn is_tool_event(event: &LlmEvent) -> bool {
    matches!(event, LlmEvent::ToolUse { .. })
        || matches!(event, LlmEvent::ProviderItem { provider, item }
            if provider == openai_responses::PROVIDER_ITEM_OWNER && is_call(item))
}

pub(super) struct Responses {
    state: openai_responses::StreamState,
    calls: Vec<Call>,
    saw_incomplete_call: bool,
    // Includes whitespace and refusal text, exactly as delivered to the consumer.
    streamed_text: String,
}

/// A function may occur as deltas, as a finished output item, and again in
/// the terminal snapshot. All three must describe the same call.
#[derive(Default)]
struct Call {
    index: Option<u64>,
    item_id: Option<String>,
    item: Option<Value>,
    arguments: String,
    finished: bool,
}

impl Responses {
    pub(super) fn new() -> Self {
        let mut state = openai_responses::StreamState::new();
        state.managed = true;
        Self {
            state,
            calls: Vec::new(),
            saw_incomplete_call: false,
            streamed_text: String::new(),
        }
    }

    pub(super) fn parse(&mut self, mut event: Value) -> Result<Vec<LlmEvent>, &'static str> {
        let index = event["output_index"].as_u64();
        let kind = event["type"].as_str().ok_or("invalid")?;
        match kind {
            "response.output_item.added" | "response.output_item.done" if is_call(&event["item"]) => {
                let done = kind == "response.output_item.done";
                if done && event["item"]["status"] == "incomplete" {
                    // The terminal frame supplies the reason and usage. Never
                    // let a later completed snapshot turn this into a live call.
                    self.saw_incomplete_call = true;
                } else {
                    self.observe_item(index, &event["item"], done)?;
                }
                return Ok(Vec::new());
            }
            "response.function_call_arguments.delta" | "response.function_call_arguments.done" => {
                let call = self.call(index, event["item_id"].as_str(), None)?;
                if call.item.as_ref().is_some_and(|item| item["type"] != "function_call") {
                    return Err("invalid");
                }
                if kind.ends_with(".delta") {
                    if call.finished {
                        return Err("invalid");
                    }
                    call.arguments.push_str(event["delta"].as_str().ok_or("invalid")?);
                } else {
                    call.finish(event["arguments"].as_str().ok_or("invalid")?)?;
                }
                return Ok(Vec::new());
            }
            "response.completed" | "response.incomplete" => return self.complete(&mut event),
            "response.output_text.delta" | "response.refusal.delta" => {
                self.streamed_text.push_str(event["delta"].as_str().ok_or("invalid")?);
            }
            _ => {}
        }
        Ok(openai_responses::parse_sse_value(&event, &mut self.state))
    }

    fn call(&mut self, index: Option<u64>, id: Option<&str>, call_id: Option<&str>) -> Result<&mut Call, &'static str> {
        if index.is_none() && id.is_none() && call_id.is_none() {
            return Err("invalid");
        }
        let mut matches = self.calls.iter().enumerate().filter(|(_, call)| {
            (index.is_some() && call.index == index)
                || (id.is_some() && call.item_id.as_deref() == id)
                || (call_id.is_some() && call.item.as_ref().and_then(|item| item["call_id"].as_str()) == call_id)
        });
        let position = match matches.next() {
            Some((pos, _)) if matches.next().is_none() => pos,
            Some(_) => return Err("invalid"),
            None => {
                self.calls.push(Call::default());
                self.calls.len() - 1
            }
        };
        let call = &mut self.calls[position];
        if index.zip(call.index).is_some_and(|(a, b)| a != b)
            || id.zip(call.item_id.as_deref()).is_some_and(|(a, b)| a != b)
        {
            return Err("invalid");
        }
        call.index = call.index.or(index);
        if call.item_id.is_none() {
            call.item_id = id.map(str::to_owned);
        }
        Ok(call)
    }

    fn observe_item(&mut self, index: Option<u64>, item: &Value, done: bool) -> Result<(), &'static str> {
        let call = self.call(index, item["id"].as_str(), item["call_id"].as_str())?;
        if let Some(previous) = &call.item
            && (!done
                || previous["type"] != item["type"]
                || ["name", "call_id", "video_id"].into_iter().any(|field| {
                    previous[field].as_str().is_some_and(|s| !s.is_empty()) && previous[field] != item[field]
                }))
        {
            return Err("invalid");
        }
        if item["type"] != "function_call" {
            // A video request has no function argument deltas. Its completed
            // item and final snapshot must agree before the host may read it.
            if !call.arguments.is_empty()
                || (done && !valid_video_call(item))
                || (call.finished && call.item.as_ref() != Some(item))
            {
                return Err("invalid");
            }
            call.finished = done;
        } else if done {
            if !item["status"].is_null() && item["status"] != "completed" {
                return Err("interrupted");
            }
            if !openai_responses::valid_completed_function(item) {
                return Err("invalid");
            }
            call.finish(item["arguments"].as_str().ok_or("invalid")?)?;
        } else if !item["status"].is_null() && item["status"] != "in_progress" && item["status"] != "completed" {
            return Err("invalid");
        } else if let Some(prefix) = item["arguments"].as_str().filter(|args| !args.is_empty()) {
            call.arguments.push_str(prefix);
        }
        call.item = Some(item.clone());
        Ok(())
    }

    fn complete(&mut self, event: &mut Value) -> Result<Vec<LlmEvent>, &'static str> {
        let incomplete = event["type"] == "response.incomplete";
        let response = if event.get("response").is_some() {
            &mut event["response"]
        } else {
            &mut *event
        };
        let status = if incomplete { "incomplete" } else { "completed" };
        if !response.is_object() || (!response["status"].is_null() && response["status"] != status) {
            return Err("invalid");
        }
        if incomplete {
            if response["incomplete_details"]["reason"] != "max_output_tokens" {
                return Err("interrupted");
            }
            // A cap invalidates the whole set, including any finished calls.
            // Reconcile visible text normally and strip snapshot calls below.
            self.calls.clear();
        } else if self.saw_incomplete_call {
            return Err("interrupted");
        }
        if response["output"].is_null() {
            response["output"] = json!([]);
        }
        let output = response["output"].as_array_mut().ok_or("invalid")?;
        let mut events = Vec::new();
        let mut snapshot = String::new();
        for (index, item) in output.iter().enumerate() {
            if !incomplete && is_call(item) {
                self.observe_item(Some(index as u64), item, true)?;
            } else if item["type"] == "message" && (item["role"].is_null() || item["role"] == "assistant") {
                for part in item["content"].as_array().into_iter().flatten() {
                    let value = match part["type"].as_str() {
                        Some("output_text") => part["text"].as_str(),
                        Some("refusal") => part["refusal"].as_str(),
                        _ => None,
                    };
                    if let Some(value) = value {
                        snapshot.push_str(value);
                    }
                }
            }
        }
        // Some gateways omit the final message snapshot entirely. When present,
        // it can finish a partial delta or add whole parts and messages. The
        // consumer is append-only, so a contradictory prefix cannot be repaired.
        if !snapshot.is_empty() {
            let suffix = snapshot.strip_prefix(&self.streamed_text).ok_or("invalid")?;
            if !suffix.is_empty() {
                events.push(LlmEvent::TextDelta(suffix.to_owned()));
            }
        }
        // Reuse the pinned parser for usage, provider metadata, function input
        // validation and stop reasons. Feed it one canonical item per call.
        output.retain(|item| !is_call(item));
        self.calls.sort_by_key(|call| call.index.unwrap_or(u64::MAX));
        let count = self.calls.len();
        // A client video continuation is submitted immediately. Ordinary tool
        // replies only exist after the host processes this turn.
        let functions = self
            .calls
            .iter()
            .filter(|call| call.item.as_ref().is_some_and(|item| item["type"] == "function_call"))
            .count();
        if functions != 0 && functions != count {
            return Err("invalid");
        }
        for call in self.calls.drain(..) {
            if !call.finished {
                return Err("interrupted");
            }
            let mut item = call.item.ok_or("invalid")?;
            if item["type"] == "function_call" {
                item["arguments"] = Value::String(call.arguments);
                if item["status"] == "in_progress" {
                    item["status"] = json!("completed");
                }
            }
            output.push(item);
        }
        events.extend(openai_responses::parse_sse_value(event, &mut self.state));
        if events.iter().filter(|e| is_tool_event(e)).count() != count {
            return Err("invalid");
        }
        Ok(events)
    }
}

impl Call {
    fn finish(&mut self, args: &str) -> Result<(), &'static str> {
        // An empty terminal argument string is not the JSON object "{}".
        // A later snapshot must not turn it into an executable call.
        if args.is_empty() {
            return Err("invalid");
        }
        if self.arguments != args {
            if !self.arguments.is_empty() {
                let previous: Value = serde_json::from_str(&self.arguments).map_err(|_| "invalid")?;
                if previous != serde_json::from_str::<Value>(args).map_err(|_| "invalid")? {
                    return Err("invalid");
                }
            }
            self.arguments.clear();
            self.arguments.push_str(args);
        }
        self.finished = true;
        Ok(())
    }
}
