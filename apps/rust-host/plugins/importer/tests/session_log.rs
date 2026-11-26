//! 会话日志，由 0.12 的 `session-log.test.ts`、`session-tools.test.ts`、`session-settings.test.ts` 翻译：轮次与步骤的切分、结束原因、
//! 工具调用的翻译、用户消息与旧内容、行情卡片、会话的设置。每份日志都过一遍写入前的检查（核心的读法）。
//!
//! 没翻的：0.12 的关系校验拦下的结构错误（缺开头的系统消息、轮次结束时还开着一步）——Rust 核心没有这套校验，移除 0.12 代码之前
//! 由样本跑批用 0.12 自己的代码核对过，之后由 `tests/import_sessions.rs` 对照 TS 导入器在样本上写下的会话日志。

mod common;

use common::{assert_matches, with_continued_turn};
use ftai_plugin_importer::session_check::check_session_log;
use ftai_plugin_importer::session_log::{
    HistoryModel, LEGACY_RECORD_PREFIX, ORIGIN_RECORD, SessionAssets, SessionLog, SessionLogInput,
    SubagentIdentity, attachment_key, build_session_log,
};
use ftai_plugin_importer::session_settings::{
    SettingEvent, permission_of, session_settings, subagent_settings,
};
use ftai_plugin_importer::session_tools::ChildSession;
use ftai_session::{Event, SurfaceOp};
use serde_json::{Value, json};

/// 一份日志的输入，没给的取 0.12 测试里的默认值。
struct Case {
    id: &'static str,
    created_at: u64,
    title: &'static str,
    working_directory: Option<&'static str>,
    assets: SessionAssets,
    /// `t9` 这个子 thread 对应的子会话。
    child: Option<ChildSession>,
    subagent: Option<SubagentIdentity>,
    settings: Vec<SettingEvent>,
    command_tool: &'static str,
}

impl Default for Case {
    fn default() -> Self {
        Case {
            id: "import-s-1",
            created_at: 1000,
            title: "标题",
            working_directory: None,
            assets: SessionAssets::default(),
            child: None,
            subagent: None,
            settings: Vec::new(),
            command_tool: "bash",
        }
    }
}

fn origin() -> Value {
    json!({ "importer": 1, "sessionId": "s-1", "source": "cache" })
}

async fn log(messages: Vec<Value>, case: Case) -> SessionLog {
    let child = |item: &Value| case.child.clone().filter(|_| item["agentThreadId"] == "t9");
    let built = build_session_log(&SessionLogInput {
        id: case.id,
        created_at: case.created_at,
        cwd: "/w",
        working_directory: case.working_directory,
        title: case.title,
        messages: &messages,
        model: &HistoryModel {
            provider: "ftai".into(),
            model: "m1".into(),
        },
        origin: origin(),
        assets: &case.assets,
        child: &child,
        subagent: case.subagent.as_ref(),
        settings: &case.settings,
        command_tool: case.command_tool,
    });
    check_session_log(&built.header, &built.events)
        .await
        .unwrap();
    built
}

fn merge(mut base: Value, fields: Value) -> Value {
    for (key, value) in fields.as_object().unwrap() {
        base[key] = value.clone();
    }
    base
}

fn user(id: &str, created_at: u64) -> Value {
    json!({ "id": id, "sessionId": "s-1", "role": "user", "content": id, "createdAt": created_at, "status": "done" })
}

fn reply(id: &str, created_at: u64, fields: Value) -> Value {
    merge(
        json!({ "id": id, "sessionId": "s-1", "role": "assistant", "content": "", "createdAt": created_at, "endedAt": created_at + 50, "status": "done" }),
        fields,
    )
}

/// 事件的骨架：类型，轮次与步骤，内容块种类，结束原因。
fn outline(events: &[Event]) -> Vec<String> {
    events
        .iter()
        .map(|event| {
            let data = &event.data;
            match event.kind.as_str() {
                "turn/start" => format!("turn {}", data["turn"]),
                "step/start" => format!("  step {}", data["step"]),
                "system/message" => "    system".into(),
                "user/message" => "    user".into(),
                "assistant/message" => {
                    let kinds: Vec<&str> = data["message"]["content"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|block| block["type"].as_str().unwrap())
                        .collect();
                    format!("    assistant {}", kinds.join(","))
                }
                "turn/end" => {
                    let reason = &data["reason"];
                    match reason["reason"]["kind"].as_str() {
                        Some(kind) => format!("end {}:{kind}", reason["kind"].as_str().unwrap()),
                        None => format!("end {}", reason["kind"].as_str().unwrap()),
                    }
                }
                "step/end" => "  /step".into(),
                other => other.to_owned(),
            }
        })
        .collect()
}

fn of_type<'a>(events: &'a [Event], kind: &str) -> Vec<&'a Value> {
    events
        .iter()
        .filter(|event| event.kind == kind)
        .map(|event| &event.data)
        .collect()
}

// ── 会话日志（session-log.test.ts）──────────────────────────────────────────

