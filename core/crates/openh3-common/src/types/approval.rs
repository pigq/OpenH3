//! Core-owned approval metadata. Renderer responses select an offered option by value.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalCategory {
    Read,
    Edit,
    Fetch,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConfirmationOptionKind {
    AllowOnce,
    AllowAlways,
    RejectOnce,
    RejectAlways,
}

/// Display metadata derived by Core from the actual invocation. It has no effect
/// on authorization, request identity, replay, or the scope of an offered choice.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ConfirmationPresentation {
    pub title_key: String,
    pub title_params: HashMap<String, String>,
    pub operation: String,
    pub detail: String,
    pub detail_label_key: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum ApprovalScope {
    Category {
        category: ApprovalCategory,
    },
    Command {
        command: String,
    },
    McpTool {
        server_id: String,
        server_name: String,
        tool_name: String,
    },
    McpServer {
        server_id: String,
        server_name: String,
    },
    Tool {
        backend: String,
        tool_name: String,
    },
}

impl ApprovalScope {
    pub fn label(&self) -> &'static str {
        match self {
            Self::Category {
                category: ApprovalCategory::Read,
            } => "messages.confirmation.yesAlwaysAllowRead",
            Self::Category {
                category: ApprovalCategory::Edit,
            } => "messages.confirmation.yesAlwaysAllowEdit",
            Self::Category {
                category: ApprovalCategory::Fetch,
            } => "messages.confirmation.yesAlwaysAllowFetch",
            Self::Command { .. } => "messages.confirmation.yesAlwaysAllowCommand",
            Self::McpTool { .. } => "messages.confirmation.yesAlwaysAllowTool",
            Self::McpServer { .. } => "messages.confirmation.yesAlwaysAllowServer",
            Self::Tool { .. } => "messages.confirmation.yesAlwaysAllowBackendTool",
        }
    }

    pub fn params(&self) -> HashMap<String, String> {
        match self {
            Self::Category { .. } => HashMap::new(),
            Self::Command { command } => HashMap::from([("command".into(), command.clone())]),
            Self::McpTool {
                server_name, tool_name, ..
            } => HashMap::from([
                ("serverName".into(), server_name.clone()),
                ("toolName".into(), tool_name.clone()),
            ]),
            Self::McpServer { server_name, .. } => HashMap::from([("serverName".into(), server_name.clone())]),
            Self::Tool { backend, tool_name } => HashMap::from([
                ("backend".into(), backend.clone()),
                ("toolName".into(), tool_name.clone()),
            ]),
        }
    }

    pub fn is_valid(&self) -> bool {
        let name = |s: &str| !s.is_empty() && s.len() <= 256 && s.trim() == s && !s.chars().any(char::is_control);
        let digest = |s: &str| s.len() == 64 && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
        match self {
            Self::Category { .. } => true,
            Self::Command { command } => command_scope(command, None).as_ref() == Some(self),
            Self::McpTool {
                server_id,
                server_name,
                tool_name,
            } => digest(server_id) && name(server_name) && name(tool_name),
            Self::McpServer { server_id, server_name } => digest(server_id) && name(server_name),
            // Only explicitly classified, named tools can be granted outside the standard categories.
            Self::Tool { backend, tool_name } => {
                name(backend) && matches!(tool_name.as_str(), "Glob" | "Grep" | "Spawn")
            }
        }
    }

    pub fn covers(&self, requested: &Self) -> bool {
        self == requested
            || matches!((self, requested),
            (Self::McpServer { server_id: id, server_name: name }, Self::McpTool { server_id, server_name, .. })
                if id == server_id && name == server_name)
    }
}

