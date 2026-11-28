//! `chat_create`（由 0.12 的 `chat-create.test.ts` 翻译，并跑真的轮次）：项目与模型的解析（精确匹配、不猜不回退、省略时
//! 沿用来源对话），来源对话的限制，新对话沿用来源的项目、模型与权限预设，新对话的 id 只经 meta 交给界面、不给模型；
//! 另加对模型可见的参数 schema 与 0.12 逐字相同。

mod turns;

use std::time::Duration;

use ftai_agent::models::{CatalogModel, CatalogProvider, ModelCatalog, ModelSelection};
use ftai_agent::orchestrator::{PHASE_EVENT, SELECTION_EVENT};
use ftai_agent::permissions::Knobs;
use ftai_agent::turn;
use ftai_plugin_sessions::chat_create::{
    CHAT_CREATE_TOOL, DESCRIPTION, Project, Selection, next_selection, parameters, resolve_model,
    resolve_project,
};
use ftai_plugin_workspace::WORKSPACE_REGISTRY;
use ftai_session::Event;
use serde_json::{Value, json};
use turns::{Harness, MODEL, OTHER_MODEL, PROVIDER, harness, tool_call, tool_results, until_idle};

fn projects() -> Vec<Project> {
    [("p1", "研究"), ("p2", "周报"), ("p3", "周报")]
        .into_iter()
        .map(|(id, title)| Project {
            id: id.into(),
            title: title.into(),
        })
        .collect()
}

fn catalog() -> ModelCatalog {
    let provider = |name: &str, models: &[&str]| CatalogProvider {
        name: name.into(),
        display_name: name.into(),
        models: models
            .iter()
            .map(|id| CatalogModel {
                id: (*id).into(),
                name: (*id).into(),
                reasoning_efforts: Vec::new(),
                default_reasoning_effort: None,
                profile: None,
                orchestrator: None,
            })
            .collect(),
    };
    ModelCatalog {
        default_orchestrator: None,
        route_default_selection: None,
        providers: vec![
            provider("ftai", &["deepseek-v4-flash", "deepseek-v4"]),
            provider("ftai", &["glm-5"]),
        ],
        default_selection: Some(ModelSelection {
            provider_name: "ftai".into(),
            model: "deepseek-v4-flash".into(),
            reasoning_effort: None,
        }),
    }
}

fn selection(provider: &str, model: &str) -> Selection {
    Selection {
        provider: provider.into(),
        model: model.into(),
        reasoning_effort: None,
    }
}

mod resolve_project {
    use super::*;

    #[test]
    fn omitted_follows_the_source_chats_project_and_a_removed_one_means_no_project() {
        let projects = projects();
        assert_eq!(
            resolve_project(None, None, Some("p1"), &projects),
            Ok(Some("p1".into()))
        );
        assert_eq!(
            resolve_project(None, None, Some("gone"), &projects),
            Ok(None)
        );
        assert_eq!(resolve_project(None, None, None, &projects), Ok(None));
    }

    #[test]
    fn matches_an_id_or_a_unique_name_exactly_and_null_means_no_project() {
        let projects = projects();
        assert_eq!(
            resolve_project(Some(Some("p2")), None, Some("p1"), &projects),
            Ok(Some("p2".into()))
        );
        assert_eq!(
            resolve_project(None, Some("研究"), None, &projects),
            Ok(Some("p1".into()))
        );
        assert_eq!(
            resolve_project(Some(None), None, Some("p1"), &projects),
            Ok(None)
        );
    }

    #[test]
    fn missing_ambiguous_mismatched_and_null_with_a_name_are_errors_not_guesses() {
        let projects = projects();
        let error = |id, name| resolve_project(id, name, None, &projects).unwrap_err();
        assert!(error(None, Some("不存在")).contains("not found"));
        assert!(error(None, Some("周报")).contains("more than one project"));
        assert!(error(Some(Some("p1")), Some("周报")).contains("not found"));
        assert!(error(Some(None), Some("研究")).contains("cannot be combined"));
    }
}

mod resolve_model {
    use super::*;

