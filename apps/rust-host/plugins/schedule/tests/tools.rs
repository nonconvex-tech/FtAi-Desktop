//! 由 0.12 的 `packages/plugins/schedule/tests/tools.test.ts` 逐例翻译：模型的四个定时工具怎么建、列、改、删，参数 schema 与
//! schema 表达不了的约束怎么拒绝，存储失败时不暴露细节。工具名字、说明与 schema 的逐字比对在 `tools_definitions.rs`，不重复。
//!
//! 调用直接走 `schedule_tools` 给出的执行者（0.12 是 `ctx.tools.execute`），调用方的会话是 `AgentRef.id`。0.12 的
//! `result.value` 在 Rust 里是结果唯一的文本块解析出的 JSON；给模型的文本逐字比对的地方照 0.12 的 `JSON.stringify`
//! 写出（键的顺序也算，用 Electron 跑 0.12 源码核对过）。0.12 只断言 `isError` 的地方另外断言错误码是 `INVALID_ARGS`
//! （0.12 的 `tools` 参数不合 schema 时的码）。it.each 的每一行各用一个新的宿主，在一个用例里逐行跑。
//!
//! 0.12 的 41 个用例（it.each 算一个）翻了 35 个，其中 6 个只翻一半（见下）。
//!
//! 没翻的：
//! - `registers the four tools only in the mounting Agent scope`，以及 `cannot reach the tools from another Agent…`、
//!   `rejects another Agent using %s`、`rejects another Agent updating a reminder` 里「别的 agent 调用是 `isError`」的断言：
//!   0.12 测试只在一个 agent 的作用域里挂工具；Rust 的工具注册在全局，每次调用都作用于调用方自己的会话（0.12 生产里按
//!   预设给每个 agent 挂，也是这样）。这几个用例只翻「动不到别的会话的任务」那一半。
//! - `refuses a call dispatched without a caller Agent in every tool`：Rust 的 `ToolExecution.agent` 是必填的。
//! - 中途取消（AbortSignal）的 3 个用例：Rust 不移植。
//! - `presents management calls…` 里的 `presentCall`：Rust 不移植，只翻「结果是一个无损的 JSON 文本块」那一半。
//! - `contains storage failure and unregisters all tools on scope disposal` 里作用域撤销的一半：工具的注册与撤销在插件的
//!   上下文里（`registry.register`），不在这里。
//! - `withholds storage details from an update read failure`，以及 `withholds storage details from list and delete
//!   failures…` 里读失败的一半（0.12 用 `vi.spyOn(service, 'list').mockRejectedValueOnce(…)` 造）：Rust 从内存读，读不会
//!   失败。
//!
//! 换了注入点的：
//! - 0.12 的 `pool.failNextWrites = 1`（存储写失败）：这里让 `schedule.json` 的路径被一个非空目录占着，存储整份写到临时文件
//!   再改名时失败，内存里的状态回到写之前（之后的读都在内存里）。
mod support;

use std::path::{Path, PathBuf};
use std::sync::Arc;

use ftai_agent::registry::{Tool, ToolContent, ToolResult};
use ftai_ext::{AgentRef, ToolExecution, ToolSchema};
use ftai_plugin_schedule::rules::{self, MAX_TITLE_LENGTH, REQUIRED_TITLE_MESSAGE, ScheduleRecord};
use ftai_plugin_schedule::service::{Failure, Schedule};
use ftai_plugin_schedule::store::{Status, Store, Task};
use ftai_plugin_schedule::time::parse_canonical_instant;
use ftai_plugin_schedule::tools::schedule_tools;
use serde_json::{Value, json};
use support::{FakeSessions, TestClock, catalog_json, open, storages};

/// 调用工具的 agent 的会话（0.12 的 `agentFor(ctx)` 默认 id）。
const SESSION: &str = "original";
const INTERNAL_ERROR: &str =
    r#"{"code":"internal_error","message":"The schedule operation failed."}"#;

struct Host {
    home: tempfile::TempDir,
    sessions: Arc<FakeSessions>,
    schedule: Arc<Schedule>,
    tools: Vec<Tool>,
}

impl Host {
    async fn execute(&self, name: &str, arguments: Value) -> ToolResult {
        self.execute_as(name, arguments, SESSION).await
    }

    async fn execute_as(&self, name: &str, arguments: Value, session_id: &str) -> ToolResult {
        let exec = ToolExecution {
            root_call_id: None,
            token: "test-token".into(),
            call_id: "schedule-call".into(),
            name: name.into(),
            arguments: arguments.to_string(),
            agent: AgentRef {
                id: session_id.into(),
                cwd: None,
            },
            model: None,
        };
        self.tool(name).executor.execute(exec, PathBuf::new()).await
    }

    fn tool(&self, name: &str) -> &Tool {
        self.tools
            .iter()
            .find(|tool| tool.schema.name == name)
            .unwrap_or_else(|| panic!("missing Schedule tool {name}"))
    }

    fn schema(&self, name: &str) -> &ToolSchema {
        &self.tool(name).schema
    }

    /// 调用方会话里进行中的任务（0.12 的 `service.list({ sessionId })`）。
    fn list(&self) -> Vec<ScheduleRecord> {
        self.schedule.list(SESSION).unwrap()
    }