#[tokio::test]
async fn origin_title_then_turns_split_into_steps_in_order() {
    // 开头是来源记录与用户起的标题；用户消息起一轮，回复按「推理 → 正文 → 工具」切成步骤，顺序不变
    let built = log(
        vec![
            user("u1", 1100),
            reply(
                "a1",
                1200,
                json!({
                    "content": "abc",
                    "blocks": [
                        { "type": "text", "text": "a" },
                        { "type": "reasoning", "text": "想", "startedAt": 1210, "endedAt": 1220 },
                        { "type": "text", "text": "b" },
                        { "type": "tool", "item": { "type": "commandExecution", "id": "t1", "command": "ls", "aggregatedOutput": "x", "status": "completed" }, "startedAt": 1230, "endedAt": 1240 },
                        { "type": "text", "text": "c" },
                    ],
                }),
            ),
        ],
        Case::default(),
    )
    .await;
    assert_eq!(
        serde_json::to_value(&built.header).unwrap(),
        json!({ "type": "session", "version": 4, "id": "import-s-1", "createdAt": 1000, "cwd": "/w", "isSeeded": false, "delegationDepth": 0 })
    );
    let events = &built.events;
    assert_eq!(events[0].kind, ORIGIN_RECORD);
    assert!(events[0].ignorable);
    assert_eq!(events[0].data, origin());
    assert_eq!(events[1].kind, "session/title");
    assert_eq!(
        events[1].data,
        json!({ "title": "标题", "messageSeqs": [], "source": { "kind": "user" } })
    );
    assert_eq!(
        outline(&events[2..]),
        [
            "turn 1",
            "  step 1",
            "    system",
            "    user",
            "    assistant text",
            "  /step",
            "  step 2",
            "    assistant reasoning,text,tool-call",
            "tool/call",
            "tool/result",
            "  /step",
            "  step 3",
            "    assistant text",
            "  /step",
            "end completed",
        ]
    );
    let assistant = events
        .iter()
        .find(|event| event.kind == "assistant/message")
        .unwrap();
    assert_matches(
        &assistant.data,
        &json!({ "message": { "id": "a1:1", "role": "assistant", "source": { "kind": "model", "provider": "ftai", "model": "m1" } }, "stream": [] }),
    );
    // 时间取旧数据里的，按事件顺序不倒退
    let times: Vec<u64> = events.iter().map(|event| event.time).collect();
    let mut sorted = times.clone();
    sorted.sort();
    assert_eq!(times, sorted);
    assert_eq!(times.last(), Some(&1250));
}

#[tokio::test]
async fn interjections_unanswered_users_and_orphan_replies_each_get_a_turn() {
    let text =
        |text: &str| json!({ "content": text, "blocks": [{ "type": "text", "text": text }] });
    let built = log(
        vec![
            user("u1", 1100),
            reply("a1", 1200, text("x")),
            user("u2", 1300),
            reply("a2", 1400, text("y")),
            reply("a2b", 1450, json!({ "status": "stopped", "interruption": { "source": "backend", "occurredAt": 1460 } })),
            user("u3", 1500),
            user("u4", 1700),
        ],
        Case::default(),
    )
    .await;
    let lines: Vec<String> = outline(&built.events)
        .into_iter()
        .filter(|line| line.starts_with("turn") || line.starts_with("end") || line.trim() == "user")
        .collect();
    assert_eq!(
        lines,
        [
            "turn 1",
            "    user",
            "end completed",
            "turn 2",
            "    user",
            "end completed",
            "turn 3",
            "end aborted:legacy",
            "turn 4",
            "    user",
            "end aborted:legacy",
            "turn 5",
            "    user",
            "end aborted:legacy",
        ]
    );
}

#[tokio::test]
async fn end_reasons_follow_the_legacy_status() {
    // 用户停止、应用重启、其他中断、出错；错误取旧版显示的文案，错误码按旧的类别换
    let stopped = |source: &str| {
        reply(
            &format!("a-{source}"),
            1200,
            json!({ "status": "stopped", "interruption": { "source": source, "occurredAt": 1250 } }),
        )
    };
    let built = log(
        vec![
            user("u1", 1100),
            stopped("user"),
            user("u2", 1300),
            stopped("appRestart"),
            user("u3", 1400),
            stopped("streamEnded"),
            user("u4", 1500),
            reply(
                "a4",
                1600,
                json!({
                    "status": "error", "errorText": "服务繁忙",
                    "error": { "kind": "overloaded", "title": "t", "message": "服务繁忙", "technicalDetails": "{\"error\":{\"message\":\"busy\"}}", "httpStatusCode": 429, "recoverable": true },
                    "blocks": [{ "type": "error", "text": "服务繁忙" }],
                }),
            ),
            user("u5", 1700),
            reply("a5", 1800, json!({ "status": "error", "errorText": "出错了", "error": { "kind": "sandbox", "message": "出错了" } })),
        ],
        Case::default(),
    )
    .await;
    let reasons: Vec<&Value> = of_type(&built.events, "turn/end")
        .into_iter()
        .map(|data| &data["reason"])
        .collect();
    assert_eq!(
        reasons,
        [
            &json!({ "kind": "aborted", "reason": { "kind": "user" } }),
            &json!({ "kind": "interrupted" }),
            &json!({ "kind": "aborted", "reason": { "kind": "legacy" } }),
            &json!({ "kind": "error", "error": { "message": "服务繁忙", "code": "RATE_LIMIT", "status": 429 } }),
            &json!({ "kind": "error", "error": { "message": "出错了", "code": "UNKNOWN" } }),
        ]
    );
}

