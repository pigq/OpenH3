use super::*;

#[test]
fn command_name_only_for_single_literal_invocation() {
    assert_eq!(
        command_scope("git status", None),
        Some(ApprovalScope::Command { command: "git".into() })
    );
    assert_eq!(
        command_scope("git log --oneline", None),
        command_scope("git status", None)
    );
    for text in [
        "",
        "git status; whoami",
        "git status\nwhoami",
        "git status | cat",
        "git $(date)",
        "git %PATH%",
        "git /foo > file",
        "sh -c date",
        "python3 -c pass",
        "env git status",
        "sudo git status",
        "./git status",
        "VAR=value git status",
        "git status && echo",
        "cmd.exe /c date",
        "pwsh -Command ls",
        "node -e 1",
    ] {
        assert!(command_scope(text, None).is_none(), "{text:?}");
    }
    assert_eq!(
        command_scope("custom-build-tool \"input file\"", None),
        Some(ApprovalScope::Command {
            command: "custom-build-tool".into()
        })
    );
    assert_ne!(command_scope("git status", None), command_scope("gitx status", None));
    assert!(command_scope("clang++ -v", None).is_some());
    for text in [
        "git @args",
        "git status @environment",
        "python3.11 -c pass",
        "wrapper.cmd run",
        "return git status",
        "return curl https://example.test",
        "EXIT whoami",
        "throw whoami",
        "break git status",
        "continue git status",
    ] {
        assert!(command_scope(text, None).is_none(), "{text:?}");
    }
    assert!(command_scope("git log \"unterminated", None).is_none());
    assert_eq!(
        command_scope(r#"git diff "D:\代码\file name""#, None),
        command_scope("git diff", None)
    );
    assert!(command_scope(r#"git diff "\""#, None).is_none());
    let expected = command_scope("git status", None);
    for shell in [
        "",
        "  ",
        "auto",
        " AuTo ",
        "sh",
        "bash",
        "zsh",
        "PWSH",
        "powershell",
        " cmd ",
    ] {
        assert_eq!(command_scope("git status", Some(shell)), expected, "{shell}");
    }
    for shell in ["other-shell", "/custom/bash", r"C:\tools\pwsh.exe"] {
        assert!(command_scope("git status", Some(shell)).is_none(), "{shell}");
    }
    for text in ["noglob git status", "nocorrect git status", "repeat 2 git status"] {
        assert!(command_scope(text, Some("zsh")).is_none());
        assert!(command_scope(text, None).is_none());
    }
}