    async fn create(&self, session_id: &str, request: Value) -> ScheduleRecord {
        self.schedule.create(session_id, &request).await.unwrap()
    }

    fn resolved(&self) -> Vec<String> {
        self.sessions.resolved.lock().unwrap().clone()
    }

    /// 目录里的一项（0.12 的 `{ ...record, sessionId, status: 'active' }`）。
    fn catalog_entry(record: &ScheduleRecord) -> Value {
        let mut entry = record.to_json();
        entry.insert("sessionId".into(), SESSION.into());
        entry.insert("status".into(), "active".into());
        Value::Object(entry)
    }
}

/// 起了定时投递的宿主。
fn setup() -> Host {
    setup_with(&[])
}

/// `tasks` 是服务起来之前已经存下的任务。
fn setup_with(tasks: &[Task]) -> Host {
    let home = tempfile::tempdir().unwrap();
    if !tasks.is_empty() {
        let store = Store::open(&storages(home.path())).unwrap();
        for task in tasks {
            store.put(task).unwrap();
        }
    }
    let clock = TestClock::at("2026-09-16T00:00:00.000Z");
    let sessions = FakeSessions::new();
    let schedule = open(home.path(), clock, sessions.clone());
    let tools = schedule_tools(Arc::downgrade(&schedule));
    Host {
        home,
        sessions,
        schedule,
        tools,
    }
}

/// 给模型的文本：结果不是失败，内容恰好是一个文本块。
#[track_caller]
fn text(result: &ToolResult) -> &str {
    assert!(!result.is_error, "tool failed: {}", result.text());
    match result.content.as_slice() {
        [ToolContent::Text { text }] => text,
        other => panic!("expected one text block, got {other:?}"),
    }
}

/// 0.12 的 `result.value`：文本块里的 JSON。
#[track_caller]
fn value(result: &ToolResult) -> Value {
    serde_json::from_str(text(result)).unwrap()
}

/// 0.12 的 `isError` 为 true：参数不合 schema。
#[track_caller]
fn assert_invalid_args(result: &ToolResult) {
    assert!(
        result.is_error,
        "expected a failed call, got {}",
        result.text()
    );
    assert_eq!(
        result.error.as_ref().map(|error| error.code.as_str()),
        Some("INVALID_ARGS")
    );
}

/// vitest 的 `toMatchObject`：对象只比期望里有的键，数组长度相同、逐项比。
fn matches(actual: &Value, expected: &Value) -> bool {
    match (actual, expected) {
        (Value::Object(actual), Value::Object(expected)) => expected
            .iter()
            .all(|(key, value)| actual.get(key).is_some_and(|field| matches(field, value))),
        (Value::Array(actual), Value::Array(expected)) => {
            actual.len() == expected.len()
                && actual
                    .iter()
                    .zip(expected)
                    .all(|(item, value)| matches(item, value))
        }
        _ => actual == expected,
    }
}

#[track_caller]
fn assert_matches(actual: &Value, expected: &Value) {
    assert!(
        matches(actual, expected),
        "{actual:#}\ndoes not match\n{expected:#}"
    );
}

fn ms(text: &str) -> i64 {
    parse_canonical_instant(text).unwrap_or_else(|| panic!("not a canonical instant: {text}"))
}

/// 让存储之后的写失败（0.12 的 `pool.failNextWrites = 1`）：`schedule.json` 的路径被非空目录占着，改名过去失败。
fn fail_writes(home: &Path) {
    let path = storages(home).join("schedule.json");
    if path.is_file() {
        std::fs::remove_file(&path).unwrap();
    }
    std::fs::create_dir_all(path.join("occupied")).unwrap();
}

// ── 调用方 ──────────────────────────────────────────────────────────────────

#[tokio::test(start_paused = true)]
async fn refuses_every_tool_for_a_delegated_child_caller() {
    let host = setup();
    host.sessions.set_delegated("delegated-child");
    let cases = [
        (
            "schedule_create",
            json!({ "prompt": "Check", "after_seconds": 60, "title": "Check" }),
        ),
        ("schedule_list", json!({})),
        ("schedule_delete", json!({ "id": "task-1" })),
        (
            "schedule_update",
            json!({ "id": "task-1", "title": "Check" }),
        ),
    ];
    for (name, arguments) in cases {
        let result = host.execute_as(name, arguments, "delegated-child").await;
        assert_eq!(
            text(&result),
            r#"{"code":"subagent_session","message":"A delegated subagent cannot use reminders."}"#,
            "{name}"
        );
    }
}

// ── 建与列 ──────────────────────────────────────────────────────────────────