#[tokio::test]
async fn worktree_sessions_record_the_directory_and_old_caches_get_blocks() {
    // 标题为空时不写；没有内容块的老缓存按正文与推理补
    let built = log(
        vec![
            user("u1", 1100),
            reply("a1", 1200, json!({ "content": "答", "reasoning": "想" })),
        ],
        Case {
            title: " ",
            working_directory: Some("/w/.worktrees/x"),
            ..Case::default()
        },
    )
    .await;
    assert_eq!(
        outline(&built.events),
        [
            ORIGIN_RECORD,
            "working-directory/change",
            "turn 1",
            "  step 1",
            "    system",
            "    user",
            "    assistant reasoning,text",
            "  /step",
            "end completed",
        ]
    );
    assert_eq!(built.events[1].data, json!({ "cwd": "/w/.worktrees/x" }));
}

#[tokio::test]
async fn turn_changes_are_written_before_the_turn_ends_with_its_number() {
    let changes = json!({ "cwd": "/w", "files": [], "total": 0, "added": 0, "deleted": 0, "store": { "session": "import-s-1" } });
    let text =
        |text: &str| json!({ "content": text, "blocks": [{ "type": "text", "text": text }] });
    let mut assets = SessionAssets::default();
    assets.changes.insert("a2".into(), changes.clone());
    let built = log(
        vec![
            user("u1", 1100),
            reply("a1", 1200, text("x")),
            user("u2", 1300),
            reply("a2", 1400, text("y")),
        ],
        Case {
            assets,
            ..Case::default()
        },
    )
    .await;
    let records: Vec<usize> = built
        .events
        .iter()
        .enumerate()
        .filter(|(_, event)| event.kind == "plugin:ftai/workspace-changes")
        .map(|(index, _)| index)
        .collect();
    assert_eq!(records.len(), 1);
    let record = &built.events[records[0]];
    assert!(record.ignorable);
    assert_eq!(record.time, 1450);
    assert_eq!(record.data, merge(json!({ "turn": 2 }), changes));
    let after: Vec<&str> = built.events[records[0] + 1..]
        .iter()
        .map(|event| event.kind.as_str())
        .collect();
    assert_eq!(after, ["step/end", "turn/end"]);
}

#[tokio::test]
async fn the_first_step_holds_an_empty_system_message_so_continuing_reads_back() {
    let text =
        |text: &str| json!({ "content": text, "blocks": [{ "type": "text", "text": text }] });
    let built = log(
        vec![
            user("u1", 1100),
            reply("a1", 1200, text("x")),
            reply("a2", 1300, text("y")),
        ],
        Case::default(),
    )
    .await;
    let heads: Vec<&Event> = built
        .events
        .iter()
        .filter(|event| event.kind == "system/message")
        .collect();
    assert_eq!(heads.len(), 1);
    let head = heads[0];
    assert_eq!(head.surface_op, Some(SurfaceOp::Append));
    assert_eq!(
        head.data,
        json!({ "turn": 1, "step": 1, "message": { "id": "import-s-1:system", "role": "system", "content": [], "source": { "kind": "system-prompt" } } })
    );
    let position = |kind: &str| {
        built
            .events
            .iter()
            .position(|event| event.kind == kind)
            .unwrap()
    };
    assert!(position("system/message") < position("user/message"));
    // 宿主接着写的一轮：在历史之后追加，或替换开头的系统提示，核心都读得回来
    check_session_log(&built.header, &with_continued_turn(&built.events, None))
        .await
        .unwrap();
    check_session_log(
        &built.header,
        &with_continued_turn(&built.events, Some(head.seq)),
    )
    .await
    .unwrap();
}

#[tokio::test]
async fn the_pre_write_check_rejects_logs_the_core_cannot_read() {
    let text = json!({ "content": "x", "blocks": [{ "type": "text", "text": "x" }] });
    let built = log(
        vec![user("u1", 1100), reply("a1", 1200, text)],
        Case::default(),
    )
    .await;
    // seq 不连续：落盘后按行号读，读不回来
    let mut broken = built.events.clone();
    broken.remove(3);
    let error = check_session_log(&built.header, &broken).await.unwrap_err();
    assert!(error.message.contains("event seq"), "{error}");
}

// ── 工具调用（session-tools.test.ts）────────────────────────────────────────

const SCREENSHOT: &str = "data:image/png;base64,AAAA";

fn image() -> Value {
    json!({ "attachmentId": "sha256:img", "mediaType": "image/png", "bytes": 3, "width": 1, "height": 1 })
}

fn file() -> Value {
    json!({ "attachmentId": "sha256:file", "name": "a.pdf", "bytes": 9 })
}

fn tool_assets() -> SessionAssets {
    let mut assets = SessionAssets::default();
    assets.images.insert(SCREENSHOT.into(), image());
    assets.files.insert(attachment_key("u1", "f1"), file());
    assets
}

fn tools_case() -> Case {
    Case {
        title: "",
        assets: tool_assets(),
        ..Case::default()
    }
}

fn tool_user(fields: Value) -> Value {
    merge(
        json!({ "id": "u1", "sessionId": "s-1", "role": "user", "content": "问", "createdAt": 1100, "status": "done" }),
        fields,
    )
}

fn tool_reply(blocks: Value, fields: Value) -> Value {
    merge(
        json!({ "id": "a1", "sessionId": "s-1", "role": "assistant", "content": "", "createdAt": 1200, "endedAt": 1900, "status": "done", "blocks": blocks }),
        fields,
    )
}

fn tool(item: Value) -> Value {
    json!({ "type": "tool", "item": item })
}

