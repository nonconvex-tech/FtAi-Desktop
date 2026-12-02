//! 模型那边：`skill` 工具按会话目录找项目 Skill、每一步开始前的 Skill 目录何时发送与 `/<name>` 的识别（0.12 的 `tool-skill` 的行为）。

mod support;

use ftai_plugin_skills::catalog::{
    CatalogEntry, catalog_description, digest_catalog_entries, invoked_skill_names,
};
use ftai_session::{Event, SurfaceOp};
use serde_json::{Value, json};
use support::{Options, harness, repo, skill, user_input};

fn kinds(messages: &[Value]) -> Vec<String> {
    messages
        .iter()
        .map(|message| {
            message["source"]["kind"]
                .as_str()
                .unwrap_or_default()
                .to_owned()
        })
        .collect()
}

/// 会话日志里的一条目录消息（0.12 写下的形状）。
fn catalog_event(entries: Value, update: bool) -> Event {
    let mut source = json!({ "kind": "skill-catalog", "form": "catalog" });
    if update {
        source["update"] = json!(true);
    }
    source["entries"] = entries;
    Event::surface(
        "user/message",
        json!({ "content": [{ "type": "text", "text": "catalog" }], "source": source, "role": "user", "id": "m0" }),
    )
}

#[tokio::test]
async fn project_skills_follow_the_session_cwd() {
    let h = harness(Options::default()).await;
    let repo = repo(&h.home, "repo");
    skill(&repo.join(".ftai/skills"), "project-skill");
    assert!(!h.load("s1", &repo, "project-skill").await.is_error);
    assert!(h.load("s1", &h.home, "project-skill").await.is_error);
}

#[tokio::test]
async fn no_catalog_is_sent_while_there_are_no_skills_and_none_was_sent() {
    let h = harness(Options::default()).await;
    h.session("s1", &h.home, vec![]);
    let messages = h.pre_step("s1", &h.home, vec![user_input("hi")]).await;
    assert_eq!(kinds(&messages), ["user"]);
}

#[tokio::test]
async fn a_visible_identical_catalog_is_not_repeated() {
    let h = harness(Options::default()).await;
    skill(&h.user, "demo");
    h.session(
        "s1",
        &h.home,
        vec![catalog_event(
            json!([{ "name": "demo", "description": "demo description" }]),
            false,
        )],
    );
    let messages = h.pre_step("s1", &h.home, vec![user_input("hi")]).await;
    assert_eq!(kinds(&messages), ["user"]);
}

#[tokio::test]
async fn a_catalog_compacted_out_of_view_is_sent_again() {
    let h = harness(Options::default()).await;
    skill(&h.user, "demo");
    let checkpoint = Event {
        surface_op: Some(SurfaceOp::Replace {
            start_seq: 0,
            end_seq: 1,
        }),
        ..Event::new(
            "user/message",
            json!({ "content": [{ "type": "text", "text": "summary" }], "source": { "kind": "compaction" }, "role": "user", "id": "m2" }),
        )
    };
    h.session(
        "s1",
        &h.home,
        vec![
            catalog_event(
                json!([{ "name": "demo", "description": "demo description" }]),
                false,
            ),
            Event::surface(
                "user/message",
                serde_json::from_value(user_input("hi")).unwrap(),
            ),
            checkpoint,
        ],
    );
    let messages = h.pre_step("s1", &h.home, vec![user_input("again")]).await;
    assert_eq!(kinds(&messages), ["user", "skill-catalog"]);
    // 发过、只是看不见了：按替换目录发
    assert_eq!(messages[1]["source"]["update"], true);
}

#[test]
fn slash_gestures_need_whitespace_on_both_sides() {
    let messages = [
        user_input("/alpha and /beta-two\t/alpha /a/b x/c /bad- /Upper /end"),
        json!({ "content": [{ "type": "text", "text": "/forged" }], "source": { "kind": "skill-catalog" } }),
    ];
    assert_eq!(invoked_skill_names(&messages), ["alpha", "beta-two", "end"]);
}

#[test]
fn catalog_descriptions_are_cut_at_the_limit_with_an_ellipsis() {
    assert_eq!(catalog_description("a  b\nc", 500), "a b c");
    assert_eq!(catalog_description(&"x".repeat(10), 8), "xxxxx...");
    assert_eq!(catalog_description(&"x".repeat(8), 8), "xxxxxxxx");
}

#[test]
fn catalog_digests_follow_the_entries() {
    let entries = |description: &str| {
        vec![CatalogEntry {
            name: "demo".into(),
            description: description.into(),
        }]
    };
    // Node 里 sha256(JSON.stringify(["demo","d"])) 的值，与 0.12 的算法相同
    assert_eq!(
        digest_catalog_entries(&entries("d")),
        "010313890f6ddf959620349bd5049f0397deffb43ec9b9ef7c502a42d2213ea3"
    );
    assert_ne!(
        digest_catalog_entries(&entries("d")),
        digest_catalog_entries(&entries("e"))
    );
}