#[tokio::test(start_paused = true)]
async fn creates_and_lists_a_lossless_daily_json_rule_rather_than_a_one_shot() {
    let host = setup();
    let created = host
        .execute(
            "schedule_create",
            json!({
                "prompt": "  Daily\n\"quoted\"  ", "title": "Daily",
                "daily": { "time": "23:00:00.12", "time_zone": "Asia/Shanghai" },
            }),
        )
        .await;
    let records = host.list();
    assert_eq!(records.len(), 1);
    let id = &records[0].id;
    assert_eq!(
        value(&created),
        json!({
            "id": id, "kind": "daily", "title": "Daily", "prompt": "Daily\n\"quoted\"", "time": "23:00:00.120",
            "timeZone": "Asia/Shanghai", "scheduledAt": "2026-09-16T15:00:00.120Z", "state": "scheduled", "deliveryMode": "host",
        })
    );
    let view = format!(
        r#"{{"id":"{id}","kind":"daily","title":"Daily","prompt":"Daily\n\"quoted\"","time":"23:00:00.120","timeZone":"Asia/Shanghai","scheduledAt":"2026-09-16T15:00:00.120Z","state":"scheduled","deliveryMode":"host"}}"#
    );
    assert_eq!(text(&created), view);
    let listed = host.execute("schedule_list", json!({})).await;
    assert_eq!(value(&listed), json!([value(&created)]));
    assert_eq!(text(&listed), format!("[{view}]"));
    assert_eq!(
        catalog_json(&host.schedule),
        vec![Host::catalog_entry(&records[0])]
    );
    assert!(host.resolved().is_empty());
}

#[tokio::test(start_paused = true)]
async fn creates_a_weekly_json_rule_with_normalized_weekdays_and_a_distinct_next_target() {
    let host = setup();
    let created = host
        .execute(
            "schedule_create",
            json!({
                "prompt": "  Weekly\n\"quoted\"  ", "title": "Weekly",
                "weekly": { "time": "09:00:00.12", "time_zone": "Asia/Shanghai", "weekdays": [3, 1] },
            }),
        )
        .await;
    let records = host.list();
    assert_eq!(records.len(), 1);
    let id = &records[0].id;
    assert_eq!(
        value(&created),
        json!({
            "id": id, "kind": "weekly", "title": "Weekly", "prompt": "Weekly\n\"quoted\"", "time": "09:00:00.120",
            "timeZone": "Asia/Shanghai", "weekdays": [1, 3], "scheduledAt": "2026-09-16T01:00:00.120Z",
            "state": "scheduled", "deliveryMode": "host",
        })
    );
    assert_eq!(
        text(&created),
        format!(
            r#"{{"id":"{id}","kind":"weekly","title":"Weekly","prompt":"Weekly\n\"quoted\"","time":"09:00:00.120","timeZone":"Asia/Shanghai","weekdays":[1,3],"scheduledAt":"2026-09-16T01:00:00.120Z","state":"scheduled","deliveryMode":"host"}}"#
        )
    );
    let listed = host.execute("schedule_list", json!({})).await;
    assert_eq!(value(&listed), json!([value(&created)]));
    assert_eq!(
        catalog_json(&host.schedule),
        vec![Host::catalog_entry(&records[0])]
    );
    assert!(host.resolved().is_empty());
}

#[tokio::test(start_paused = true)]
async fn accepts_a_supplied_title_in_the_tool_schema_and_returns_it_in_the_create_and_list_views() {
    let host = setup();
    let parameters = &host.schema("schedule_create").parameters;
    assert_eq!(parameters["properties"]["title"]["type"], "string");
    assert!(
        parameters["properties"]["title"]["description"]
            .as_str()
            .unwrap()
            .contains("task card")
    );
    let required = parameters["required"].as_array().unwrap();
    assert!(required.contains(&json!("prompt")) && required.contains(&json!("title")));
    let created = host
        .execute(
            "schedule_create",
            json!({ "prompt": "Check the queue\nand the backlog", "title": "  Queue check  ", "every_seconds": 300 }),
        )
        .await;
    assert_matches(
        &value(&created),
        &json!({ "title": "Queue check", "prompt": "Check the queue\nand the backlog" }),
    );
    assert_matches(
        &value(&host.execute("schedule_list", json!({})).await),
        &json!([{ "title": "Queue check" }]),
    );
}

#[tokio::test(start_paused = true)]
async fn rejects_a_missing_title_in_the_create_tool_before_storing_a_task() {
    let host = setup();
    let result = host
        .execute(
            "schedule_create",
            json!({ "prompt": "Keep", "after_seconds": 60 }),
        )
        .await;
    assert_invalid_args(&result);
    assert!(host.list().is_empty());
}

#[tokio::test(start_paused = true)]
async fn refuses_an_invalid_title_before_storing_a_task() {
    let too_long = format!("title must be at most {MAX_TITLE_LENGTH} characters.");
    let cases = [
        ("   ".to_owned(), REQUIRED_TITLE_MESSAGE),
        ("x".repeat(MAX_TITLE_LENGTH + 1), too_long.as_str()),
    ];
    for (title, message) in cases {
        let host = setup();
        let result = host
            .execute(
                "schedule_create",
                json!({ "prompt": "Keep", "after_seconds": 60, "title": title }),
            )
            .await;
        assert_eq!(
            value(&result),
            json!({ "code": "invalid_prompt", "message": message })
        );
        assert!(host.list().is_empty());
    }
}