/// 每次调用：名称、解析后的参数与结果。
fn calls(events: &[Event]) -> Vec<Value> {
    let results = of_type(events, "tool/result");
    of_type(events, "tool/call")
        .into_iter()
        .enumerate()
        .map(|(index, call)| {
            let result = results[index];
            let mut entry = json!({
                "name": call["name"],
                "args": serde_json::from_str::<Value>(call["arguments"].as_str().unwrap()).unwrap(),
                "content": result["message"]["content"],
                "isError": result["message"]["isError"],
            });
            if let Some(error) = result.get("error") {
                entry["error"] = error.clone();
            }
            if let Some(meta) = result.get("meta") {
                entry["meta"] = meta.clone();
            }
            entry
        })
        .collect()
}

#[tokio::test]
async fn legacy_items_become_native_tool_calls() {
    let built = log(
        vec![
            tool_user(json!({})),
            tool_reply(
                json!([
                    tool(json!({ "type": "commandExecution", "id": "c1", "command": "ls", "aggregatedOutput": "a.txt", "exitCode": 0, "status": "completed" })),
                    tool(json!({ "type": "commandExecution", "id": "c2", "command": "false", "aggregatedOutput": null, "output": "boom", "exitCode": 1, "status": "failed" })),
                    tool(json!({ "type": "commandExecution", "id": "c3", "command": "true", "aggregatedOutput": "", "exitCode": 0, "status": "completed" })),
                    tool(json!({ "type": "commandExecution", "id": "c4", "command": "nope", "aggregatedOutput": null, "exitCode": null, "status": "failed" })),
                    tool(json!({ "type": "toolCall", "id": "r1", "tool": "read", "arguments": { "path": "/w/a.ts", "type": "file" }, "output": "1: x", "error": null, "status": "completed" })),
                    tool(json!({ "type": "toolCall", "id": "r2", "tool": "web_fetch", "arguments": { "url": "https://x", "prompt": "p" }, "output": null, "error": { "message": "超时" }, "status": "failed" })),
                    tool(json!({ "type": "toolCall", "id": "d1", "tool": "data.query", "arguments": { "source_id": "s", "node_id": "n", "params": {} }, "output": "{\"rows\":[]}", "error": null, "status": "completed" })),
                    tool(json!({ "type": "dynamicToolCall", "id": "b1", "namespace": "ftai_browser", "tool": "browser_screenshot", "arguments": { "tabId": "t" }, "contentItems": [{ "type": "inputImage", "imageUrl": SCREENSHOT }, { "type": "inputText", "text": "{\"status\":\"ok\"}" }], "success": true, "status": "completed" })),
                    tool(json!({ "type": "dynamicToolCall", "id": "b2", "namespace": "ftai_browser", "tool": "browser_click", "arguments": { "tabId": "t" }, "contentItems": [{ "type": "inputText", "text": "找不到元素" }], "success": false, "status": "completed" })),
                    tool(json!({ "type": "webSearch", "id": "w1", "query": "天气", "action": { "type": "search", "query": "天气", "queries": null }, "status": "completed" })),
                    tool(json!({ "type": "fileChange", "id": "p1", "changes": [{ "path": "/w/a", "kind": { "type": "add" }, "diff": "x" }], "status": "declined" })),
                ]),
                json!({}),
            ),
        ],
        tools_case(),
    )
    .await;
    assert_eq!(
        calls(&built.events),
        [
            json!({ "name": "bash", "args": { "command": "ls", "description": "ls" }, "content": [{ "type": "text", "text": "a.txt" }], "isError": false }),
            // 同新版：非零退出不算出错，输出末尾标出退出码；没有输出的写 (no output)；没有退出码（没跑起来）的才算出错
            json!({ "name": "bash", "args": { "command": "false", "description": "false" }, "content": [{ "type": "text", "text": "boom\n[exit code: 1]" }], "isError": false }),
            json!({ "name": "bash", "args": { "command": "true", "description": "true" }, "content": [{ "type": "text", "text": "(no output)" }], "isError": false }),
            json!({ "name": "bash", "args": { "command": "nope", "description": "nope" }, "content": [], "isError": true }),
            json!({ "name": "read", "args": { "path": "/w/a.ts", "type": "file" }, "content": [{ "type": "text", "text": "1: x" }], "isError": false }),
            json!({ "name": "web_fetch", "args": { "url": "https://x", "prompt": "p" }, "content": [{ "type": "text", "text": "Error: 超时" }], "isError": true }),
            json!({ "name": "data_query", "args": { "source_id": "s", "node_id": "n", "params": {} }, "content": [{ "type": "text", "text": "{\"rows\":[]}" }], "isError": false }),
            json!({ "name": "browser_screenshot", "args": { "tabId": "t" }, "content": [{ "type": "image", "attachment": image() }, { "type": "text", "text": "{\"status\":\"ok\"}" }], "isError": false }),
            // 浏览器工具的失败原样，带上 browser 插件的错误标识
            json!({ "name": "browser_click", "args": { "tabId": "t" }, "content": [{ "type": "text", "text": "找不到元素" }], "isError": true, "error": { "name": "BrowserToolFailure", "code": "FTAI_BROWSER_FAILED" } }),
            // 旧版没留下搜索结果：写明没有保留，模型不会以为当时什么也没搜到
            json!({ "name": "web_search", "args": { "queries": ["天气"] }, "content": [{ "type": "text", "text": "The search ran, but its results were not kept by the previous version of the app." }], "isError": false }),
            json!({ "name": "apply_patch", "args": { "changes": [{ "path": "/w/a", "kind": { "type": "add" }, "diff": "x" }] }, "content": [{ "type": "text", "text": "Error: the user rejected tool \"apply_patch\"" }], "isError": true }),
        ]
    );
    // 接连的调用同在一步：助手消息带上全部 tool-call 块，参数原文与 tool/call 的逐字相同
    let message = of_type(&built.events, "assistant/message")[0];
    let advertised: Vec<&Value> = message["message"]["content"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|block| block["type"] == "tool-call")
        .map(|block| &block["arguments"])
        .collect();
    let written: Vec<&Value> = of_type(&built.events, "tool/call")
        .into_iter()
        .map(|call| &call["arguments"])
        .collect();
    assert_eq!(advertised, written);
}

