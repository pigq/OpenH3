//! Select schemas once per user turn. This does not route or authorize execution.
use std::collections::{HashMap, HashSet};

use aion_config::config::McpServerConfig;
use aion_types::message::{ContentBlock, Message, Role};
use aion_types::tool::ToolDef;

use super::discovery::Discovery;

const SMALL_CATALOG: usize = 16;

#[derive(Clone, Copy, PartialEq)]
enum Group {
    Web,
    Team,
    Media,
    Browser,
    External,
}

#[derive(Default)]
pub(crate) struct Catalog {
    groups: HashMap<String, Group>,
    read_only: HashSet<String>,
    wanted: HashSet<String>,
    pub pinned: HashSet<String>,
    pub discovery: Option<Discovery>,
    last_shape: Vec<(String, bool)>,
    last_estimate: u64,
}

impl Catalog {
    pub fn register(&mut self, origins: &HashMap<String, (String, String)>) {
        self.last_shape.clear();
        self.last_estimate = 0;
        self.groups.clear();
        self.read_only.clear();
        for (display, (server, original)) in origins {
            let name = original
                .strip_prefix("openh3_")
                .or_else(|| original.strip_prefix("aionui_"));
            let group = match server.as_str() {
                "openh3-video-media" | "aionui-video-media" | "openh3-image-generation" | "aionui-image-generation" => {
                    if matches!(name, Some("web_search" | "web_fetch")) {
                        Group::Web
                    } else {
                        Group::Media
                    }
                }
                "openh3-browser" | "aionui-browser" => Group::Browser,
                "openh3-team" => Group::Team,
                _ => Group::External,
            };
            self.groups.insert(display.clone(), group);
            // Only known, read-only operations qualify. Never infer safety from
            // a third-party tool's name, description or returned text.
            if group == Group::Media
                && matches!(
                    name,
                    Some(
                        "comfy_profiles"
                            | "comfy_model_guide"
                            | "comfy_environment"
                            | "comfy_sources"
                            | "account_video_capabilities"
                            | "h3_runtime_status"
                            | "h3_queue_status"
                            | "h3_acceleration_status"
                    )
                )
            {
                self.read_only.insert(display.clone());
            }
        }
    }

    pub fn is_mcp(&self, name: &str) -> bool {
        self.groups.contains_key(name)
    }

    /// Schemas are immutable for this registry. Compare names in registry
    /// order rather than serializing every definition on every tool round.
    pub fn estimate(&mut self, tools: &[ToolDef]) -> u64 {
        if tools.len() != self.last_shape.len()
            || tools
                .iter()
                .zip(&self.last_shape)
                .any(|(tool, (name, deferred))| &tool.name != name || tool.deferred != *deferred)
        {
            self.last_estimate = crate::context_usage::estimate_tool_definitions_tokens(tools);
            self.last_shape = tools.iter().map(|t| (t.name.clone(), t.deferred)).collect();
        }
        self.last_estimate
    }

    pub fn broad(&self, aliases: usize) -> bool {
        self.groups.len().saturating_sub(aliases) > SMALL_CATALOG && self.discovery.is_some()
    }

    pub fn include(&self, name: &str) -> bool {
        match self.groups.get(name) {
            None | Some(Group::Web | Group::Team) => true,
            Some(Group::Media) if self.pinned.contains(name) => true,
            _ => self.wanted.contains(name),
        }
    }

    pub fn begin(&mut self, input: &[ContentBlock], history: &[Message]) {
        self.wanted.clear();
        let Some(search) = &self.discovery else {
            return;
        };
        search.reset();
        if self.groups.is_empty() {
            return;
        }
        let text = user_text(input);
        let mentions = |terms: &[&str]| terms.iter().any(|term| text.contains(term));
        let media = mentions(&[
            "生图",
            "出图",
            "生成图",
            "画一",
            "画个",
            "绘制",
            "海报",
            "视频",
            "剪辑",
            "动图",
            "做图",
            "修图",
            "创作设置",
            "工作流",
            "安装模型",
            "模型安装",
            "comfy",
            "video",
            "illustrat",
            "draw ",
            "poster",
            "animate",
            "animation",
            "image generation",
        ]) || (mentions(&[
            "生成", "制作", "设计", "创建", "做一", "创作", "create", "make", "generate", "design", "edit",
        ]) && mentions(&[
            "图",
            "照片",
            "封面",
            "壁纸",
            "image",
            "picture",
            "photo",
            "logo",
            "wallpaper",
        ]));
        let browser = mentions(&[
            "浏览器",
            "打开网页",
            "点击",
            "填写表单",
            "网页截图",
            "登录网站",
            "browser",
            "navigate",
            "open the page",
            "click",
            "screenshot",
            "fill the form",
        ]);
        for (name, group) in &self.groups {
            if (*group == Group::Media && media)
                || (*group == Group::Browser && browser)
                || text.contains(&name.to_lowercase())
            {
                self.wanted.insert(name.clone());
            }
        }
        let key = task_key(&text);
        if !key.is_empty() && !self.read_only.is_empty() {
            self.reuse_reads(&key, history);
        }
    }