#[tokio::test(start_paused = true)]
async fn rejects_a_missing_blank_or_over_long_title_at_the_shared_service() {
    let too_long = format!("title must be at most {MAX_TITLE_LENGTH} characters.");
    let cases = [
        (None, REQUIRED_TITLE_MESSAGE),
        (Some("   ".to_owned()), REQUIRED_TITLE_MESSAGE),
        (
            Some(format!("{}y", "x".repeat(MAX_TITLE_LENGTH))),
            too_long.as_str(),
        ),
    ];
    for (title, expected) in cases {
        let host = setup();
        let mut request = json!({ "prompt": "Keep", "after_seconds": 60 });
        if let Some(title) = &title {
            request["title"] = title.clone().into();
        }
        match host.schedule.create(SESSION, &request).await {
            Err(Failure::Input { code, message }) => {
                assert_eq!(
                    (code, message.as_str()),
                    ("invalid_prompt", expected),
                    "{title:?}"
                )
            }
            other => panic!("expected invalid_prompt for {title:?}, got {other:?}"),
        }
        assert!(host.list().is_empty());
    }
}

// ── 每周 ────────────────────────────────────────────────────────────────────

#[tokio::test(start_paused = true)]
async fn refuses_invalid_weekday_sets_before_storing_a_weekly_task() {
    let cases = [
        ("empty set", json!([])),
        ("out-of-range weekday", json!([0])),
        ("weekday above Sunday", json!([8])),
        ("duplicate weekday", json!([2, 2])),
    ];
    for (label, weekdays) in cases {
        let host = setup();
        let result = host
            .execute(
                "schedule_create",
                json!({
                    "prompt": "Invalid weekdays", "title": "Invalid weekdays",
                    "weekly": { "time": "09:00:00", "time_zone": "UTC", "weekdays": weekdays },
                }),
            )
            .await;
        assert_eq!(value(&result)["code"], "invalid_rule", "{label}");
        assert!(host.list().is_empty(), "{label}");
    }
}

#[tokio::test(start_paused = true)]
async fn rejects_non_integer_weekdays_at_the_tool_parameter_schema() {
    let cases = [
        ("non-integer weekday", json!([1.5])),
        ("string weekday", json!(["1"])),
        ("null weekday", json!([null])),
    ];
    for (label, weekdays) in cases {
        let host = setup();
        let result = host
            .execute(
                "schedule_create",
                json!({
                    "prompt": "Invalid weekdays", "title": "Invalid weekdays",
                    "weekly": { "time": "09:00:00", "time_zone": "UTC", "weekdays": weekdays },
                }),
            )
            .await;
        assert_invalid_args(&result);
        assert!(host.list().is_empty(), "{label}");
    }
}

#[tokio::test(start_paused = true)]
async fn rejects_malformed_weekly_json_arguments_before_creation() {
    let cases = [
        json!(null),
        json!("09:00:00"),
        json!({}),
        json!({ "time": "09:00:00" }),
        json!({ "time": "09:00:00", "time_zone": "UTC" }),
        json!({ "time": "09:00:00", "weekdays": [1] }),
        json!({ "time": 9, "time_zone": "UTC", "weekdays": [1] }),
        json!({ "time": "09:00:00", "time_zone": 8, "weekdays": [1] }),
        json!({ "time": "09:00:00", "time_zone": "UTC", "weekdays": [1], "date": "2026-09-16" }),
    ];
    for weekly in cases {
        let host = setup();
        let result = host
            .execute(
                "schedule_create",
                json!({ "prompt": "Malformed", "title": "Malformed", "weekly": weekly }),
            )
            .await;
        assert_invalid_args(&result);
        assert!(host.list().is_empty(), "{weekly}");
    }
}

// ── cron ────────────────────────────────────────────────────────────────────

#[tokio::test(start_paused = true)]
async fn creates_a_cron_json_rule_with_a_canonical_expression_and_a_distinct_next_target() {
    let host = setup();
    let created = host
        .execute(
            "schedule_create",
            json!({
                "prompt": "  Cron\n\"quoted\"  ", "title": "Cron",
                "cron": { "expression": "00 09 * * 5,4,3,2,1", "time_zone": "Asia/Shanghai" },
            }),
        )
        .await;
    let records = host.list();
    assert_eq!(records.len(), 1);
    let id = &records[0].id;
    assert_eq!(
        value(&created),
        json!({
            "id": id, "kind": "cron", "title": "Cron", "prompt": "Cron\n\"quoted\"", "expression": "0 9 * * 1-5",
            "timeZone": "Asia/Shanghai", "scheduledAt": "2026-09-16T01:00:00.000Z", "state": "scheduled", "deliveryMode": "host",
        })
    );
    assert_eq!(
        text(&created),
        format!(
            r#"{{"id":"{id}","kind":"cron","title":"Cron","prompt":"Cron\n\"quoted\"","expression":"0 9 * * 1-5","timeZone":"Asia/Shanghai","scheduledAt":"2026-09-16T01:00:00.000Z","state":"scheduled","deliveryMode":"host"}}"#
        )
    );
    assert_eq!(
        value(&host.execute("schedule_list", json!({})).await),
        json!([value(&created)])
    );
    assert_eq!(
        catalog_json(&host.schedule),
        vec![Host::catalog_entry(&records[0])]
    );
    assert!(host.resolved().is_empty());
}