#[tokio::test]
async fn windows_commands_become_pwsh_calls() {
    let built = log(
        vec![
            tool_user(json!({})),
            tool_reply(
                json!([
                    tool(json!({ "type": "commandExecution", "id": "c1", "command": "Get-ChildItem", "aggregatedOutput": "", "exitCode": 1, "status": "failed" })),
                    tool(json!({ "type": "commandExecution", "id": "c2", "command": "Remove-Item x", "aggregatedOutput": null, "status": "declined" })),
                ]),
                json!({}),
            ),
        ],
        Case { command_tool: "pwsh", ..tools_case() },
    )
    .await;
    assert_eq!(
        calls(&built.events),
        [
            json!({ "name": "pwsh", "args": { "command": "Get-ChildItem", "description": "Get-ChildItem" }, "content": [{ "type": "text", "text": "(no output)\n[exit code: 1]" }], "isError": false }),
            json!({ "name": "pwsh", "args": { "command": "Remove-Item x", "description": "Remove-Item x" }, "content": [{ "type": "text", "text": "Error: the user rejected tool \"pwsh\"" }], "isError": true }),
        ]
    );
}

#[tokio::test]
async fn command_text_comes_from_the_parsed_actions_and_stopped_commands_abort() {
    let built = log(
        vec![
            tool_user(json!({})),
            tool_reply(
                json!([
                    tool(json!({ "type": "commandExecution", "id": "c1", "command": "\"C:\\Program Files\\PowerShell\\7\\pwsh.exe\" -Command 'Get-Item 不存在.txt'", "commandActions": [{ "command": "Get-Item 不存在.txt", "type": "unknown" }], "output": "missing", "exitCode": 1, "status": "failed" })),
                    tool(json!({ "type": "commandExecution", "id": "c2", "command": "pwsh -Command 'Start-Sleep 120'", "commandActions": [{ "command": "Start-Sleep 120" }], "exitCode": null, "status": "failed" })),
                ]),
                json!({ "status": "stopped", "interruption": { "source": "user", "occurredAt": 1900 } }),
            ),
        ],
        Case { command_tool: "pwsh", ..tools_case() },
    )
    .await;
    assert_eq!(
        calls(&built.events),
        [
            json!({ "name": "pwsh", "args": { "command": "Get-Item 不存在.txt", "description": "Get-Item 不存在.txt" }, "content": [{ "type": "text", "text": "missing\n[exit code: 1]" }], "isError": false }),
            json!({ "name": "pwsh", "args": { "command": "Start-Sleep 120", "description": "Start-Sleep 120" }, "content": [{ "type": "text", "text": "Error: tool call aborted" }], "isError": true, "error": { "name": "AbortError", "code": "ABORTED" } }),
        ]
    );
}

#[tokio::test]
async fn mcp_calls_use_the_public_name_and_keep_mcp_app_results() {
    let result = json!({ "content": [{ "type": "text", "text": "地图" }, { "type": "text", "text": "已加载" }], "structuredContent": null, "_meta": { "viewUUID": "v" }, "isError": false });
    let built = log(
        vec![
            tool_user(json!({})),
            tool_reply(
                json!([
                    tool(json!({ "type": "mcpToolCall", "id": "m1", "server": "test-map", "tool": "show", "arguments": { "q": 1 }, "mcpAppResourceUri": "ui://map", "pluginId": "pack-1", "result": result, "error": null, "status": "completed" })),
                    tool(json!({ "type": "mcpToolCall", "id": "m2", "server": "fin", "tool": "quote", "arguments": {}, "result": null, "error": { "message": "没有权限" }, "status": "failed" })),
                ]),
                json!({}),
            ),
        ],
        tools_case(),
    )
    .await;
    assert_eq!(
        calls(&built.events),
        [
            json!({
                "name": "mcp__test-map__show", "args": { "q": 1 }, "content": [{ "type": "text", "text": "地图\n已加载" }], "isError": false,
                "meta": { "server": "test-map", "pack": "pack-1", "tool": "show", "resourceUri": "ui://map", "result": { "content": result["content"], "_meta": { "viewUUID": "v" } } },
            }),
            json!({ "name": "mcp__fin__quote", "args": {}, "content": [{ "type": "text", "text": "Error: 没有权限" }], "isError": true }),
        ]
    );
}

