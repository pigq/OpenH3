use openh3_api_types::{SessionMcpServer, SessionMcpTransport};
use openh3_db::{CreateMcpServerParams, IMcpServerRepository, SqliteMcpServerRepository, UpdateMcpServerParams};

use super::*;

const USER: &str = "system_default_user";
const IMAGE_MCP_NAME: &str = "openh3-image-generation";
const LEGACY_NAME: &str = "aionui-image-generation";
#[cfg(windows)]
const LEGACY_SCRIPT: &str = r"D:\AionUi\resources\app.asar.unpacked\out\main\builtin-mcp-image-gen.js";
#[cfg(windows)]
const CURRENT_SCRIPT: &str = r"C:\Program Files\OpenH3\resources\app.asar.unpacked\out\main\builtin-mcp-image-gen.js";
#[cfg(not(windows))]
const LEGACY_SCRIPT: &str = "/opt/AionUi/resources/app.asar.unpacked/out/main/builtin-mcp-image-gen.js";
#[cfg(not(windows))]
const CURRENT_SCRIPT: &str = "/opt/OpenH3/resources/app.asar.unpacked/out/main/builtin-mcp-image-gen.js";

async fn make_repo() -> Arc<dyn IMcpServerRepository> {
    let database = init_database_memory().await.unwrap();
    Arc::new(SqliteMcpServerRepository::new(database.pool().clone()))
}

async fn create_image_server(repo: &dyn IMcpServerRepository, name: &str, builtin: bool, command: &str) -> String {
    let transport = json!({
        "command": command,
        "args": [CURRENT_SCRIPT],
        "env": { "OPENH3_IMG_MODEL": "current-global-model" },
    });
    repo.create(CreateMcpServerParams {
        user_id: USER,
        name,
        description: None,
        enabled: false,
        transport_type: "stdio",
        transport_config: &transport.to_string(),
        tools: None,
        original_json: None,
        builtin,
    })
    .await
    .unwrap()
    .id
}

fn frozen_stdio(id: &str, name: &str, script: &str, env: serde_json::Value) -> SessionMcpServer {
    serde_json::from_value(json!({
        "id": id,
        "name": name,
        "transport": { "type": "stdio", "command": "node", "args": [script], "env": env },
    }))
    .unwrap()
}

fn frozen_conversation(user_id: &str, workspace: &Path, servers: &[SessionMcpServer]) -> ConversationRow {
    ConversationRow {
        id: "existing-image-conversation".to_owned(),
        user_id: user_id.to_owned(),
        name: "existing image conversation".to_owned(),
        r#type: "aionrs".to_owned(),
        extra: json!({ "workspace": workspace, "session_mcp_servers": servers }).to_string(),
        model: None,
        status: Some("finished".to_owned()),
        source: Some("aionui".to_owned()),
        channel_chat_id: None,
        pinned: false,
        pinned_at: None,
        created_at: 1,
        updated_at: 1,
        project_id: None,
        folder_id: None,
        name_source: None,
    }
}

fn image_tools(options: BuildTaskOptions) -> Vec<SessionMcpServer> {
    match options.context.kind {
        AgentSessionKind::Aionrs(ctx) => ctx.config.session_mcp_servers,
        _ => panic!("expected Aionrs build options"),
    }
}

#[tokio::test]
async fn frozen_image_mcp_uses_current_entrypoint_on_rebuild_and_preserves_selection_env() {
    let (service, _, conversations, _) = make_service();
    let repo = make_repo().await;
    let id = create_image_server(repo.as_ref(), IMAGE_MCP_NAME, true, "node").await;
    service.with_mcp_server_repo(repo.clone());
    let workspace = tempfile::tempdir().unwrap();

    for (name, env) in [
        (LEGACY_NAME, json!({})),
        (
            IMAGE_MCP_NAME,
            json!({
                "OPENH3_CREATION_REQUEST_ID": "explicit-request",
                "OPENH3_CREATION_SOURCE": "local",
                "OPENH3_IMG_MODEL": "session-model",
                "CUSTOM_SETTING": "session-value",
            }),
        ),
    ] {
        let snapshot = frozen_stdio(&id, name, LEGACY_SCRIPT, env.clone());
        let expected = frozen_stdio(&id, IMAGE_MCP_NAME, CURRENT_SCRIPT, env);
        let mut row = frozen_conversation(USER, workspace.path(), &[snapshot]);
        row.id = format!("existing-conversation-{name}");
        conversations.create(&row).await.unwrap();

        let build = service.build_task_options(&row).await.unwrap();
        let runtime = service.build_task_options_for_runtime(&row, None).await.unwrap();
        assert_eq!(image_tools(build), vec![expected.clone()]);
        assert_eq!(image_tools(runtime), vec![expected]);
        assert_eq!(
            conversations.get(USER, &row.id).await.unwrap().unwrap().extra,
            row.extra,
            "the historical MCP selection stays frozen"
        );
        let global = repo.find_by_id(USER, &id).await.unwrap().unwrap();
        assert!(!global.enabled, "a frozen selection does not alter global enablement");
    }
}