#[tokio::test(start_paused = true)]
async fn exposes_the_cron_selector_in_the_create_tool_schema() {
    let host = setup();
    let schema = host.schema("schedule_create");
    assert!(schema.description.contains("cron"));
    assert_matches(
        &schema.parameters,
        &json!({
            "properties": {
                "cron": {
                    "type": "object",
                    "additionalProperties": false,
                    "properties": { "expression": { "type": "string" }, "time_zone": { "type": "string" } },
                },
            },
        }),
    );
}

#[tokio::test(start_paused = true)]
async fn refuses_invalid_cron_rules_before_storing_a_task() {
    let cases = [
        (
            json!({ "expression": "0 0 L * *", "time_zone": "UTC" }),
            "invalid_rule",
        ),
        (
            json!({ "expression": "0 0 20-10 * *", "time_zone": "UTC" }),
            "invalid_rule",
        ),
        (
            json!({ "expression": "0 0 * * *", "time_zone": "+08:00" }),
            "invalid_time_zone",
        ),
        (
            json!({ "expression": "0 0 30 2 *", "time_zone": "UTC" }),
            "time_out_of_range",
        ),
    ];
    for (cron, code) in cases {
        let host = setup();
        let result = host
            .execute(
                "schedule_create",
                json!({ "prompt": "Invalid cron", "title": "Invalid cron", "cron": cron }),
            )
            .await;
        assert_eq!(value(&result)["code"], code, "{cron}");
        assert!(host.list().is_empty(), "{cron}");
    }
}

#[tokio::test(start_paused = true)]
async fn rejects_malformed_cron_json_arguments_before_creation() {
    let cases = [
        json!(null),
        json!("0 0 * * *"),
        json!({}),
        json!({ "expression": "0 0 * * *" }),
        json!({ "time_zone": "UTC" }),
        json!({ "expression": 7, "time_zone": "UTC" }),
        json!({ "expression": "0 0 * * *", "time_zone": 8 }),
        json!({ "expression": "0 0 * * *", "time_zone": "UTC", "extra": true }),
    ];
    for cron in cases {
        let host = setup();
        let result = host
            .execute(
                "schedule_create",
                json!({ "prompt": "Malformed", "title": "Malformed", "cron": cron }),
            )
            .await;
        assert_invalid_args(&result);
        assert!(host.list().is_empty(), "{cron}");
    }
}

// ── 选择器 ──────────────────────────────────────────────────────────────────

#[tokio::test(start_paused = true)]
async fn requires_exactly_one_of_all_six_selectors_for_every_selector_combination() {
    let host = setup();
    let selectors = [
        ("after_seconds", json!(60)),
        ("at", json!("2026-09-17T00:00:00Z")),
        ("every_seconds", json!(300)),
        (
            "daily",
            json!({ "time": "23:00:00", "time_zone": "Asia/Shanghai" }),
        ),
        (
            "weekly",
            json!({ "time": "09:00:00", "time_zone": "Asia/Shanghai", "weekdays": [1, 3] }),
        ),
        (
            "cron",
            json!({ "expression": "0 9 * * 1-5", "time_zone": "Asia/Shanghai" }),
        ),
    ];
    for mask in 0u32..64 {
        // 恰好一个的组合是合法的，跳过
        if mask.count_ones() == 1 {
            continue;
        }
        let mut arguments = json!({ "prompt": "Invalid selection", "title": "Invalid selection" });
        for (index, (key, selector)) in selectors.iter().enumerate() {
            if mask & (1 << index) != 0 {
                arguments[*key] = selector.clone();
            }
        }
        let result = host.execute("schedule_create", arguments).await;
        assert_eq!(
            text(&result),
            r#"{"code":"invalid_selector","message":"schedule_create accepts exactly one of after_seconds, at, every_seconds, daily, weekly, or cron."}"#,
            "mask {mask:06b}"
        );
    }
    assert!(host.list().is_empty());
}

// ── 每天 ────────────────────────────────────────────────────────────────────

#[tokio::test(start_paused = true)]
async fn rejects_invalid_daily_rule_values() {
    let cases = [
        ("24:00:00", "UTC", "invalid_rule"),
        ("23:59:60", "UTC", "invalid_rule"),
        ("23:00", "UTC", "invalid_rule"),
        ("23:00:00.1234", "UTC", "invalid_rule"),
        ("23:00:00", "Unknown/Zone", "invalid_time_zone"),
        ("23:00:00", "+08:00", "invalid_time_zone"),
    ];
    for (time, time_zone, code) in cases {
        let host = setup();
        let result = host
            .execute(
                "schedule_create",
                json!({ "prompt": "Invalid rule", "title": "Invalid rule", "daily": { "time": time, "time_zone": time_zone } }),
            )
            .await;
        assert_eq!(value(&result)["code"], code, "({time}, {time_zone})");
        assert!(host.list().is_empty());
    }
}

#[tokio::test(start_paused = true)]
async fn rejects_malformed_daily_json_arguments_before_creation() {
    let cases = [
        json!(null),
        json!("23:00:00"),
        json!({}),
        json!({ "time": "23:00:00" }),
        json!({ "time": 23, "time_zone": "UTC" }),
        json!({ "time": "23:00:00", "time_zone": 8 }),
        json!({ "time": "23:00:00", "time_zone": "UTC", "date": "2026-09-16" }),
    ];
    for daily in cases {
        let host = setup();
        let result = host
            .execute(
                "schedule_create",
                json!({ "prompt": "Malformed", "title": "Malformed", "daily": daily }),
            )
            .await;
        assert_invalid_args(&result);
        assert!(host.list().is_empty(), "{daily}");
    }
}