#[tokio::test]
async fn call_times_follow_the_recorded_durations_and_unfinished_calls_close_by_the_turn() {
    let running = json!({ "type": "commandExecution", "id": "c3", "command": "sleep 9", "aggregatedOutput": null, "status": "inProgress" });
    let timed = |item: Value, started: u64, ended: u64| json!({ "type": "tool", "item": item, "startedAt": started, "endedAt": ended });
    let built = log(
        vec![
            tool_user(json!({})),
            tool_reply(
                json!([
                    timed(json!({ "type": "toolCall", "id": "r1", "tool": "read", "arguments": {}, "output": "x", "error": null, "status": "completed", "durationMs": 5 }), 1300, 1340),
                    tool(json!({ "type": "toolCall", "id": "r2", "tool": "read", "arguments": {}, "output": "y", "error": null, "status": "completed", "durationMs": 25 })),
                    tool(running.clone()),
                ]),
                json!({ "status": "stopped", "interruption": { "source": "appRestart", "occurredAt": 1950 } }),
            ),
        ],
        tools_case(),
    )
    .await;
    let times: Vec<u64> = built
        .events
        .iter()
        .filter(|event| event.kind == "tool/call" || event.kind == "tool/result")
        .map(|event| event.time)
        .collect();
    assert_eq!(times, [1300, 1340, 1340, 1365, 1365, 1365]);
    assert_matches(
        &calls(&built.events)[2],
        &json!({ "isError": true, "error": { "name": "ToolOutcomeUnknownError", "code": "TOOL_OUTCOME_UNKNOWN" } }),
    );

    let stopped = log(
        vec![tool_user(json!({})), tool_reply(json!([tool(running)]), json!({ "status": "stopped", "interruption": { "source": "user", "occurredAt": 1950 } }))],
        tools_case(),
    )
    .await;
    assert_matches(
        &calls(&stopped.events)[0],
        &json!({ "content": [{ "type": "text", "text": "Error: tool call aborted" }], "isError": true, "error": { "name": "AbortError", "code": "ABORTED" } }),
    );
}

#[tokio::test]
async fn subagents_become_subagent_calls_and_child_sessions_point_back() {
    let child = ChildSession {
        id: "import-s-1-t9".into(),
        created_at: 1250,
        label: "explorer".into(),
        prompt: "查一下".into(),
    };
    let started = json!({ "type": "subAgentActivity", "id": "sa1", "kind": "started", "agentThreadId": "t9", "agentPath": "/root/explorer", "status": "completed" });
    let built = log(
        vec![
            tool_user(json!({})),
            tool_reply(json!([tool(started.clone())]), json!({})),
        ],
        Case {
            child: Some(child),
            ..tools_case()
        },
    )
    .await;
    let kinds: Vec<&str> = built
        .events
        .iter()
        .filter(|event| event.kind.starts_with("tool/") || event.kind.starts_with("subagent/"))
        .map(|event| event.kind.as_str())
        .collect();
    assert_eq!(kinds, ["tool/call", "subagent/catalog", "tool/result"]);
    assert_eq!(
        of_type(&built.events, "subagent/catalog"),
        [
            &json!({ "version": 0, "childId": "import-s-1-t9", "childCreatedAt": 1250, "mode": "one-shot", "label": "explorer" })
        ]
    );
    assert_eq!(
        calls(&built.events),
        [
            json!({ "name": "subagent", "args": { "description": "explorer", "prompt": "查一下" }, "content": [{ "type": "text", "text": "started subagent import-s-1-t9" }], "isError": false })
        ]
    );

    let sub = log(
        vec![tool_user(json!({ "content": "查一下" }))],
        Case {
            id: "import-s-1-t9",
            subagent: Some(SubagentIdentity {
                parent: "import-s-1".into(),
                depth: 1,
                label: "explorer".into(),
            }),
            ..tools_case()
        },
    )
    .await;
    assert_eq!(sub.header.parent_session.as_deref(), Some("import-s-1"));
    assert_eq!(sub.header.origin.as_deref(), Some("subagent"));
    assert_eq!(sub.header.delegation_depth, 1);
    // 身份在轮次之前，新界面才认得出子 agent 的轮次
    let kinds: Vec<&str> = sub.events[1..3]
        .iter()
        .map(|event| event.kind.as_str())
        .collect();
    assert_eq!(kinds, ["subagent/descriptor", "turn/start"]);
    assert_eq!(
        sub.events[1].data,
        json!({ "version": 3, "mode": "one-shot", "provider": "spawn", "label": "explorer" })
    );

    // 子 thread 读不出：留作旧内容记录
    let orphan = log(
        vec![
            tool_user(json!({})),
            tool_reply(json!([tool(started)]), json!({})),
        ],
        tools_case(),
    )
    .await;
    assert_eq!(
        orphan.legacy.into_iter().collect::<Vec<_>>(),
        [("sub-agent-activity".to_owned(), 1)]
    );
}

// ── 用户消息与旧内容 ─────────────────────────────────────────────────────────

