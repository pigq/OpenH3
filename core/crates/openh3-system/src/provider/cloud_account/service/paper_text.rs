//! Non-streaming, tool-free text for the desktop PaperBanana worker.
//! The interactive chat transport can retry before the first stream frame.
//! Use the same grant-bound, single-dispatch transport as paid images instead.
use super::*;
use serde_json::Value;

impl CloudAccountService {
    /// Only return selectable, public text metadata for the original media grant.
    pub async fn paper_models(&self, owner: &str, binding: &str) -> Result<Vec<CloudAccountModel>> {
        let grant = self.media_grant(owner, binding).await?;
        let mut models = self.models(owner).await?.models;
        self.check_generation(owner, grant.generation).await?;
        models.retain(|model| model.selection_unavailable_reason.is_none());
        for model in &models {
            let metadata = serde_json::to_string(model).map_err(|_| Error::Protocol)?;
            if contains_grant_secret(&metadata, &grant) {
                return Err(Error::Protocol);
            }
        }
        Ok(models)
    }

    /// The paper worker explicitly requests 8K, capped by legacy gateways.
    pub fn paper_output_limit(model: &CloudAccountModel) -> u64 {
        const WORKER_OUTPUT: u64 = 8192;
        model.max_output_tokens.unwrap_or(WORKER_OUTPUT).min(WORKER_OUTPUT)
    }

    /// Models and limits are selected by Core from paper_models, never by the worker.
    pub async fn paper_text(
        &self,
        owner: &str,
        binding: &str,
        model: &CloudAccountModel,
        system: &str,
        prompt: &str,
    ) -> Result<String> {
        if system.len() > 32768
            || prompt.trim().is_empty()
            || prompt.len() > 256 * 1024
            || model.selection_unavailable_reason.is_some()
            || model.max_output_tokens == Some(0)
        {
            return Err(Error::Input);
        }
        let grant = self.media_grant(owner, binding).await?;
        self.authorize_model(owner, &grant.provider_id, &model.model_id, &model.protocol)
            .await?;
        let limit = Self::paper_output_limit(model);
        let (path, body) = match model.protocol.as_str() {
            "ChatCompletions" => (
                "v1/chat/completions",
                json!({
                    "model":model.model_id, "stream":false, "max_completion_tokens":limit,
                    "messages":[{"role":"system","content":system},{"role":"user","content":prompt}]
                }),
            ),
            "Responses" => (
                "v1/responses",
                json!({
                    "model":model.model_id, "stream":false, "store":false, "max_output_tokens":limit,
                    "instructions":system, "input":prompt
                }),
            ),
            _ => return Err(Error::Policy),
        };
        let bytes = self.infer(&grant, path, MediaRequest::Json(&body), 2 * MIB).await?;
        let response: Value = serde_json::from_slice(&bytes).map_err(|_| Error::Protocol)?;
        let text = extract_text(&response, &model.protocol).ok_or(Error::Protocol)?;
        if text.trim().is_empty() || text.len() > 256 * 1024 || contains_grant_secret(&text, &grant) {
            return Err(Error::Protocol);
        }
        self.check_generation(owner, grant.generation).await?;
        Ok(text)
    }
}

fn extract_text(response: &Value, protocol: &str) -> Option<String> {
    if !response["error"].is_null() {
        return None;
    }
    if protocol == "ChatCompletions" {
        let [choice] = response["choices"].as_array()?.as_slice() else {
            return None;
        };
        return (choice["finish_reason"] == "stop" && choice["message"]["tool_calls"].is_null())
            .then(|| choice["message"]["content"].as_str().map(str::to_owned))?;
    }
    if response["status"] != "completed" {
        return None;
    }
    let mut text = String::new();
    for item in response["output"].as_array()? {
        match item["type"].as_str()? {
            "reasoning" => continue,
            "message" if item["role"] == "assistant" => {
                for part in item["content"].as_array()? {
                    if part["type"] != "output_text" {
                        return None;
                    }
                    text.push_str(part["text"].as_str()?);
                }
            }
            _ => return None,
        }
    }
    Some(text)
}