// ── 删除与别的会话 ──────────────────────────────────────────────────────────

#[tokio::test(start_paused = true)]
async fn creates_through_the_shared_service_and_exposes_the_same_list_and_delete_values() {
    let host = setup();
    let created = host
        .execute(
            "schedule_create",
            json!({ "prompt": "Check", "every_seconds": 300, "title": "Check" }),
        )
        .await;
    let records = host.list();
    assert_eq!(records.len(), 1);
    let id = records[0].id.clone();
    assert_matches(
        &value(&created),
        &json!({ "id": id, "kind": "every", "deliveryMode": "host" }),
    );
    let listed = host.execute("schedule_list", json!({})).await;
    assert_eq!(value(&listed), json!([value(&created)]));
    let deleted = host.execute("schedule_delete", json!({ "id": id })).await;
    assert_eq!(value(&deleted), json!({ "id": id, "deleted": true }));
    assert!(host.list().is_empty());
}

#[tokio::test(start_paused = true)]
async fn refuses_invalid_creation_input_without_storing_a_task() {
    let cases = [
        json!({ "prompt": "Missing selector", "title": "Missing selector" }),
        json!({ "prompt": "Conflicting", "after_seconds": 1, "every_seconds": 300, "title": "Conflicting" }),
        json!({ "prompt": "Too frequent", "every_seconds": 1, "title": "Too frequent" }),
        json!({ "prompt": " ", "after_seconds": 1, "title": "Blank prompt" }),
        json!({ "prompt": "Past", "at": "2026-09-15T00:00:00Z", "title": "Past" }),
        json!({ "prompt": "Unknown selector", "after_seconds": 60, "extra": true, "title": "Unknown selector" }),
        json!({ "prompt": "Zero delay", "after_seconds": 0, "title": "Zero delay" }),
        json!({ "prompt": "Negative delay", "after_seconds": -1, "title": "Negative delay" }),
        json!({ "prompt": "Fractional interval", "every_seconds": 300.5, "title": "Fractional interval" }),
    ];
    for arguments in cases {
        let host = setup();
        let result = host.execute("schedule_create", arguments.clone()).await;
        assert!(value(&result).get("code").is_some(), "{arguments}");
        assert!(host.list().is_empty(), "{arguments}");
    }
    // after_seconds 已改为 integer，小数延迟在参数 schema 阶段直接以 INVALID_ARGS 拒绝
    let host = setup();
    let fractional = host
        .execute(
            "schedule_create",
            json!({ "prompt": "Fractional delay", "after_seconds": 1.5, "title": "Fractional delay" }),
        )
        .await;
    assert_invalid_args(&fractional);
    assert!(host.list().is_empty());
}

#[tokio::test(start_paused = true)]
async fn cannot_delete_another_session_task() {
    let host = setup();
    let record = host
        .create(
            "foreign",
            json!({ "prompt": "Keep", "after_seconds": 60, "title": "Keep" }),
        )
        .await;
    let deleted = value(
        &host
            .execute("schedule_delete", json!({ "id": record.id }))
            .await,
    );
    assert_matches(
        &deleted,
        &json!({ "deleted": false, "code": "schedule_not_found" }),
    );
    assert!(deleted["message"].as_str().is_some_and(|m| !m.is_empty()));
    assert_eq!(host.schedule.list("foreign").unwrap(), vec![record]);
}

#[tokio::test(start_paused = true)]
async fn another_session_using_create_or_delete_leaves_this_session_without_tasks() {
    let cases = [
        (
            "schedule_create",
            json!({ "prompt": "Foreign", "after_seconds": 60, "title": "Foreign" }),
        ),
        ("schedule_delete", json!({ "id": "foreign-task" })),
    ];
    for (name, arguments) in cases {
        let host = setup();
        host.execute_as(name, arguments, "other-tool-caller").await;
        assert!(host.list().is_empty(), "{name}");
    }
}

#[tokio::test(start_paused = true)]
async fn contains_a_storage_failure_in_create() {
    let host = setup();
    fail_writes(host.home.path());
    let result = host
        .execute(
            "schedule_create",
            json!({ "prompt": "Failed", "after_seconds": 60, "title": "Failed" }),
        )
        .await;
    assert_matches(&value(&result), &json!({ "code": "internal_error" }));
}

#[tokio::test(start_paused = true)]
async fn renders_every_management_result_as_one_lossless_json_text_block() {
    let host = setup();
    let cases = [
        (
            "schedule_create",
            json!({ "prompt": "Check", "after_seconds": 60, "title": "Check" }),
        ),
        ("schedule_list", json!({})),
        ("schedule_delete", json!({ "id": "missing" })),
        (
            "schedule_update",
            json!({ "id": "missing", "title": "Check" }),
        ),
    ];
    for (name, arguments) in cases {
        let result = host.execute(name, arguments).await;
        // 0.12 的 `content` 是 `[{ type: 'text', text: JSON.stringify(value) }]`：紧凑写法、键按值自己的顺序
        assert_eq!(value(&result).to_string(), text(&result), "{name}");
    }
}