#[tokio::test]
async fn skills_lead_the_text_files_follow_and_the_rest_is_kept_as_records() {
    let built = log(
        vec![tool_user(json!({
            "skills": [{ "id": "/s/SKILL.md", "name": "review", "displayName": "Review", "path": "/s/SKILL.md" }],
            "attachments": [
                { "id": "f1", "kind": "file", "name": "a.pdf", "path": "/tmp/a.pdf", "createdAt": 1 },
                { "id": "i1", "kind": "image", "name": "p.png", "path": "/tmp/p.png", "createdAt": 1 },
            ],
            "references": [{ "kind": "quote" }],
        }))],
        tools_case(),
    )
    .await;
    let users = of_type(&built.events, "user/message");
    assert_matches(
        users[0],
        &json!({ "content": [{ "type": "text", "text": "/review\n问" }, { "type": "file", "attachment": file() }], "source": { "kind": "user" } }),
    );
    assert_eq!(
        users[1]["source"],
        json!({ "kind": "skill-invocation", "name": "review", "form": "instructions" })
    );
    assert_eq!(
        built.legacy.into_iter().collect::<Vec<_>>(),
        [("user-message".to_owned(), 1)]
    );
    assert_eq!(
        of_type(
            &built.events,
            &format!("{LEGACY_RECORD_PREFIX}user-message")
        ),
        [&json!({
            "messageId": "u1", "references": [{ "kind": "quote" }],
            "attachments": [{ "id": "i1", "kind": "image", "name": "p.png", "path": "/tmp/p.png", "createdAt": 1 }],
        })]
    );
}

#[tokio::test]
async fn blocks_items_and_notes_without_a_new_display_are_ignorable_records() {
    let built = log(
        vec![
            tool_user(json!({})),
            tool_reply(
                json!([
                    { "type": "approval", "requestId": "q1" },
                    tool(json!({ "type": "plan", "id": "pl1", "text": "计划", "status": "completed" })),
                    { "type": "text", "text": "好" },
                ]),
                json!({}),
            ),
            json!({ "id": "n1", "sessionId": "s-1", "role": "system", "content": "目标", "createdAt": 2000, "systemNote": { "kind": "goalPrompt" } }),
        ],
        tools_case(),
    )
    .await;
    assert_eq!(
        built.legacy.into_iter().collect::<Vec<_>>(),
        [
            ("approval".to_owned(), 1),
            ("plan".to_owned(), 1),
            ("system-note".to_owned(), 1)
        ]
    );
    let records: Vec<&Event> = built
        .events
        .iter()
        .filter(|event| event.kind.starts_with(LEGACY_RECORD_PREFIX))
        .collect();
    assert!(records.iter().all(|event| event.ignorable));
    let kinds: Vec<&str> = records.iter().map(|event| event.kind.as_str()).collect();
    assert_eq!(
        kinds,
        [
            format!("{LEGACY_RECORD_PREFIX}approval"),
            format!("{LEGACY_RECORD_PREFIX}plan"),
            format!("{LEGACY_RECORD_PREFIX}system-note"),
        ]
    );
}

#[tokio::test]
async fn stock_card_snapshots_follow_the_turn_with_new_card_ids() {
    // 所在正文块并进了前一段的留作旧内容
    let snapshot = |scope: &str, index: u64| {
        json!({
            "schemaVersion": 1, "turnId": "old-turn", "cardId": format!("old-turn:{scope}:{index}"), "cardIndex": index,
            "capturedAtMillis": 5, "quoteUpdatedAtMillis": 4, "params": { "symbol": "AAPL" }, "quote": { "symbol": "AAPL" },
        })
    };
    let built = log(
        vec![
            tool_user(json!({})),
            tool_reply(
                json!([
                    { "type": "text", "text": "一", "itemId": "x1" },
                    tool(json!({ "type": "toolCall", "id": "r1", "tool": "read", "arguments": {}, "output": "", "error": null, "status": "completed" })),
                    { "type": "text", "text": "二", "itemId": "x2" },
                    { "type": "text", "text": "三", "itemId": "x3" },
                ]),
                json!({ "stockCardSnapshotVersion": 1, "stockCardSnapshots": [snapshot("x2", 0), snapshot("x3", 0)] }),
            ),
        ],
        tools_case(),
    )
    .await;
    let end = built
        .events
        .iter()
        .position(|event| event.kind == "turn/end")
        .unwrap();
    let card = &built.events[end + 1];
    assert_eq!(card.kind, "plugin:ftai/stock-card");
    assert!(card.ignorable);
    assert_eq!(
        card.data,
        json!({ "turn": 1, "cardId": "text-1:0", "cardIndex": 0, "schemaVersion": 1, "capturedAtMillis": 5, "quoteUpdatedAtMillis": 4, "snapshot": { "params": { "symbol": "AAPL" }, "quote": { "symbol": "AAPL" } } })
    );
    assert_eq!(
        built.legacy.into_iter().collect::<Vec<_>>(),
        [("stock-card".to_owned(), 1)]
    );
}

// ── 会话的设置（session-settings.test.ts）────────────────────────────────────

fn legacy_session(fields: Value) -> Value {
    merge(json!({ "id": "s-1", "createdAt": 100 }), fields)
}

/// 只看类型与载荷。
fn settings(fields: Value, route: Option<&str>) -> Vec<(String, Value)> {
    session_settings(&legacy_session(fields), route)
        .into_iter()
        .map(|event| (event.kind.to_owned(), event.data))
        .collect()
}

fn permission(preset: &str, mode: &str, policy: &str) -> Vec<(String, Value)> {
    vec![
        ("permission/preset".into(), json!({ "preset": preset })),
        ("sandbox/mode".into(), json!({ "mode": mode })),
        ("approval/policy".into(), json!({ "policy": policy })),
    ]
}