    #[test]
    fn omitted_follows_the_source_chats_model_or_the_catalog_default() {
        let current = selection("ftai", "glm-5");
        assert_eq!(
            resolve_model(None, None, Some(current.clone()), &catalog()),
            Ok(current)
        );
        assert_eq!(
            resolve_model(None, None, None, &catalog()),
            Ok(selection("ftai", "deepseek-v4-flash"))
        );
        let without_default = ModelCatalog {
            default_orchestrator: None,
            default_selection: None,
            ..catalog()
        };
        assert!(
            resolve_model(None, None, None, &without_default)
                .unwrap_err()
                .contains("no model")
        );
    }

    #[test]
    fn provider_and_model_come_together_and_must_be_in_the_catalog() {
        assert_eq!(
            resolve_model(Some("ftai"), Some("deepseek-v4"), None, &catalog()),
            Ok(selection("ftai", "deepseek-v4"))
        );
        let error = |provider, model| resolve_model(provider, model, None, &catalog()).unwrap_err();
        assert!(error(Some("ftai"), None).contains("together"));
        assert!(error(Some("ftai"), Some("glm-5")).contains("not available"));
        assert!(error(Some("other"), Some("x")).contains("not available"));
    }
}

#[test]
fn the_name_description_and_parameter_schema_are_synced() {
    assert_eq!(CHAT_CREATE_TOOL, "chat_create");
    assert_eq!(
        DESCRIPTION,
        "Immediately create a new top-level user chat and run a self-contained prompt as its first message (only available in main interactive turns; refused in subagents, side chats, and scheduled runs). Use only when the user asks to start a separate user chat (optionally in a given project) and have it work now; use subagent or subagent_fork instead for delegated helpers in the current task, and schedule_create for scheduled or recurring work. Success means only that the first message was queued in the new chat. It does not wait for the reply or return it, and it does not copy this chat's history, attachments, references, or skills. Do not call it again to retry after it succeeded; create another chat only on a new explicit request from the user. Project names, providers, and models must match exactly; never guess or fall back. Do not show internal IDs to the user."
    );
    // 0.12 的 chatCreateTool({}).parameters 经 JSON.stringify
    assert_eq!(
        parameters().to_string(),
        r#"{"type":"object","properties":{"prompt":{"type":"string","description":"The new chat's only first message. It must contain all the context the task needs."},"title":{"type":"string","description":"Optional chat title. Omit to let the chat be titled from its first message."},"project_id":{"oneOf":[{"type":"string"},{"type":"null"}],"description":"Optional exact project ID; null means no project. Omit both project fields to use this chat's project."},"project_name":{"type":"string","description":"Optional project name; must match exactly one project."},"provider":{"type":"string","description":"Optional model route. Give it together with model; omit both to use this chat's model."},"model":{"type":"string","description":"Optional model ID offered by provider."}},"required":["prompt"]}"#
    );
}

#[test]
fn next_selection_prefers_orchestrator_item_over_executor_request_header() {
    let pair = json!({
        "id": "default",
        "planner": { "provider": "ftai", "model": "deepseek-v4", "reasoningEffort": "high" },
        "executor": { "provider": "ftai", "model": "deepseek-v4-flash", "reasoningEffort": "low" },
    });
    let active_events = vec![
        Event::new(
            "model/selection",
            json!({ "provider": "ftai", "model": "deepseek-v4", "reasoningEffort": "high" }),
        ),
        Event::new(SELECTION_EVENT, json!({ "pair": pair })),
        Event::new(
            "request/header",
            json!({ "header": { "config": { "provider": "ftai", "model": "deepseek-v4", "reasoningEffort": "high" } } }),
        ),
        Event::new(PHASE_EVENT, json!({ "phase": "executing" })),
        Event::new(
            "request/header",
            json!({ "header": { "config": { "provider": "ftai", "model": "deepseek-v4-flash", "reasoningEffort": "low" } } }),
        ),
    ];
    assert_eq!(
        next_selection(&active_events),
        Some(Selection {
            provider: "ftai".into(),
            model: "orchestrator:default".into(),
            reasoning_effort: None,
        })
    );
    // 关闭 Orchestrator 后回落到会话当前选择/最后一次请求
    let mut turned_off = active_events;
    turned_off.push(Event::new(SELECTION_EVENT, json!({ "pair": Value::Null })));
    turned_off.push(Event::new(
        "model/selection",
        json!({ "provider": "ftai", "model": "glm-5" }),
    ));
    assert_eq!(
        next_selection(&turned_off),
        Some(selection("ftai", "glm-5"))
    );
}

