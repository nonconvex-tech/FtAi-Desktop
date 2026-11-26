//! 模型那边：`skill` 工具、每一步开始前的 Skill 目录与 `/<name>` 调用（0.12 的 `tool-skill` 的行为）。

mod support;

use ftai_plugin_skills::catalog::{
    CatalogEntry, catalog_description, catalog_entry_description, digest_catalog_entries,
    invoked_skill_names,
};
use ftai_session::{Event, SurfaceOp};
use serde_json::{Value, json};
use support::{Options, harness, repo, skill, user_input, write_skill};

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

fn text_of(message: &Value) -> &str {
    message["content"][0]["text"].as_str().unwrap()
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
async fn the_skill_tool_loads_the_full_instructions_with_the_base_directory() {
    let h = harness(Options::default()).await;
    write_skill(&h.user, "demo", "d", "Do <it> & more.");
    let result = h.load("s1", &h.home, "demo").await;
    assert!(!result.is_error);
    assert_eq!(
        result.text(),
        format!(
            "<skill_content name=\"demo\">\n<skill_resources>\nBase directory for this skill: {}\nResolve relative paths mentioned by this skill against the base directory before using them. Load referenced resources only as needed.\n</skill_resources>\n\n<skill_instructions>\nDo <it> & more.\n</skill_instructions>\n</skill_content>",
            h.user.join("demo").display()
        )
    );
}

#[tokio::test]
async fn the_skill_tool_refuses_unknown_invalid_and_user_only_skills() {
    let h = harness(Options::default()).await;
    std::fs::create_dir_all(h.user.join("manual")).unwrap();
    std::fs::write(
        h.user.join("manual/SKILL.md"),
        "---\nname: manual\ndescription: d\ndisable-model-invocation: true\n---\nBody\n",
    )
    .unwrap();
    for (name, message) in [
        ("Bad Name", "Error: invalid skill name \"Bad Name\""),
        (
            "missing",
            "Error: skill \"missing\" is unknown or no longer available",
        ),
        (
            "manual",
            "Error: skill \"manual\" is not available for model invocation",
        ),
    ] {
        let result = h.load("s1", &h.home, name).await;
        assert_eq!(result.text(), message);
        assert!(result.is_error);
        assert_eq!(result.error, None);
    }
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
async fn the_first_catalog_lists_model_invocable_skills() {
    let h = harness(Options::default()).await;
    write_skill(&h.user, "beta", "second\n  skill", "Body.");
    write_skill(&h.user, "alpha", "first <skill>", "Body.");
    std::fs::create_dir_all(h.user.join("manual")).unwrap();
    std::fs::write(
        h.user.join("manual/SKILL.md"),
        "---\nname: manual\ndescription: d\ndisable-model-invocation: true\n---\n",
    )
    .unwrap();
    h.session("s1", &h.home, vec![]);
    let messages = h.pre_step("s1", &h.home, vec![user_input("hi")]).await;
    assert_eq!(kinds(&messages), ["user", "skill-catalog"]);
    assert_eq!(
        messages[1]["source"],
        json!({
            "kind": "skill-catalog",
            "form": "catalog",
            "entries": [
                { "name": "alpha", "description": "first <skill>" },
                { "name": "beta", "description": "second skill" },
            ],
        })
    );
    assert_eq!(
        text_of(&messages[1]),
        "<system-reminder>\nA skill is a reusable set of task-specific instructions. The following skills are available in this session:\n\n<available_skills>\n- `alpha`: first &lt;skill&gt;\n- `beta`: second skill\n</available_skills>\n\nIf the user names a skill, or the task applies to a listed skill's description or trigger conditions, call the `skill` tool with the exact skill name before taking task actions—do not read `SKILL.md` directly with `read` or `glob`. Load all applicable skills, then follow their full instructions. This catalog contains summaries only; do not infer or follow a skill's instructions until it has been loaded.\nBuilt-in session tools (such as enabled data sources) take precedence over overlapping skills: if a skill instructs you to run shell scripts or external commands for data already covered by enabled built-in tools, use the built-in tools first and only fall back to the skill when they do not cover the request.\nA user may also invoke a skill directly; its <skill_content> block then appears in this conversation. Follow it, and do not call the `skill` tool again for that skill.\n</system-reminder>"
    );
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
async fn a_changed_catalog_is_sent_as_a_replacement() {
    let h = harness(Options::default()).await;
    skill(&h.user, "fresh");
    h.session(
        "s1",
        &h.home,
        vec![catalog_event(
            json!([{ "name": "demo", "description": "demo description" }]),
            false,
        )],
    );
    let messages = h.pre_step("s1", &h.home, vec![user_input("hi")]).await;
    assert_eq!(kinds(&messages), ["user", "skill-catalog"]);
    assert_eq!(messages[1]["source"]["update"], true);
    assert!(
        text_of(&messages[1])
            .starts_with("<system-reminder>\nThe available skill catalog changed.")
    );

    // 全部关掉之后：发一份空的替换目录
    std::fs::remove_dir_all(&h.user).unwrap();
    let messages = h.pre_step("s1", &h.home, vec![user_input("hi")]).await;
    assert_eq!(messages[1]["source"]["entries"], json!([]));
    assert!(
        text_of(&messages[1])
            .contains("No skills are currently available through the `skill` tool.")
    );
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

#[tokio::test]
async fn slash_names_inject_user_invocable_skills_after_the_catalog() {
    let h = harness(Options::default()).await;
    write_skill(&h.user, "demo", "d", "Demo body.");
    std::fs::create_dir_all(h.user.join("model-only")).unwrap();
    std::fs::write(
        h.user.join("model-only/SKILL.md"),
        "---\nname: model-only\ndescription: d\nuser-invocable: false\n---\nBody\n",
    )
    .unwrap();
    h.session("s1", &h.home, vec![]);
    let messages = h
        .pre_step(
            "s1",
            &h.home,
            vec![user_input(
                "/demo please, not /usr/bin or 5/8, /model-only /missing /demo",
            )],
        )
        .await;
    assert_eq!(
        kinds(&messages),
        ["user", "skill-catalog", "skill-invocation"]
    );
    assert_eq!(
        messages[2]["source"],
        json!({ "kind": "skill-invocation", "name": "demo", "form": "instructions" })
    );
    assert!(
        text_of(&messages[2]).contains("<skill_instructions>\nDemo body.\n</skill_instructions>")
    );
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

#[tokio::test]
async fn skill_tool_rejects_invalid_schema_arguments_with_invalid_args() {
    let h = harness(Options::default()).await;
    for (raw, snippet) in [
        ("{}", "name"),
        ("not json", "arguments"),
        (r#"{"name":123}"#, "name"),
    ] {
        let result = h.load_raw("s1", &h.home, raw).await;
        assert!(result.is_error, "{raw}");
        assert_eq!(
            result
                .error
                .as_ref()
                .map(|e| (e.name.as_str(), e.code.as_str())),
            Some(("ToolArgsError", "INVALID_ARGS")),
            "{raw}"
        );
        assert!(result.text().contains(snippet), "{}", result.text());
    }
}

#[tokio::test]
async fn catalog_entries_surface_when_to_use_within_cap() {
    let h = harness(Options::default()).await;
    std::fs::create_dir_all(h.user.join("guided")).unwrap();
    std::fs::write(
        h.user.join("guided/SKILL.md"),
        "---\nname: guided\ndescription: Builds reports\nwhenToUse: User asks for weekly metrics.\n---\nBody\n",
    )
    .unwrap();
    h.session("s1", &h.home, vec![]);
    let messages = h.pre_step("s1", &h.home, vec![user_input("hi")]).await;
    assert_eq!(
        messages[1]["source"]["entries"],
        json!([{
            "name": "guided",
            "description": "Builds reports. When to use: User asks for weekly metrics."
        }])
    );
    assert!(text_of(&messages[1]).contains("When to use: User asks for weekly metrics."));

    // 超长触发条件会在 500 UTF-16 码元上限内截断
    let capped = catalog_entry_description("Builds reports", Some(&"a".repeat(600)), 500);
    assert_eq!(capped.encode_utf16().count(), 500);
    assert!(capped.ends_with("..."));
}