#[test]
fn permissions_write_all_three_and_fall_back_like_the_legacy_app() {
    // 没记过的按旧版的回退算替我审批，认不出的按最严的请求批准
    let request = permission("read-only", "read-only", "ask");
    let auto_review = permission("guardian", "workspace-write", "ask");
    assert_eq!(
        settings(json!({ "permissionMode": "request" }), None),
        request
    );
    assert_eq!(
        settings(json!({ "permissionMode": "autoReview" }), None),
        auto_review
    );
    assert_eq!(
        settings(json!({ "permissionMode": "full" }), None),
        permission("danger-full-access", "danger-full-access", "never")
    );
    assert_eq!(settings(json!({}), None), auto_review);
    assert_eq!(settings(json!({ "permissionMode": "auto" }), None), request);
}

#[test]
fn model_selection_uses_the_route_and_keeps_effort_only_on_builtin_routes() {
    let model = |route: Option<&str>, fields: Value| -> Vec<(String, Value)> {
        settings(fields, route)
            .into_iter()
            .filter(|(kind, _)| kind == "model/selection")
            .collect()
    };
    let selection = |data: Value| vec![("model/selection".to_owned(), data)];
    assert_eq!(
        model(
            Some("ftai"),
            json!({ "selectedModel": "qwen/qwen3.7-plus" })
        ),
        selection(json!({ "provider": "ftai", "model": "qwen/qwen3.7-plus" }))
    );
    assert_eq!(
        model(
            Some("managed-alt"),
            json!({ "selectedModel": " managed-alt/google/gemini-3.7-flash ", "reasoningEffort": "xhigh" })
        ),
        selection(
            json!({ "provider": "managed-alt", "model": "managed-alt/google/gemini-3.7-flash", "reasoningEffort": "xhigh" })
        )
    );
    assert_eq!(
        model(
            Some("ftai"),
            json!({ "selectedModel": "m", "reasoningEffort": "default" })
        ),
        selection(json!({ "provider": "ftai", "model": "m" }))
    );
    // 导入的第三方路由不声明推理档位
    assert_eq!(
        model(
            Some("custom-1a2b3c4d"),
            json!({ "selectedModel": "gpt-5.6-sol", "reasoningEffort": "high" })
        ),
        selection(json!({ "provider": "custom-1a2b3c4d", "model": "gpt-5.6-sol" }))
    );
    assert_eq!(model(None, json!({ "selectedModel": "m" })), vec![]);
    assert_eq!(model(Some("ftai"), json!({ "selectedModel": " " })), vec![]);
}

#[test]
fn web_search_is_written_only_when_off_and_data_sources_when_selected() {
    let plugin = |fields: Value| -> Vec<(String, Value)> {
        settings(fields, None)
            .into_iter()
            .filter(|(kind, _)| kind.starts_with("plugin:"))
            .collect()
    };
    assert_eq!(
        plugin(json!({ "webSearchEnabled": true, "dataSourceSelections": [] })),
        vec![]
    );
    let selections =
        json!([{ "sourceId": "ftshare" }, { "sourceId": "finpowers", "categoryIds": ["macro"] }]);
    assert_eq!(
        plugin(json!({ "webSearchEnabled": false, "dataSourceSelections": selections })),
        vec![
            (
                "plugin:ftai/web-search".to_owned(),
                json!({ "enabled": false })
            ),
            (
                "plugin:ftai/data-sources".to_owned(),
                json!({ "selections": selections })
            ),
        ]
    );
}

#[test]
fn subagent_sessions_inherit_the_sandbox_and_never_ask() {
    let child = |mode: &str| -> Vec<(String, Value)> {
        subagent_settings(permission_of(&legacy_session(
            json!({ "permissionMode": mode }),
        )))
        .into_iter()
        .map(|event| (event.kind.to_owned(), event.data))
        .collect()
    };
    let delegated = |mode: &str| {
        vec![
            (
                "sandbox/mode".to_owned(),
                json!({ "mode": mode, "source": "delegation" }),
            ),
            (
                "approval/policy".to_owned(),
                json!({ "policy": "never", "source": "delegation" }),
            ),
        ]
    };
    assert_eq!(child("request"), delegated("read-only"));
    assert_eq!(child("autoReview"), delegated("workspace-write"));
    let mut full = delegated("danger-full-access");
    full.push((
        "permission/preset".to_owned(),
        json!({ "preset": "danger-full-access" }),
    ));
    assert_eq!(child("full"), full);
}

#[tokio::test]
async fn settings_follow_the_last_turn_and_plugin_records_are_ignorable() {
    let built = log(
        vec![
            json!({ "id": "u", "sessionId": "s-1", "role": "user", "content": "问", "createdAt": 110, "status": "done" }),
            json!({ "id": "a", "sessionId": "s-1", "role": "assistant", "content": "答", "createdAt": 120, "endedAt": 130, "status": "done" }),
        ],
        Case {
            created_at: 100,
            title: "",
            settings: session_settings(
                &legacy_session(json!({ "selectedProviderName": "FTAI", "selectedModel": "m", "permissionMode": "full", "webSearchEnabled": false })),
                Some("ftai"),
            ),
            ..Case::default()
        },
    )
    .await;
    let end = built
        .events
        .iter()
        .position(|event| event.kind == "turn/end")
        .unwrap();
    let tail: Vec<(&str, u64, bool)> = built.events[end + 1..]
        .iter()
        .map(|event| (event.kind.as_str(), event.time, event.ignorable))
        .collect();
    assert_eq!(
        tail,
        [
            ("model/selection", 130, false),
            ("permission/preset", 130, false),
            ("sandbox/mode", 130, false),
            ("approval/policy", 130, false),
            ("plugin:ftai/web-search", 130, true),
        ]
    );
}