/// 主对话建在项目「研究」里，以只读预设跑过一轮。
async fn main_in_a_project(h: &Harness) -> String {
    let registry = h.app.context().get(WORKSPACE_REGISTRY).unwrap();
    let (workspace, _) = registry
        .create(&h.root.to_string_lossy(), Some("研究"))
        .await
        .unwrap();
    h.engine
        .create_in_workspace("main", &workspace.workspace_id, None)
        .await
        .unwrap();
    h.turn("main", "hello", Some("read-only")).await;
    workspace.workspace_id
}

/// 让模型调一次 `chat_create`，返回这次调用的结果。
async fn chat_create(h: &Harness, arguments: Value) -> Value {
    h.reply(tool_call("c1", "chat_create", arguments));
    let events = h.turn("main", "make a chat", None).await;
    tool_results(&events).remove(0)
}

/// 新对话的第一轮跑完。
async fn settled(h: &Harness, session_id: &str) -> Vec<Value> {
    let session = h.engine.session(session_id).unwrap().unwrap();
    if session.running() {
        let mut follow = session.follow(-1);
        until_idle(&mut follow).await;
    }
    tokio::time::sleep(Duration::from_millis(50)).await;
    h.events(session_id)
}

/// 用户发来的消息的文字（不含运行环境等注入）。
fn texts(events: &[Value]) -> Vec<String> {
    events
        .iter()
        .filter(|event| {
            event["type"] == "user/message" && event["data"]["source"]["kind"] == "user"
        })
        .map(|event| {
            event["data"]["content"][0]["text"]
                .as_str()
                .unwrap()
                .to_owned()
        })
        .collect()
}

#[tokio::test]
async fn creates_a_chat_with_the_sources_project_model_and_preset_and_gives_its_id_only_to_the_interface()
 {
    let h = harness().await;
    let workspace = main_in_a_project(&h).await;
    let result = chat_create(&h, json!({ "prompt": "  整理本周的周报  " })).await;

    assert_eq!(result["message"]["isError"], false);
    assert_eq!(
        result["message"]["content"][0]["text"],
        r#"{"status":"created","chatCreated":true}"#
    );
    let id = result["meta"]["sessionId"].as_str().unwrap().to_owned();
    let events = settled(&h, &id).await;
    assert_eq!(texts(&events), ["整理本周的周报"]);
    let selection = events
        .iter()
        .rfind(|event| event["type"] == "model/selection")
        .unwrap();
    assert_eq!(
        selection["data"],
        json!({ "provider": PROVIDER, "model": MODEL, "reasoningEffort": "low" })
    );
    let session = h.engine.session(&id).unwrap().unwrap();
    let typed = session.viewed_events();
    assert_eq!(Knobs::fold(&typed).derive(), "read-only");
    let registry = h.app.context().get(WORKSPACE_REGISTRY).unwrap();
    let snapshot = registry.snapshot().unwrap();
    let project = snapshot
        .workspaces
        .iter()
        .find(|candidate| candidate.workspace_id == workspace)
        .unwrap();
    assert!(project.session_ids.contains(&id));
}

#[tokio::test]
async fn an_explicit_model_and_no_project_are_used_as_given() {
    let h = harness().await;
    let workspace = main_in_a_project(&h).await;
    let result = chat_create(
        &h,
        json!({ "prompt": "go", "project_id": null, "provider": PROVIDER, "model": OTHER_MODEL }),
    )
    .await;
    let id = result["meta"]["sessionId"].as_str().unwrap().to_owned();
    let events = settled(&h, &id).await;
    let selection = events
        .iter()
        .rfind(|event| event["type"] == "model/selection")
        .unwrap();
    assert_eq!(
        selection["data"],
        json!({ "provider": PROVIDER, "model": OTHER_MODEL })
    );
    let registry = h.app.context().get(WORKSPACE_REGISTRY).unwrap();
    let snapshot = registry.snapshot().unwrap();
    assert!(snapshot.workspaces.iter().all(|candidate| {
        candidate.workspace_id != workspace || !candidate.session_ids.contains(&id)
    }));
}