    /// Only the names of successful reads from a finished, similar turn are
    /// reused. Their arguments, results and approval decisions are never copied.
    fn reuse_reads(&mut self, key: &str, history: &[Message]) {
        let recent = &history[history.len().saturating_sub(48)..];
        let mut end = recent.len();
        let mut count = 0;
        while end > 0 && count < 3 {
            let last = &recent[end - 1];
            let mut start = end - 1;
            while start > 0 && recent[start - 1].turn_id == last.turn_id {
                start -= 1;
            }
            let turn = &recent[start..end];
            end = start;
            if last.turn_id.is_none()
                || !matches!(last.role, Role::Assistant)
                || !last
                    .content
                    .iter()
                    .any(|b| matches!(b,ContentBlock::Text{text} if !text.trim().is_empty()))
                || last.content.iter().any(|b| matches!(b, ContentBlock::ToolUse { .. }))
                || !matches!(turn[0].role, Role::User)
                || task_key(&user_text(&turn[0].content)) != key
            {
                continue;
            }
            for pair in turn.windows(2).rev() {
                if !matches!(pair[0].role, Role::Assistant) || !matches!(pair[1].role, Role::User) {
                    continue;
                }
                for block in &pair[0].content {
                    let ContentBlock::ToolUse { name, id, input, .. } = block else {
                        continue;
                    };
                    // Profiles also supports registration, repair and revalidation.
                    // Only an explicit list operation is known to be a read.
                    if self.read_only.contains(name)
                        && (!name.ends_with("_comfy_profiles")
                            || input.get("action").and_then(|v| v.as_str()) == Some("list"))
                        && pair[1].content.iter().any(|result| {
                            matches!(result,
                            ContentBlock::ToolResult{tool_use_id,is_error:false,..} if tool_use_id==id)
                        })
                        && self.wanted.insert(name.clone())
                    {
                        count += 1;
                        if count == 3 {
                            return;
                        }
                    }
                }
            }
        }
    }
}

/// A creator task can span both media services. An automatically added
/// account default only needs the operations on that particular service.
pub(crate) fn media_pins(
    servers: &HashMap<String, McpServerConfig>,
    origins: &HashMap<String, (String, String)>,
) -> HashSet<String> {
    let media = |server: &str| {
        matches!(
            server,
            "openh3-video-media" | "aionui-video-media" | "openh3-image-generation" | "aionui-image-generation"
        )
    };
    let explicit = servers.iter().any(|(server, config)| {
        media(server)
            && config.env.as_ref().is_some_and(|env| {
                [
                    "OPENH3_CREATION_REQUEST_ID",
                    "AIONUI_CREATION_REQUEST_ID",
                    "OPENH3_CREATION_KIND",
                    "AIONUI_CREATION_KIND",
                ]
                .iter()
                .any(|key| env.get(*key).is_some_and(|v| !v.trim().is_empty()))
            })
    });
    origins
        .iter()
        .filter(|(_, (server, _))| {
            media(server)
                && (explicit
                    || servers.get(server).and_then(|c| c.env.as_ref()).is_some_and(|env| {
                        ["OPENH3_MEDIA_ACCOUNT_ONLY", "OPENH3_MEDIA_RECOVERY_ONLY"]
                            .iter()
                            .any(|key| env.get(*key).is_some_and(|v| v == "1"))
                    }))
        })
        .map(|(display, _)| display.clone())
        .collect()
}

fn user_text(input: &[ContentBlock]) -> String {
    let mut text = String::new();
    for block in input {
        if let ContentBlock::Text { text: part } = block {
            let len = (8192usize.saturating_sub(text.len())).min(part.len());
            text.push_str(&part[..part.floor_char_boundary(len)]);
            if len < part.len() {
                break;
            }
            text.push(' ');
        }
    }
    text.make_ascii_lowercase();
    text
}

fn task_key(text: &str) -> String {
    text.chars().filter(|c| c.is_alphanumeric()).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_successful_list_calls_seed_profile_hints_and_removed_tools_stay_removed() {
        let input = vec![ContentBlock::Text {
            text: "查看本地模型列表".into(),
        }];
        for name in ["openh3_comfy_profiles", "aionui_comfy_profiles"] {
            for action in ["register", "list", "revalidate", "adopt-repair", ""] {
                let mut catalog = Catalog {
                    discovery: Some(Discovery::default()),
                    ..Default::default()
                };
                let name = name.to_owned();
                catalog.register(&HashMap::from([(
                    name.clone(),
                    ("openh3-video-media".into(), name.clone()),
                )]));
                let call = ContentBlock::ToolUse {
                    id: "a".into(),
                    name: name.clone(),
                    input: if action.is_empty() {
                        json!({})
                    } else {
                        json!({"action":action})
                    },
                    extra: None,
                };
                let result = ContentBlock::ToolResult {
                    tool_use_id: "a".into(),
                    content: "ok".into(),
                    is_error: false,
                };
                let mut prior = vec![
                    Message::now(Role::User, input.clone()),
                    Message::now(Role::Assistant, vec![call]),
                    Message::now(Role::User, vec![result]),
                    Message::now(Role::Assistant, vec![ContentBlock::Text { text: "done".into() }]),
                ];
                for msg in &mut prior {
                    msg.turn_id = Some("previous".into());
                }
                catalog.begin(&input, &prior);
                assert_eq!(catalog.wanted.contains(&name), action == "list", "{name} {action}");
                catalog.register(&HashMap::new());
                catalog.begin(&input, &prior);
                assert!(catalog.wanted.is_empty());
            }
        }
    }
}