/// Recognize one literal invocation across the supported shells. A custom shell
/// can change the grammar; expansions and control syntax do not establish a single executable.
pub fn command_scope(command: &str, shell_override: Option<&str>) -> Option<ApprovalScope> {
    let shell = shell_override.unwrap_or_default().trim().to_ascii_lowercase();
    if !matches!(
        shell.as_str(),
        "" | "auto" | "bash" | "zsh" | "sh" | "pwsh" | "powershell" | "cmd"
    ) {
        return None;
    }
    if command.len() > 32_768 || command.ends_with('\\') {
        // A trailing backslash can continue into a shell-generated line.
        return None;
    }
    let command = command.trim_matches(' ');
    let (name, args) = command.split_once(' ').unwrap_or((command, ""));
    if name.len() > 256 {
        return None;
    }
    let normalized = name.to_ascii_lowercase();
    let executable = normalized.strip_suffix(".exe").unwrap_or(&normalized);
    if !executable.as_bytes().first()?.is_ascii_alphanumeric()
        || !executable
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"-_.+".contains(&c))
        || [".cmd", ".bat", ".ps1", ".sh", ".py", ".js", ".vbs"]
            .iter()
            .any(|ext| executable.ends_with(ext))
        || is_dispatcher(executable)
    {
        return None;
    }
    // Reject metacharacters across all supported shells, even inside quotes. This
    // avoids differences in how cmd, PowerShell and POSIX shells escape arguments.
    let mut quote = None;
    let mut previous = None;
    for ch in args.chars() {
        if matches!(ch, '\'' | '"') {
            if previous == Some('\\') {
                return None;
            }
            match quote {
                Some(open) if open == ch => quote = None,
                None => quote = Some(ch),
                _ => return None,
            }
        } else if (ch == '@' && quote.is_none() && previous.is_none_or(|c| c == ' '))
            || !(ch.is_alphanumeric() || " -_./:=,@+\\".contains(ch))
        {
            return None;
        }
        previous = Some(ch);
    }
    if quote.is_some() {
        return None;
    }
    Some(ApprovalScope::Command {
        command: name.to_owned(),
    })
}

fn is_dispatcher(name: &str) -> bool {
    let versioned = ["python", "pythonw", "ruby", "perl", "lua", "php", "tclsh", "wish"]
        .iter()
        .any(|prefix| {
            name.strip_prefix(prefix)
                .is_some_and(|suffix| suffix.bytes().all(|c| c.is_ascii_digit() || c == b'.'))
        });
    // A language statement may evaluate a nested pipeline even without punctuation.
    // PowerShell's TokenFlags::Keyword heads are never executable-name scopes.
    const POWERSHELL_KEYWORDS: &[&str] = &[
        "begin",
        "break",
        "catch",
        "class",
        "continue",
        "data",
        "define",
        "do",
        "dynamicparam",
        "else",
        "elseif",
        "end",
        "exit",
        "filter",
        "finally",
        "for",
        "foreach",
        "from",
        "function",
        "if",
        "in",
        "param",
        "process",
        "return",
        "switch",
        "throw",
        "trap",
        "try",
        "until",
        "using",
        "var",
        "while",
        "workflow",
        "parallel",
        "sequence",
        "inlinescript",
        "configuration",
        "dynamickeyword",
        "public",
        "private",
        "static",
        "interface",
        "enum",
        "namespace",
        "module",
        "type",
        "assembly",
        "command",
        "hidden",
        "base",
        "default",
        "clean",
    ];
    const DISPATCHERS: &[&str] = &[
        "sh",
        "bash",
        "dash",
        "zsh",
        "ash",
        "ksh",
        "fish",
        "csh",
        "tcsh",
        "nu",
        "xonsh",
        "cmd",
        "pwsh",
        "powershell",
        "powershell_ise",
        "wsl",
        "wslhost",
        "busybox",
        "env",
        "eval",
        "exec",
        "source",
        "builtin",
        "alias",
        "call",
        "start",
        "iex",
        "invoke-expression",
        "invoke-command",
        "icm",
        "invoke-item",
        "ii",
        "start-process",
        "saps",
        "runas",
        "sudo",
        "doas",
        "su",
        "nohup",
        "time",
        "timeout",
        "nice",
        "xargs",
        "py",
        "node",
        "nodejs",
        "deno",
        "bun",
        "npx",
        "bunx",
        "tsx",
        "ts-node",
        "java",
        "cscript",
        "wscript",
        "mshta",
        "rundll32",
        "regsvr32",
        "dotnet",
        "then",
        "elif",
        "fi",
        "done",
        "case",
        "esac",
        "select",
        "coproc",
        "not",
        "rem",
        "noglob",
        "nocorrect",
        "repeat",
    ];
    versioned || DISPATCHERS.contains(&name) || POWERSHELL_KEYWORDS.contains(&name)
}

#[cfg(test)]
#[path = "approval_tests.rs"]
mod tests;
