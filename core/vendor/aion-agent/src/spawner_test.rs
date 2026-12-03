use super::*;

#[cfg(test)]
mod phase7_tests {
    use serde_json::json;

    use super::{ForkOverrides, SubAgentConfig, ToolPolicy, build_tool_registry, effective_child_tool_policy};

    #[test]
    fn tc_7_1_fork_overrides_default_values() {
        let o = ForkOverrides::default();
        assert!(o.model.is_none());
        assert!(o.effort.is_none());
        assert!(o.allowed_tools.is_empty());
    }

    #[test]
    fn tc_7_40_build_tool_registry_unrestricted_registers_all() {
        let registry = build_tool_registry(&ToolPolicy::Unrestricted, &std::env::temp_dir(), &[]);
        for name in &["Read", "Write", "Edit", "ExecCommand", "Grep", "Glob"] {
            assert!(registry.get(name).is_some(), "tool '{name}' should be registered");
        }
    }

    #[test]
    fn tc_7_43_build_tool_registry_filters_to_policy() {
        let policy = ToolPolicy::allow_only(["ExecCommand", "Read"]);
        let registry = build_tool_registry(&policy, &std::env::temp_dir(), &[]);
        assert!(registry.get("ExecCommand").is_some());
        assert!(registry.get("Read").is_some());
        assert!(registry.get("Write").is_none());
    }

    #[tokio::test]
    async fn child_grep_reports_missing_search_root_as_error() {
        let workspace = tempfile::tempdir().unwrap();
        let registry = build_tool_registry(&ToolPolicy::Unrestricted, workspace.path(), &[]);
        let result = registry
            .get("Grep")
            .unwrap()
            .execute(json!({"pattern": "bindingIndex", "path": "missing-directory", "glob": "**/*.json"}))
            .await;

        assert!(
            result.is_error,
            "An unreadable search root must not be reported as no matches"
        );
        assert!(!result.content.contains("No matches found"));
    }

    #[tokio::test]
    async fn child_grep_preserves_json_glob_and_regex_with_explicit_skips() {
        let workspace = tempfile::tempdir().unwrap();
        let nested = workspace.path().join("workflows");
        std::fs::create_dir(&nested).unwrap();
        std::fs::write(
            nested.join("route.json"),
            "{\"ref_images.ref_image\":\"ROLE_BINDING_MATCH\"}\n{\"bindingIndex\":1,\"note\":\"INDEX_MATCH\"}\n",
        )
        .unwrap();
        std::fs::write(nested.join("notes.txt"), "bindingIndex TEXT_ONLY_SENTINEL").unwrap();
        std::fs::write(nested.join("binary.json"), b"\0bindingIndex BINARY_ONLY_SENTINEL").unwrap();
        let oversized = nested.join("oversized.json");
        std::fs::write(&oversized, "{\"bindingIndex\":\"OVERSIZED_ONLY_SENTINEL\"}").unwrap();
        std::fs::OpenOptions::new()
            .write(true)
            .open(oversized)
            .unwrap()
            .set_len(9 * 1024 * 1024)
            .unwrap();
        std::fs::File::create(nested.join("weights.safetensors"))
            .unwrap()
            .set_len(32 * 1024 * 1024)
            .unwrap();
        let registry = build_tool_registry(&ToolPolicy::Unrestricted, workspace.path(), &[]);
        let result = registry
            .get("Grep")
            .unwrap()
            .execute(json!({
                "pattern": "ref_images\\.ref_image|bindingIndex",
                "glob": "**/*.json"
            }))
            .await;

        assert!(result.content.contains("ROLE_BINDING_MATCH"), "{}", result.content);
        assert!(result.content.contains("INDEX_MATCH"), "{}", result.content);
        assert!(
            !result.content.contains("TEXT_ONLY_SENTINEL"),
            "The requested JSON glob must be retained"
        );
        assert!(
            !result.content.contains("BINARY_ONLY_SENTINEL"),
            "Binary content must not be searched as text"
        );
        assert!(!result.content.contains("OVERSIZED_ONLY_SENTINEL"));
        assert!(
            result.is_error,
            "An oversized selected file means the search is incomplete"
        );
        assert!(result.content.contains("Search incomplete"), "{}", result.content);
        assert!(result.content.contains("skipped oversized"), "{}", result.content);
    }

    #[test]
    fn fork_overrides_can_only_narrow_parent_policy() {
        let parent = ToolPolicy::allow_only(["Read", "Grep", "Spawn"]);
        let allowed_tools = vec!["Read".to_string(), "ExecCommand".to_string()];

        let child = effective_child_tool_policy(&parent, &allowed_tools);

        assert!(child.allows("Read"));
        assert!(!child.allows("Grep"));
        assert!(!child.allows("ExecCommand"));
        assert!(!child.allows("Write"));
    }

    #[test]
    fn empty_fork_override_inherits_parent_policy() {
        let parent = ToolPolicy::allow_only(["Read", "Grep", "Spawn"]);

        let child = effective_child_tool_policy(&parent, &[]);

        assert_eq!(child, parent);
    }

    #[test]
    fn tc_7_sub_agent_config_original_fields_intact() {
        let config = SubAgentConfig {
            name: "test-agent".to_string(),
            prompt: "do the task".to_string(),
            max_turns: 5,
            max_tokens: 1024,
            system_prompt: Some("you are helpful".to_string()),
        };
        assert_eq!(config.name, "test-agent");
        assert_eq!(config.max_turns, 5);
    }
}