#[tokio::test]
async fn frozen_image_mcp_repairs_only_owned_matching_builtin_stdio_snapshots() {
    let (service, _, _, _) = make_service();
    let repo = make_repo().await;
    let id = create_image_server(repo.as_ref(), IMAGE_MCP_NAME, true, "node").await;
    let custom = create_image_server(repo.as_ref(), LEGACY_NAME, false, "node").await;
    service.with_mcp_server_repo(repo.clone());
    let workspace = tempfile::tempdir().unwrap();
    let other_user_server = frozen_stdio(&id, LEGACY_NAME, LEGACY_SCRIPT, json!({}));
    let other_user = frozen_conversation("other-user", workspace.path(), &[other_user_server.clone()]);
    assert_eq!(
        image_tools(service.build_task_options(&other_user).await.unwrap()),
        vec![other_user_server]
    );

    let unchanged = vec![
        frozen_stdio(&custom, LEGACY_NAME, LEGACY_SCRIPT, json!({})),
        frozen_stdio("unregistered", LEGACY_NAME, LEGACY_SCRIPT, json!({})),
        frozen_stdio(&id, "custom-bridge", LEGACY_SCRIPT, json!({})),
        frozen_stdio(&id, LEGACY_NAME, "/custom/other-tool.js", json!({})),
        frozen_stdio(&id, LEGACY_NAME, "builtin-mcp-image-gen.js", json!({})),
        frozen_stdio(
            &id,
            LEGACY_NAME,
            "relative/out/main/builtin-mcp-image-gen.js",
            json!({}),
        ),
        SessionMcpServer {
            id: id.clone(),
            name: LEGACY_NAME.to_owned(),
            transport: SessionMcpTransport::Http {
                url: "http://localhost:4000/mcp".to_owned(),
                headers: Default::default(),
            },
        },
    ];
    let own = frozen_conversation(USER, workspace.path(), &unchanged);
    assert_eq!(image_tools(service.build_task_options(&own).await.unwrap()), unchanged);

    let unauthorized_entrypoint = json!({ "command": "/other/node", "args": [CURRENT_SCRIPT] }).to_string();
    repo.update(
        USER,
        &id,
        UpdateMcpServerParams {
            transport_config: Some(&unauthorized_entrypoint),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let snapshot = frozen_stdio(&id, LEGACY_NAME, LEGACY_SCRIPT, json!({}));
    let row = frozen_conversation(USER, workspace.path(), std::slice::from_ref(&snapshot));
    assert_eq!(
        image_tools(service.build_task_options(&row).await.unwrap()),
        vec![snapshot]
    );
}

#[tokio::test]
async fn frozen_image_mcp_keeps_a_custom_snapshot_with_the_canonical_name() {
    let (service, _, _, _) = make_service();
    let repo = make_repo().await;
    let id = create_image_server(repo.as_ref(), IMAGE_MCP_NAME, true, "node").await;
    service.with_mcp_server_repo(repo);
    let workspace = tempfile::tempdir().unwrap();
    let custom = frozen_stdio("custom-image-tool", IMAGE_MCP_NAME, "/custom/entrypoint.js", json!({}));
    let legacy = frozen_stdio(&id, LEGACY_NAME, LEGACY_SCRIPT, json!({}));
    let row = frozen_conversation(USER, workspace.path(), &[custom.clone(), legacy]);
    assert_eq!(
        image_tools(service.build_task_options(&row).await.unwrap()),
        vec![custom, frozen_stdio(&id, LEGACY_NAME, CURRENT_SCRIPT, json!({}))]
    );
}

#[tokio::test]
async fn live_account_defaults_register_only_their_media_tools_for_an_existing_chat() {
    let (mut service, _, conversations, _) = make_service();
    let repo = make_repo().await;
    let image = create_image_server(repo.as_ref(), IMAGE_MCP_NAME, true, "node").await;
    let video = create_image_server(repo.as_ref(), "openh3-video-media", true, "node").await;
    let video_script = CURRENT_SCRIPT.replace("image-gen", "video-media");
    let video_config = json!({ "command": "node", "args": [video_script] }).to_string();
    repo.update(
        USER,
        &video,
        UpdateMcpServerParams {
            transport_config: Some(&video_config),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    service.with_mcp_server_repo(repo);
    let dir = tempfile::tempdir().unwrap();
    let row = frozen_conversation(USER, dir.path(), &[]);
    conversations.create(&row).await.unwrap();
    let marker = dir.path().join("account-defaults.json");
    let descriptor = json!({ "port": 4321, "publicKey": "public-only", "defaultsFile": marker }).to_string();
    service.desktop_media = Some(descriptor.clone());
    let mut initial = service.build_task_options(&row).await.unwrap();
    assert!(initial.session_mcp_servers_mut().is_empty());
    std::fs::write(
        &marker,
        r#"{"image":"bba1a92d-56fe-4df2-bde7-fbc59aecc1fc","video":"991d9fa1-17dc-449d-9830-8630c1b81483"}"#,
    )
    .unwrap();
    let mut next = service.build_task_options(&row).await.unwrap();
    next.apply_conversation_runtime_context(USER, &row.id, None, None, Some("live-helper"));
    assert!(!initial.runtime_capabilities.satisfies(&next.runtime_capabilities));
    let tools = next.session_mcp_servers_mut();
    assert_eq!(tools.len(), 2);
    assert_eq!(tools[0].id, image);
    assert_eq!(tools[1].id, video);
    for server in tools {
        let SessionMcpTransport::Stdio { env, .. } = &server.transport else {
            panic!()
        };
        assert_eq!(env["OPENH3_MEDIA_ACCOUNT_ONLY"], "1");
        assert_eq!(env["OPENH3_CONVERSATION_ID"], row.id);
        assert_eq!(env["OPENH3_USER_ID"], USER);
        assert_eq!(env["OPENH3_MEDIA_WORKSPACE"], dir.path().to_str().unwrap());
        assert_eq!(env["OPENH3_DESKTOP_MEDIA_CONTEXT"], descriptor);
        assert_eq!(env["OPENH3_RUNTIME_TOKEN"], "live-helper");
        assert!(!env.contains_key("OPENH3_IMG_MODEL"));
    }
    assert_eq!(
        conversations.get(USER, &row.id).await.unwrap().unwrap().extra,
        row.extra
    );

    let mut opted_out = row.clone();
    opted_out.extra = json!({ "workspace": dir.path(), "account_media_excluded_kinds": ["video"] }).to_string();
    let mut opts = service.build_task_options(&opted_out).await.unwrap();
    assert_eq!(opts.session_mcp_servers_mut().len(), 1);
    assert_eq!(opts.session_mcp_servers_mut()[0].id, image);
    let mut creation = row.clone();
    creation.extra =
        json!({ "workspace": dir.path(), "creation_request": {"kind": "video", "source": "local"} }).to_string();
    let mut opts = service.build_task_options(&creation).await.unwrap();
    assert!(opts.session_mcp_servers_mut().is_empty());

    let old = frozen_stdio(
        &video,
        "aionui-video-media",
        &LEGACY_SCRIPT.replace("image-gen", "video-media"),
        json!({"OPENH3_DESKTOP_MEDIA_CONTEXT":"stale", "OPENH3_MEDIA_WORKSPACE":"wrong", "OPENH3_RUNTIME_TOKEN":"stale", "CUSTOM":"session"}),
    );
    std::fs::remove_file(marker).unwrap();
    let frozen = frozen_conversation(USER, dir.path(), &[old]);
    let mut opts = service.build_task_options(&frozen).await.unwrap();
    opts.apply_conversation_runtime_context(USER, &frozen.id, None, None, Some("fresh"));
    let tool = &opts.session_mcp_servers_mut()[0];
    assert_eq!(tool.name, "openh3-video-media");
    let SessionMcpTransport::Stdio { args, env, .. } = &tool.transport else {
        panic!()
    };
    assert_eq!(args, &[video_script]);
    assert_eq!(env["OPENH3_RUNTIME_TOKEN"], "fresh");
    assert_eq!(env["OPENH3_DESKTOP_MEDIA_CONTEXT"], descriptor);
    assert_eq!(env["OPENH3_MEDIA_WORKSPACE"], dir.path().to_str().unwrap());
    assert_eq!(env["CUSTOM"], "session");
    assert!(!env.contains_key("OPENH3_MEDIA_ACCOUNT_ONLY"));
}

const BROWSER_MCP_NAME: &str = "openh3-browser";

#[tokio::test]
async fn cleared_account_video_default_rebuilds_a_scoped_read_only_recovery_server() {
    let (mut service, _, _, _) = make_service();
    let repo = make_repo().await;
    let video = create_image_server(repo.as_ref(), "openh3-video-media", true, "node").await;
    let script = CURRENT_SCRIPT.replace("image-gen", "video-media");
    repo.update(
        USER,
        &video,
        UpdateMcpServerParams {
            transport_config: Some(&json!({"command":"node","args":[script]}).to_string()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    service.with_mcp_server_repo(repo);
    let dir = tempfile::tempdir().unwrap();
    let row = frozen_conversation(USER, dir.path(), &[]);
    let marker = dir.path().join("account-defaults.json");
    let descriptor = json!({"port":4321,"publicKey":"public-only","defaultsFile":marker}).to_string();
    service.desktop_media = Some(descriptor.clone());
    std::fs::write(
        &marker,
        json!({
            "video":"991d9fa1-17dc-449d-9830-8630c1b81483",
            "recoverableVideoConversations":[row.id]
        })
        .to_string(),
    )
    .unwrap();
    let mut full = service.build_task_options(&row).await.unwrap();
    full.apply_conversation_runtime_context(USER, &row.id, None, None, Some("fresh-token"));
    let builds = Arc::new(Mutex::new(Vec::<BuildTaskOptions>::new()));
    let factory: openh3_ai_agent::task_manager::AgentFactory = Arc::new({
        let builds = builds.clone();
        move |options: BuildTaskOptions| {
            let builds = builds.clone();
            Box::pin(async move {
                let agent = AgentInstance::Mock(Arc::new(MockAgent::new(options.conversation_id())));
                builds.lock().unwrap().push(options);
                Ok(agent)
            })
        }
    });
    let manager = openh3_ai_agent::WorkerTaskManagerImpl::new(factory);
    manager.get_or_build_task(&row.id, full.clone()).await.unwrap();
    std::fs::write(&marker, json!({"recoverableVideoConversations":[row.id]}).to_string()).unwrap();
    for mut recovered in [
        service.build_task_options(&row).await.unwrap(),
        service.build_task_options_for_runtime(&row, None).await.unwrap(),
    ] {
        recovered.apply_conversation_runtime_context(USER, &row.id, None, None, Some("fresh-token"));
        assert!(!full.runtime_capabilities.satisfies(&recovered.runtime_capabilities));
        let tools = recovered.session_mcp_servers_mut();
        assert_eq!(tools.len(), 1);
        assert_eq!(tools[0].id, video);
        assert_eq!(tools[0].name, "openh3-video-media");
        let SessionMcpTransport::Stdio { args, env, .. } = &tools[0].transport else {
            panic!()
        };
        assert_eq!(args, std::slice::from_ref(&script));
        assert_eq!(env["OPENH3_MEDIA_ACCOUNT_ONLY"], "1");
        assert_eq!(env["OPENH3_MEDIA_RECOVERY_ONLY"], "1");
        assert_eq!(env["OPENH3_RUNTIME_TOKEN"], "fresh-token");
        assert_eq!(env["OPENH3_CONVERSATION_ID"], row.id);
        assert_eq!(env["OPENH3_USER_ID"], USER);
        assert_eq!(env["OPENH3_DESKTOP_MEDIA_CONTEXT"], descriptor);
        manager.get_or_build_task(&row.id, recovered).await.unwrap();
    }
    let mut actual_builds = builds.lock().unwrap();
    assert_eq!(
        actual_builds.len(),
        2,
        "clearing the default must rebuild once, then reuse recovery tools"
    );
    let SessionMcpTransport::Stdio { env, .. } = &actual_builds[1].session_mcp_servers_mut()[0].transport else {
        panic!()
    };
    assert_eq!(env["OPENH3_MEDIA_RECOVERY_ONLY"], "1");
    assert_eq!(env["OPENH3_RUNTIME_TOKEN"], "fresh-token");
    drop(actual_builds);
    for extra in [
        json!({"workspace":dir.path(),"account_media_excluded_kinds":["video"]}),
        json!({"workspace":dir.path(),"creation_request":{"kind":"video","source":"local"}}),
    ] {
        let mut excluded = row.clone();
        excluded.extra = extra.to_string();
        assert!(
            service
                .build_task_options(&excluded)
                .await
                .unwrap()
                .session_mcp_servers_mut()
                .is_empty()
        );
    }
    let mut other = row.clone();
    other.id = "unrelated-conversation".into();
    assert!(
        service
            .build_task_options(&other)
            .await
            .unwrap()
            .session_mcp_servers_mut()
            .is_empty()
    );
    std::fs::write(
        &marker,
        json!({
            "video":"991d9fa1-17dc-449d-9830-8630c1b81483",
            "recoverableVideoConversations":[row.id]
        })
        .to_string(),
    )
    .unwrap();
    manager.get_or_build_task(&row.id, full).await.unwrap();
    let mut actual_builds = builds.lock().unwrap();
    assert_eq!(
        actual_builds.len(),
        3,
        "selecting a default must restore full tools in a fresh runtime"
    );
    let SessionMcpTransport::Stdio { env, .. } = &actual_builds[2].session_mcp_servers_mut()[0].transport else {
        panic!()
    };
    assert!(!env.contains_key("OPENH3_MEDIA_RECOVERY_ONLY"));
    drop(actual_builds);
    let frozen = frozen_conversation(
        USER,
        dir.path(),
        &[frozen_stdio(
            &video,
            "openh3-video-media",
            &script,
            json!({"openh3_media_recovery_only":"1"}),
        )],
    );
    let mut options = service.build_task_options(&frozen).await.unwrap();
    let SessionMcpTransport::Stdio { env, .. } = &options.session_mcp_servers_mut()[0].transport else {
        panic!()
    };
    assert!(
        !env.keys()
            .any(|key| key.eq_ignore_ascii_case("OPENH3_MEDIA_RECOVERY_ONLY"))
    );
    for invalid in [
        json!({"recoverableVideoConversations":[row.id, 17]}),
        json!({"recoverableVideoConversations":[row.id],"unknown":true}),
        json!({"recoverableVideoConversations":row.id}),
    ] {
        std::fs::write(&marker, invalid.to_string()).unwrap();
        assert!(
            service
                .build_task_options(&row)
                .await
                .unwrap()
                .session_mcp_servers_mut()
                .is_empty()
        );
    }
}

const LEGACY_BROWSER_NAME: &str = "aionui-browser";

fn browser_script(script: &str) -> String {
    script.replace("image-gen", "browser")
}

fn browser_runtime_path(script: &str, npm: bool) -> String {
    let normalized = script.replace('\\', "/");
    let root = normalized
        .strip_suffix("/app.asar.unpacked/out/main/builtin-mcp-browser.js")
        .unwrap();
    let suffix = if npm {
        "node_modules/npm/bin/npx-cli.js"
    } else if cfg!(windows) {
        "node.exe"
    } else {
        "bin/node"
    };
    let runtime = if cfg!(windows) { "win32-x64" } else { "linux-x64" };
    format!("{root}/bundled-openh3-core/{runtime}/managed-resources/node/node-v24.11.0/{suffix}")
}

async fn create_browser_server(
    repo: &dyn IMcpServerRepository,
    name: &str,
    builtin: bool,
    command: &str,
    env: serde_json::Value,
) -> String {
    let id = create_image_server(repo, name, builtin, command).await;
    let transport = json!({ "command": command, "args": [browser_script(CURRENT_SCRIPT)], "env": env });
    repo.update(
        USER,
        &id,
        UpdateMcpServerParams {
            transport_config: Some(&transport.to_string()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    id
}

#[tokio::test]
async fn frozen_browser_mcp_relocates_owned_node_script_and_npm_without_media_authority() {
    let (mut service, _, conversations, _) = make_service();
    let repo = make_repo().await;
    let old_script = browser_script(LEGACY_SCRIPT);
    let next_script = browser_script(CURRENT_SCRIPT);
    let next_node = browser_runtime_path(&next_script, false);
    let next_npm = browser_runtime_path(&next_script, true);
    let id = create_browser_server(
        repo.as_ref(),
        BROWSER_MCP_NAME,
        true,
        &next_node,
        json!({"OPENH3_NPX_CLI": next_npm, "GLOBAL_ONLY": "not-selected"}),
    )
    .await;
    service.with_mcp_server_repo(repo.clone());
    let workspace = tempfile::tempdir().unwrap();
    let defaults = workspace.path().join("account-defaults.json");
    std::fs::write(&defaults, "{}").unwrap();
    service.desktop_media =
        Some(json!({"port":4321,"publicKey":"media-public-key","defaultsFile":defaults}).to_string());

    for name in [LEGACY_BROWSER_NAME, BROWSER_MCP_NAME] {
        for (command_index, command) in [
            "node".to_owned(),
            browser_runtime_path(&old_script, false),
            browser_runtime_path(&old_script, false).replace("bundled-openh3-core", "bundled-aioncore"),
        ]
        .into_iter()
        .enumerate()
        {
            let old_env =
                json!({"OPENH3_NPX_CLI": browser_runtime_path(&old_script, true), "CUSTOM_BROWSER": "session"});
            let mut snapshot = frozen_stdio(&id, name, &old_script, old_env);
            if let SessionMcpTransport::Stdio {
                command: old_command, ..
            } = &mut snapshot.transport
            {
                *old_command = command.clone();
            }
            let mut row = frozen_conversation(USER, workspace.path(), &[snapshot]);
            row.id = format!("browser-{}-{}", name, command_index);
            conversations.create(&row).await.unwrap();
            let expected: SessionMcpServer = serde_json::from_value(json!({
                "id": id, "name": BROWSER_MCP_NAME,
                "transport": {"type":"stdio","command":next_node,"args":[next_script],"env":{"OPENH3_NPX_CLI":next_npm,"CUSTOM_BROWSER":"session"}},
            })).unwrap();
            for mut options in [
                service.build_task_options(&row).await.unwrap(),
                service.build_task_options_for_runtime(&row, None).await.unwrap(),
            ] {
                assert!(options.desktop_media_servers.is_empty());
                assert!(options.runtime_capabilities.account_media_tools.is_empty());
                options.apply_conversation_runtime_context(USER, &row.id, None, None, Some("helper-token"));
                assert_eq!(image_tools(options), vec![expected.clone()]);
            }
            assert_eq!(
                conversations.get(USER, &row.id).await.unwrap().unwrap().extra,
                row.extra
            );
            assert!(!repo.find_by_id(USER, &id).await.unwrap().unwrap().enabled);
        }
    }
}

#[tokio::test]
async fn frozen_browser_mcp_preserves_custom_collisions_unselected_tools_and_untrusted_transports() {
    let (service, _, _, _) = make_service();
    let repo = make_repo().await;
    let id = create_browser_server(repo.as_ref(), BROWSER_MCP_NAME, true, "node", json!({})).await;
    let custom = create_browser_server(repo.as_ref(), LEGACY_BROWSER_NAME, false, "node", json!({})).await;
    service.with_mcp_server_repo(repo.clone());
    let workspace = tempfile::tempdir().unwrap();
    let script = browser_script(LEGACY_SCRIPT);
    let untouched = vec![
        frozen_stdio(&custom, LEGACY_BROWSER_NAME, &script, json!({})),
        frozen_stdio("missing", LEGACY_BROWSER_NAME, &script, json!({})),
        frozen_stdio(&id, "custom-browser", &script, json!({})),
        frozen_stdio(&id, LEGACY_BROWSER_NAME, "/custom/browser.js", json!({})),
        frozen_stdio(&id, LEGACY_BROWSER_NAME, "builtin-mcp-browser.js", json!({})),
        frozen_stdio(
            &id,
            LEGACY_BROWSER_NAME,
            "relative/out/main/builtin-mcp-browser.js",
            json!({}),
        ),
        frozen_stdio(
            "custom-browser",
            BROWSER_MCP_NAME,
            "/custom/browser.js",
            json!({"CUSTOM":"keep"}),
        ),
        SessionMcpServer {
            id: id.clone(),
            name: LEGACY_BROWSER_NAME.into(),
            transport: SessionMcpTransport::Http {
                url: "http://localhost:4000/mcp".into(),
                headers: Default::default(),
            },
        },
    ];
    let mut selected = untouched.clone();
    for command in [
        "/custom/node".to_owned(),
        browser_runtime_path(&script, false).replace("/node/node-", "/node/../node/node-"),
    ] {
        let mut custom_runtime = frozen_stdio(&id, LEGACY_BROWSER_NAME, &script, json!({"CUSTOM":"keep"}));
        if let SessionMcpTransport::Stdio { command: value, .. } = &mut custom_runtime.transport {
            *value = command;
        }
        selected.push(custom_runtime);
    }
    let mut untouched = selected.clone();
    selected.push(frozen_stdio(
        &id,
        LEGACY_BROWSER_NAME,
        &script,
        json!({"CUSTOM":"selected"}),
    ));
    let own = frozen_conversation(USER, workspace.path(), &selected);
    let mut expected = std::mem::take(&mut untouched);
    expected.push(frozen_stdio(
        &id,
        LEGACY_BROWSER_NAME,
        &browser_script(CURRENT_SCRIPT),
        json!({"CUSTOM":"selected"}),
    ));
    for options in [
        service.build_task_options(&own).await.unwrap(),
        service.build_task_options_for_runtime(&own, None).await.unwrap(),
    ] {
        assert_eq!(image_tools(options), expected);
    }
    let other = frozen_conversation("other-user", workspace.path(), &selected);
    assert_eq!(image_tools(service.build_task_options(&other).await.unwrap()), selected);
    let empty = frozen_conversation(USER, workspace.path(), &[]);
    assert!(image_tools(service.build_task_options(&empty).await.unwrap()).is_empty());
    let custom_command = json!({"command":"/custom/node","args":[browser_script(CURRENT_SCRIPT)]}).to_string();
    repo.update(
        USER,
        &id,
        UpdateMcpServerParams {
            transport_config: Some(&custom_command),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(image_tools(service.build_task_options(&own).await.unwrap()), selected);
}

#[tokio::test]
async fn frozen_browser_mcp_preserves_custom_or_unowned_npm_environment_values() {
    let (service, _, _, _) = make_service();
    let repo = make_repo().await;
    let next = browser_script(CURRENT_SCRIPT);
    let id = create_browser_server(
        repo.as_ref(),
        BROWSER_MCP_NAME,
        true,
        "node",
        json!({"OPENH3_NPX_CLI":browser_runtime_path(&next,true)}),
    )
    .await;
    service.with_mcp_server_repo(repo.clone());
    let workspace = tempfile::tempdir().unwrap();
    let old = browser_script(LEGACY_SCRIPT);
    for env in [
        json!({}),
        json!({"OPENH3_NPX_CLI":"/custom/npm/npx-cli.js"}),
        json!({"OPENH3_NPX_CLI":browser_runtime_path(&next,true)}),
    ] {
        let snapshot = frozen_stdio(&id, LEGACY_BROWSER_NAME, &old, env.clone());
        let row = frozen_conversation(USER, workspace.path(), &[snapshot]);
        let expected = frozen_stdio(&id, BROWSER_MCP_NAME, &next, env);
        assert_eq!(
            image_tools(service.build_task_options(&row).await.unwrap()),
            vec![expected]
        );
    }
    let live_custom =
        json!({"command":"node","args":[next],"env":{"OPENH3_NPX_CLI":"/custom/live/npm.js"}}).to_string();
    repo.update(
        USER,
        &id,
        UpdateMcpServerParams {
            transport_config: Some(&live_custom),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let env = json!({"OPENH3_NPX_CLI":browser_runtime_path(&old,true)});
    let row = frozen_conversation(
        USER,
        workspace.path(),
        &[frozen_stdio(&id, LEGACY_BROWSER_NAME, &old, env.clone())],
    );
    assert_eq!(
        image_tools(service.build_task_options(&row).await.unwrap()),
        vec![frozen_stdio(
            &id,
            BROWSER_MCP_NAME,
            &browser_script(CURRENT_SCRIPT),
            env
        )]
    );
}