#[tokio::test(start_paused = true)]
async fn rejects_a_malformed_delete_identity() {
    for id in ["", " padded", "padded "] {
        let host = setup();
        assert_matches(
            &value(&host.execute("schedule_delete", json!({ "id": id })).await),
            &json!({ "code": "invalid_rule" }),
        );
    }
}

#[tokio::test(start_paused = true)]
async fn withholds_storage_details_from_a_delete_failure_and_retains_the_task() {
    let host = setup();
    let record = host
        .create(
            SESSION,
            json!({ "prompt": "Keep", "after_seconds": 60, "title": "Keep" }),
        )
        .await;
    fail_writes(host.home.path());
    assert_eq!(
        text(
            &host
                .execute("schedule_delete", json!({ "id": record.id }))
                .await
        ),
        INTERNAL_ERROR
    );
    assert_eq!(host.list(), vec![record]);
}

// ── 修改 ────────────────────────────────────────────────────────────────────

#[tokio::test(start_paused = true)]
async fn retimes_one_reminder_in_place_through_each_selector() {
    let cases = [
        ("at", json!({ "at": "2026-09-16T01:00:00Z" }), "at"),
        ("every_seconds", json!({ "every_seconds": 600 }), "every"),
        (
            "daily",
            json!({ "daily": { "time": "23:00:00", "time_zone": "Asia/Shanghai" } }),
            "daily",
        ),
        (
            "weekly",
            json!({ "weekly": { "time": "09:00:00", "time_zone": "Asia/Shanghai", "weekdays": [1, 3] } }),
            "weekly",
        ),
        (
            "cron",
            json!({ "cron": { "expression": "*/15 * * * *", "time_zone": "UTC" } }),
            "cron",
        ),
    ];
    for (label, selector, kind) in cases {
        let host = setup();
        let record = host
            .create(
                SESSION,
                json!({ "prompt": "Keep", "every_seconds": 300, "title": "Keep" }),
            )
            .await;
        let mut arguments = selector;
        arguments["id"] = record.id.clone().into();
        let updated = value(&host.execute("schedule_update", arguments).await);
        assert_matches(
            &updated,
            &json!({ "id": record.id, "kind": kind, "title": "Keep" }),
        );
        let records = host.list();
        assert_eq!(records.len(), 1, "{label}");
        assert_eq!(records[0].id, record.id, "{label}");
        assert_eq!(
            json!(records[0].scheduled_at),
            updated["scheduledAt"],
            "{label}"
        );
    }
}

#[tokio::test(start_paused = true)]
async fn renames_and_re_instructs_a_reminder_without_moving_its_committed_target() {
    let host = setup();
    let record = host
        .create(
            SESSION,
            json!({ "prompt": "Original", "every_seconds": 300, "title": "Original" }),
        )
        .await;
    let updated = host
        .execute(
            "schedule_update",
            json!({ "id": record.id, "title": " Renamed ", "prompt": "New body" }),
        )
        .await;
    assert_matches(
        &value(&updated),
        &json!({
            "id": record.id, "title": "Renamed", "prompt": "New body", "scheduledAt": record.scheduled_at, "kind": "every",
        }),
    );
    assert_matches(
        &json!(host.list()[0]),
        &json!({ "title": "Renamed", "prompt": "New body", "scheduledAt": record.scheduled_at }),
    );
}

#[tokio::test(start_paused = true)]
async fn returns_the_unchanged_view_for_an_update_that_changes_nothing() {
    let host = setup();
    let record = host
        .create(
            SESSION,
            json!({ "prompt": "Keep", "every_seconds": 300, "title": "Keep" }),
        )
        .await;
    assert_matches(
        &value(
            &host
                .execute(
                    "schedule_update",
                    json!({ "id": record.id, "title": "Keep" }),
                )
                .await,
        ),
        &json!({ "id": record.id, "title": "Keep", "scheduledAt": record.scheduled_at }),
    );
}

#[tokio::test(start_paused = true)]
async fn reports_an_ended_reminder_as_ended_instead_of_unknown() {
    let id = "ended-task";
    let ended = Task {
        session_id: SESSION.into(),
        record: rules::create_after(
            id,
            "Ended prompt",
            1.0,
            ms("2026-09-15T00:00:00.000Z"),
            "Ended",
        )
        .unwrap(),
        status: Status::Inactive,
        last_delivery: None,
        delivery_history: None,
    };
    let host = setup_with(&[ended]);
    let missed = value(
        &host
            .execute("schedule_update", json!({ "id": id, "title": "Revive" }))
            .await,
    );
    assert_eq!(missed["id"], "ended-task");
    assert_eq!(missed["updated"], false);
    assert_eq!(missed["code"], "schedule_ended");
    assert!(missed["message"].as_str().is_some_and(|m| !m.is_empty()));
}