#[tokio::test]
async fn project_id_is_trimmed_and_blank_project_id_is_rejected() {
    let h = harness().await;
    let workspace = main_in_a_project(&h).await;
    let padded = format!("  {workspace}  ");
    let created = chat_create(&h, json!({ "prompt": "go", "project_id": padded })).await;
    assert_eq!(created["message"]["isError"], false);
    let id = created["meta"]["sessionId"].as_str().unwrap().to_owned();
    settled(&h, &id).await;
    let registry = h.app.context().get(WORKSPACE_REGISTRY).unwrap();
    let snapshot = registry.snapshot().unwrap();
    let project = snapshot
        .workspaces
        .iter()
        .find(|candidate| candidate.workspace_id == workspace)
        .unwrap();
    assert!(project.session_ids.contains(&id));

    let blank = chat_create(&h, json!({ "prompt": "go", "project_id": "   " })).await;
    assert_eq!(blank["message"]["isError"], true);
    assert_eq!(
        blank["message"]["content"][0]["text"],
        "Error: project_id must not be empty"
    );
}

#[tokio::test]
async fn a_given_title_names_the_chat_between_choosing_its_model_and_its_preset() {
    let h = harness().await;
    main_in_a_project(&h).await;
    let result = chat_create(&h, json!({ "prompt": "整理周报", "title": "  本周周报  " })).await;
    assert_eq!(result["message"]["isError"], false);
    let id = result["meta"]["sessionId"].as_str().unwrap().to_owned();
    let events = settled(&h, &id).await;
    let titles: Vec<&Value> = events
        .iter()
        .filter(|event| event["type"] == "session/title")
        .collect();
    // 之后不再自动起标题由核心保证（crates/agent/tests/title.rs），这里的组合没有起标题的插件
    assert_eq!(titles.len(), 1);
    assert_eq!(
        titles[0]["data"],
        json!({ "title": "本周周报", "messageSeqs": [], "source": { "kind": "user" } })
    );
    // 同 0.12 的顺序：选模型、改名，之后才是权限预设
    let kinds: Vec<&str> = events
        .iter()
        .map(|event| event["type"].as_str().unwrap())
        .collect();
    let selected = kinds
        .iter()
        .position(|kind| *kind == "model/selection")
        .unwrap();
    assert_eq!(kinds[selected + 1], "session/title");
    let session = h.engine.session(&id).unwrap().unwrap();
    assert_eq!(Knobs::fold(&session.viewed_events()).derive(), "read-only");
    let row = h
        .engine
        .catalog()
        .into_iter()
        .find(|row| row.id == id)
        .unwrap();
    assert_eq!(row.title.as_deref(), Some("本周周报"));
}

#[tokio::test]
async fn bad_arguments_unmatched_projects_and_models_create_nothing() {
    let h = harness().await;
    main_in_a_project(&h).await;
    for (arguments, error) in [
        (
            json!({ "prompt": "   " }),
            "Error: prompt must not be empty",
        ),
        (
            json!({ "prompt": "hi", "title": " " }),
            "Error: title must not be empty",
        ),
        (
            json!({ "prompt": "hi", "project_name": "周报" }),
            "Error: project \"周报\" not found",
        ),
        (
            json!({ "prompt": "hi", "provider": PROVIDER, "model": "nope" }),
            "Error: model \"nope\" is not available from provider \"gateway\"",
        ),
        (
            json!({ "prompt": "hi", "provider": PROVIDER }),
            "Error: provider and model must be given together",
        ),
    ] {
        let result = chat_create(&h, arguments).await;
        assert_eq!(result["message"]["content"][0]["text"], error);
        assert_eq!(result["message"]["isError"], true);
    }
    let invalid = chat_create(&h, json!({ "prompt": 1 })).await;
    assert_eq!(invalid["error"]["code"], "INVALID_ARGS");
    // 只有主对话
    let ids: Vec<String> = h.engine.catalog().into_iter().map(|row| row.id).collect();
    assert_eq!(ids, ["main"]);
}

#[tokio::test]
async fn a_scheduled_run_cannot_create_chats() {
    let h = harness().await;
    main_in_a_project(&h).await;
    h.reply(tool_call("c1", "chat_create", json!({ "prompt": "go" })));
    let session = h.engine.session("main").unwrap().unwrap();
    let mut follow = session.follow(session.events_json().len() as i64 - 1);
    turn::deliver(
        &h.engine,
        "main",
        vec![json!({ "type": "text", "text": "the reminder" })],
        json!({ "kind": "schedule" }),
    )
    .unwrap();
    let events = until_idle(&mut follow).await;
    assert_eq!(
        tool_results(&events)[0]["message"]["content"][0]["text"],
        "Error: chat_create is not available in a scheduled run"
    );
}
