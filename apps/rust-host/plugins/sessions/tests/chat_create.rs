//! `chat_create`（由 0.12 的 `chat-create.test.ts` 翻译）：项目的解析（精确匹配、省略时沿用来源对话），
//! 以及新对话沿用的模型选择。

use ftai_agent::orchestrator::{PHASE_EVENT, SELECTION_EVENT};
use ftai_plugin_sessions::chat_create::{Project, Selection, next_selection, resolve_project};
use ftai_session::Event;
use serde_json::{Value, json};

fn projects() -> Vec<Project> {
    [("p1", "研究"), ("p2", "周报"), ("p3", "周报")]
        .into_iter()
        .map(|(id, title)| Project {
            id: id.into(),
            title: title.into(),
        })
        .collect()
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