#[tokio::test(start_paused = true)]
async fn updates_a_paused_reminder_in_place_without_misreporting_ended() {
    let host = setup();
    let record = host
        .create(
            SESSION,
            json!({ "prompt": "Check", "every_seconds": 300, "title": "Poll" }),
        )
        .await;
    host.schedule.pause(SESSION, &record.id).await.unwrap();
    let updated = value(
        &host
            .execute(
                "schedule_update",
                json!({ "id": record.id, "title": "Updated while paused", "every_seconds": 600 }),
            )
            .await,
    );
    assert_matches(
        &updated,
        &json!({
            "id": record.id,
            "kind": "every",
            "title": "Updated while paused",
            "everySeconds": 600,
        }),
    );
    assert_matches(
        &Value::from(catalog_json(&host.schedule)),
        &json!([{ "id": record.id, "status": "paused", "title": "Updated while paused", "everySeconds": 600 }]),
    );
}

#[tokio::test(start_paused = true)]
async fn reports_an_unknown_id_without_mutating_the_task_table() {
    let host = setup();
    let record = host
        .create(
            SESSION,
            json!({ "prompt": "Keep", "every_seconds": 300, "title": "Keep" }),
        )
        .await;
    let missed = value(
        &host
            .execute(
                "schedule_update",
                json!({ "id": "missing", "title": "Nope" }),
            )
            .await,
    );
    assert_eq!(missed["id"], "missing");
    assert_eq!(missed["updated"], false);
    assert_eq!(missed["code"], "schedule_not_found");
    assert!(missed["message"].as_str().is_some_and(|m| !m.is_empty()));
    assert_eq!(host.list(), vec![record]);
}

#[tokio::test(start_paused = true)]
async fn rejects_invalid_update_arguments() {
    let cases = [
        (
            "an unknown argument",
            json!({ "id": "task-1", "bogus": true }),
            "invalid_selector",
        ),
        (
            "two selectors",
            json!({ "id": "task-1", "at": "2026-09-16T01:00:00Z", "every_seconds": 600 }),
            "invalid_selector",
        ),
        (
            "no replacement at all",
            json!({ "id": "task-1" }),
            "invalid_selector",
        ),
        (
            "an empty id",
            json!({ "id": "", "title": "Nope" }),
            "invalid_rule",
        ),
        (
            "an id with surrounding whitespace",
            json!({ "id": " task-1 ", "title": "Nope" }),
            "invalid_rule",
        ),
        (
            "a blank title",
            json!({ "id": "task-1", "title": "   " }),
            "invalid_prompt",
        ),
        (
            "an over-long title",
            json!({ "id": "task-1", "title": "x".repeat(MAX_TITLE_LENGTH + 1) }),
            "invalid_prompt",
        ),
        (
            "a blank prompt",
            json!({ "id": "task-1", "prompt": "  " }),
            "invalid_prompt",
        ),
        (
            "a fractional interval",
            json!({ "id": "task-1", "every_seconds": 300.5 }),
            "invalid_rule",
        ),
        (
            "an interval below the floor",
            json!({ "id": "task-1", "every_seconds": 59 }),
            "frequency_too_high",
        ),
    ];
    for (label, arguments, code) in cases {
        let host = setup();
        assert_eq!(
            value(&host.execute("schedule_update", arguments).await)["code"],
            code,
            "{label}"
        );
    }
}

#[tokio::test(start_paused = true)]
async fn reports_a_missing_required_title_with_the_shared_message() {
    let host = setup();
    assert_eq!(
        value(
            &host
                .execute("schedule_update", json!({ "id": "task-1", "title": "" }))
                .await
        ),
        json!({ "code": "invalid_prompt", "message": REQUIRED_TITLE_MESSAGE })
    );
}

#[tokio::test(start_paused = true)]
async fn surfaces_one_invalid_timing_value_from_the_domain_rather_than_a_generic_failure() {
    let host = setup();
    let record = host
        .create(
            SESSION,
            json!({ "prompt": "Keep", "every_seconds": 300, "title": "Keep" }),
        )
        .await;
    let updated = host
        .execute(
            "schedule_update",
            json!({ "id": record.id, "daily": { "time": "09:00:00", "time_zone": "Mars/Olympus" } }),
        )
        .await;
    assert_matches(&value(&updated), &json!({ "code": "invalid_time_zone" }));
}

#[tokio::test(start_paused = true)]
async fn another_session_cannot_update_this_session_reminder() {
    let host = setup();
    let record = host
        .create(
            SESSION,
            json!({ "prompt": "Keep", "every_seconds": 300, "title": "Keep" }),
        )
        .await;
    host.execute_as(
        "schedule_update",
        json!({ "id": record.id, "title": "Foreign" }),
        "other-update-caller",
    )
    .await;
    assert_eq!(host.list()[0].title, "Keep");
}

#[tokio::test(start_paused = true)]
async fn withholds_storage_details_from_an_update_write_failure_and_keeps_the_stored_fields() {
    let host = setup();
    let record = host
        .create(
            SESSION,
            json!({ "prompt": "Keep", "every_seconds": 300, "title": "Keep" }),
        )
        .await;
    fail_writes(host.home.path());
    assert_eq!(
        text(
            &host
                .execute(
                    "schedule_update",
                    json!({ "id": record.id, "title": "Renamed" })
                )
                .await
        ),
        INTERNAL_ERROR
    );
    assert_eq!(host.list(), vec![record]);
}
