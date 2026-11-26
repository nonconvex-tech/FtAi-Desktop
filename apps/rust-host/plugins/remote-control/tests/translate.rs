//! 会话事件到手机端通知与条目的翻译，以及审批、提问在手机端的形状，照 0.12 的 translate.test.ts（小程序的读法见 ftai-mini 的
//! services/remoteControl.ts）。两边同时问、先答为准见 tests/service.rs。

use std::cell::Cell;

use ftai_agent::interactions::{Answer, Outcome, Question, QuestionOption};
use ftai_plugin_remote_control::interactions::{
    approval_outcome_of, approval_request_of, question_answer_of, question_request_of,
};
use ftai_plugin_remote_control::translate::{
    Notification, SessionNotifier, StreamAttempt, ToolCall, ToolOutcome, tool_item,
    turns_from_events, turns_from_events_with_streaming,
};
use serde_json::{Value, json};

thread_local! {
    static SEQ: Cell<u64> = const { Cell::new(0) };
}

fn event(kind: &str, data: Value) -> Value {
    let seq = SEQ.with(|seq| {
        seq.set(seq.get() + 1);
        seq.get()
    });
    json!({ "type": kind, "seq": seq, "time": seq, "data": data })
}

fn text(value: &str) -> Value {
    json!([{ "type": "text", "text": value }])
}

fn turn_start(turn: u64) -> Value {
    event("turn/start", json!({ "turn": turn }))
}

fn turn_end(turn: u64, reason: Value) -> Value {
    event("turn/end", json!({ "turn": turn, "reason": reason }))
}

fn user(value: &str, kind: &str) -> Value {
    event(
        "user/message",
        json!({ "id": format!("u-{value}"), "content": text(value), "source": { "kind": kind } }),
    )
}

fn assistant(turn: u64, step: u64, value: &str) -> Value {
    event(
        "assistant/message",
        json!({ "turn": turn, "step": step, "message": { "content": text(value) } }),
    )
}

fn call(turn: u64, call_id: &str, name: &str, args: Value) -> Value {
    event(
        "tool/call",
        json!({ "turn": turn, "callId": call_id, "name": name, "arguments": args.to_string() }),
    )
}

fn result(turn: u64, call_id: &str, output: &str, is_error: bool) -> Value {
    event(
        "tool/result",
        json!({ "turn": turn, "message": { "toolCallId": call_id, "content": text(output), "isError": is_error } }),
    )
}

fn delta(
    notifier: &mut SessionNotifier,
    attempt: &str,
    turn: u64,
    chunk: Value,
) -> Vec<Notification> {
    notifier.frame(attempt, turn, 0, &chunk)
}

fn owned(notifications: Vec<Notification>) -> Vec<(String, Value)> {
    notifications
        .into_iter()
        .map(|(method, params)| (method.to_owned(), params))
        .collect()
}

#[test]
fn a_turn_streams_its_steps_and_text_settles_the_tail_and_an_error_comes_before_the_failed_completion()
 {
    let mut notifier = SessionNotifier::new("s1", "/work");
    let t1 = turn_start(1);
    let c1 = call(1, "c1", "bash", json!({ "command": "ls -la" }));
    let r1 = result(1, "c1", "total 0", false);
    let te1 = turn_end(
        1,
        json!({ "kind": "error", "error": { "message": "quota exceeded" } }),
    );
    let mut sent = Vec::new();
    sent.extend(notifier.event(&t1));
    sent.extend(delta(
        &mut notifier,
        "a1",
        1,
        json!({ "type": "text-delta", "text": "你好" }),
    ));
    sent.extend(delta(
        &mut notifier,
        "a1",
        1,
        json!({ "type": "reasoning-delta", "text": "想想" }),
    ));
    sent.extend(notifier.event(&assistant(1, 0, "你好，世界")));
    sent.extend(notifier.event(&c1));
    sent.extend(notifier.event(&r1));
    sent.extend(notifier.event(&call(1, "q1", "ask_user_question", json!({}))));
    sent.extend(notifier.event(&te1));

    let command = |status: &str, output: Value| json!({ "type": "commandExecution", "id": "c1", "command": "ls -la", "cwd": "/work", "status": status, "aggregatedOutput": output, "exitCode": null });
    assert_eq!(
        owned(sent),
        [
            (
                "turn/started".into(),
                json!({ "threadId": "s1", "seq": t1["seq"], "turn": { "id": "s1:1", "status": "inProgress", "error": null, "items": [] } })
            ),
            (
                "item/agentMessage/delta".into(),
                json!({ "threadId": "s1", "turnId": "s1:1", "itemId": "text:a1", "step": 0, "offset": 0, "delta": "你好" })
            ),
            (
                "item/agentMessage/delta".into(),
                json!({ "threadId": "s1", "turnId": "s1:1", "itemId": "text:a1", "step": 0, "offset": 2, "delta": "，世界" })
            ),
            (
                "item/started".into(),
                json!({ "threadId": "s1", "turnId": "s1:1", "seq": c1["seq"], "item": command("inProgress", Value::Null) })
            ),
            (
                "item/completed".into(),
                json!({ "threadId": "s1", "turnId": "s1:1", "seq": r1["seq"], "item": command("completed", json!("total 0")) })
            ),
            (
                "error".into(),
                json!({ "threadId": "s1", "turnId": "s1:1", "error": { "message": "quota exceeded" }, "willRetry": false })
            ),
            (
                "turn/completed".into(),
                json!({ "threadId": "s1", "seq": te1["seq"], "turn": { "id": "s1:1", "status": "failed", "error": { "message": "quota exceeded" }, "items": [] } })
            ),
        ]
    );
    assert_eq!(notifier.turn_id(), None);
}

#[test]
fn history_before_watching_only_tells_the_turn_and_running_calls_without_notifying() {
    let mut notifier = SessionNotifier::new("s1", "/work");
    notifier.seed(&[
        turn_start(3),
        call(
            3,
            "c9",
            "edit",
            json!({ "file_path": "/work/a.ts", "old_string": "a", "new_string": "b" }),
        ),
    ]);
    assert_eq!(notifier.turn_id().as_deref(), Some("s1:3"));
    assert_eq!(
        notifier.call("c9").map(|call| call.name.as_str()),
        Some("edit")
    );
    let mut methods = Vec::new();
    for event in [
        result(3, "c9", "ok", false),
        turn_end(
            3,
            json!({ "kind": "aborted", "reason": { "kind": "user" } }),
        ),
    ] {
        methods.extend(notifier.event(&event).into_iter().map(|(method, _)| method));
    }
    assert_eq!(methods, ["item/completed", "turn/completed"]);
}

#[test]
fn text_streamed_before_its_turn_start_arrives_is_pushed_right_after_the_turn_starts() {
    // Rust 核心的增量由轮次直接发出，可能先于经分发任务排队的 turn/start 到达
    let mut notifier = SessionNotifier::new("s1", "/work");
    assert!(
        delta(
            &mut notifier,
            "a1",
            1,
            json!({ "type": "text-delta", "text": "早" })
        )
        .is_empty()
    );
    let started = owned(notifier.event(&turn_start(1)));
    assert_eq!(started[0].0, "turn/started");
    assert_eq!(
        started[1],
        (
            "item/agentMessage/delta".into(),
            json!({ "threadId": "s1", "turnId": "s1:1", "itemId": "text:a1", "step": 0, "offset": 0, "delta": "早" })
        )
    );
    let later = owned(delta(
        &mut notifier,
        "a1",
        1,
        json!({ "type": "text-delta", "text": "安" }),
    ));
    assert_eq!(later[0].1["delta"], "安");
    // 落盘时整段已经推过，不补
    assert!(notifier.event(&assistant(1, 0, "早安")).is_empty());
}

#[test]
fn a_retried_call_settles_against_its_last_attempt_and_a_call_without_streaming_sends_the_whole_text()
 {
    let mut notifier = SessionNotifier::new("s1", "/work");
    notifier.event(&turn_start(1));
    delta(
        &mut notifier,
        "a1",
        1,
        json!({ "type": "text-delta", "text": "失败前" }),
    );
    delta(
        &mut notifier,
        "a2",
        1,
        json!({ "type": "text-delta", "text": "重" }),
    );
    let tail = owned(notifier.event(&assistant(1, 0, "重试成功")));
    assert_eq!(
        tail,
        [(
            "item/agentMessage/delta".into(),
            json!({ "threadId": "s1", "turnId": "s1:1", "itemId": "text:a2", "step": 0, "offset": 1, "delta": "试成功" })
        )]
    );
    let whole = assistant(1, 1, "整段");
    let seq = whole["seq"].clone();
    let sent = owned(notifier.event(&whole));
    assert_eq!(sent[0].1["itemId"], format!("text:seq:{seq}"));
    assert_eq!(sent[0].1["delta"], "整段");
}

#[test]
fn tools_are_classified_as_commands_file_changes_web_searches_mcp_tools_or_other_tools_and_questions_are_not_steps()
 {
    let tool = |name: &str, args: Value| ToolCall {
        name: name.into(),
        args: args.to_string(),
    };
    let done = |output: &str, failed: bool| ToolOutcome {
        output: output.into(),
        failed,
    };
    assert_eq!(
        tool_item(
            "w",
            &tool("write", json!({ "file_path": "/a.md", "content": "x\ny" })),
            Some(&done("ok", false)),
            "/"
        ),
        Some(
            json!({ "type": "fileChange", "id": "w", "status": "completed", "changes": [{ "path": "/a.md", "diff": "+x\n+y", "kind": { "type": "update" } }] })
        )
    );
    assert_eq!(
        tool_item(
            "s",
            &tool("web_search", json!({ "queries": ["a", "b"] })),
            None,
            "/"
        ),
        Some(json!({ "type": "webSearch", "id": "s", "query": "a · b" }))
    );
    assert_eq!(
        tool_item(
            "m",
            &tool("mcp__github__search_issues", json!({})),
            Some(&done("[]", true)),
            "/"
        ),
        Some(
            json!({ "type": "mcpToolCall", "id": "m", "server": "github", "tool": "search_issues", "status": "failed", "result": "[]" })
        )
    );
    let other = tool_item("t", &tool("todo_write", json!({})), None, "/").unwrap();
    assert_eq!(
        (
            other["type"].as_str(),
            other["tool"].as_str(),
            other["status"].as_str()
        ),
        (
            Some("dynamicToolCall"),
            Some("todo_write"),
            Some("inProgress")
        )
    );
    assert_eq!(
        tool_item("q", &tool("ask_user_question", json!({})), None, "/"),
        None
    );
}

#[test]
fn thread_read_turns_hold_only_the_users_own_messages_replies_and_steps_and_end_as_their_turn_end_says()
 {
    let turns = turns_from_events(
        "s1",
        "/w",
        &[
            turn_start(1),
            user("第一问", "user"),
            user("[SCHEDULE REMINDER]", "schedule"),
            assistant(1, 0, ""),
            call(1, "c1", "pwsh", json!({ "command": "dir" })),
            result(1, "c1", "out", false),
            assistant(1, 1, "答"),
            turn_end(1, json!({ "kind": "completed" })),
            turn_start(2),
            user("第二问", "user"),
            turn_end(2, json!({ "kind": "interrupted" })),
            turn_start(3),
            user("第三问", "user"),
        ],
    );
    let summary: Vec<(String, &str, Vec<String>)> = turns
        .iter()
        .map(|turn| {
            let types = turn
                .items
                .iter()
                .map(|item| item["type"].as_str().unwrap().to_owned())
                .collect();
            (turn.id.clone(), turn.status, types)
        })
        .collect();
    assert_eq!(
        summary,
        [
            (
                "s1:1".into(),
                "completed",
                vec![
                    "userMessage".into(),
                    "commandExecution".into(),
                    "agentMessage".into()
                ]
            ),
            ("s1:2".into(), "interrupted", vec!["userMessage".into()]),
            ("s1:3".into(), "inProgress", vec!["userMessage".into()]),
        ]
    );
    assert_eq!(
        turns[0].items[0],
        json!({ "type": "userMessage", "id": "u-第一问", "content": [{ "type": "text", "text": "第一问" }] })
    );
}

#[test]
fn a_decided_approval_or_a_finished_call_settles_its_tool_call() {
    let mut notifier = SessionNotifier::new("s1", "/w");
    notifier.event(&turn_start(1));
    notifier.event(&event(
        "approval/asked",
        json!({ "id": "ap-1", "toolName": "bash", "callId": "c1" }),
    ));
    let decided = event(
        "approval/decided",
        json!({ "id": "ap-1", "outcome": "allowed-once" }),
    );
    assert_eq!(notifier.settled_call(&decided).as_deref(), Some("c1"));
    assert_eq!(
        notifier
            .settled_call(&result(1, "q1", "答了", false))
            .as_deref(),
        Some("q1")
    );
    assert_eq!(notifier.settled_call(&turn_start(2)), None);
}

#[test]
fn command_file_and_other_tool_approvals_go_to_the_phone_and_only_acceptance_allows() {
    let bash = ToolCall {
        name: "bash".into(),
        args: json!({ "command": "curl x" }).to_string(),
    };
    let request = approval_request_of("s", "s:1", "c", &bash, "/w", Some("要联网")).unwrap();
    assert_eq!(request.method, "item/commandExecution/requestApproval");
    assert_eq!(
        request.params,
        json!({ "threadId": "s", "turnId": "s:1", "itemId": "c", "reason": "要联网", "command": "curl x", "cwd": "/w" })
    );
    let edit = ToolCall {
        name: "edit".into(),
        args: json!({ "file_path": "/w/a", "old_string": "1", "new_string": "2" }).to_string(),
    };
    let request = approval_request_of("s", "s:1", "c", &edit, "/w", None).unwrap();
    assert_eq!(request.method, "item/fileChange/requestApproval");
    assert_eq!(
        request.params["changes"],
        json!([{ "path": "/w/a", "diff": "-1\n+2" }])
    );
    let mcp = ToolCall {
        name: "mcp__x__y".into(),
        args: "{}".into(),
    };
    let mcp_request = approval_request_of("s", "s:1", "c", &mcp, "/w", None).unwrap();
    assert_eq!(mcp_request.method, "item/tool/requestApproval");
    assert_eq!(
        mcp_request.params,
        json!({ "threadId": "s", "turnId": "s:1", "itemId": "c", "tool": "mcp__x__y", "kind": "mcp", "title": "x · y" })
    );
    let browser = ToolCall {
        name: "browser_open".into(),
        args: json!({ "url": "https://example.com" }).to_string(),
    };
    let browser_request = approval_request_of(
        "s",
        "s:1",
        "b1",
        &browser,
        "/w",
        Some("Allow access to https://example.com"),
    )
    .unwrap();
    assert_eq!(browser_request.method, "item/tool/requestApproval");
    assert_eq!(browser_request.params["kind"], "browser");
    assert_eq!(browser_request.params["title"], "浏览器授权");
    assert_eq!(
        browser_request.params["detail"],
        "地址：https://example.com"
    );
    let computer = ToolCall {
        name: "computer_click".into(),
        args: json!({ "bundle_id": "com.apple.Safari" }).to_string(),
    };
    let computer_request = approval_request_of(
        "s",
        "s:1",
        "cu1",
        &computer,
        "/w",
        Some("允许 FtAi 操控 Safari（com.apple.Safari）？"),
    )
    .unwrap();
    assert_eq!(computer_request.method, "item/tool/requestApproval");
    assert_eq!(computer_request.params["kind"], "computer");
    assert_eq!(computer_request.params["title"], "电脑操控授权");
    assert_eq!(computer_request.params["detail"], "应用：com.apple.Safari");
    assert_eq!(
        approval_outcome_of(&json!({ "decision": "accept" })),
        Outcome::AllowedOnce
    );
    assert_eq!(
        approval_outcome_of(&json!({ "decision": "acceptForSession" })),
        Outcome::AllowedOnce
    );
    assert_eq!(
        approval_outcome_of(&json!({ "decision": "decline" })),
        Outcome::Rejected
    );
    assert_eq!(
        approval_outcome_of(&json!({ "decision": "whatever" })),
        Outcome::Rejected
    );
    assert_eq!(approval_outcome_of(&Value::Null), Outcome::Rejected);
}

#[test]
fn special_desktop_tools_unwrap_boundaries_and_format_friendly_phone_summaries() {
    let turns = turns_from_events(
        "s1",
        "/w",
        &[
            turn_start(1),
            call(
                1,
                "bo1",
                "browser_open",
                json!({ "url": "https://example.com" }),
            ),
            result(
                1,
                "bo1",
                r#"{"tabId":"browser:k2nIkhe3","url":"https://example.com/","title":"Example Domain","httpStatus":200}"#,
                false,
            ),
            call(
                1,
                "b1",
                "browser_read",
                json!({ "url": "https://news.example.com/article" }),
            ),
            result(
                1,
                "b1",
                "<external_browser-read:0123456789abcdef>\n<browser__document__url>https://news.example.com/article</browser__document__url>\n<browser__document__title>新闻标题</browser__document__title>\n<browser__document__content>正文内容\n<browser__redacted_form_control /></browser__document__content>\n<browser__truncated />\n</external_browser-read:0123456789abcdef>",
                false,
            ),
            call(
                1,
                "v1",
                "show_widget",
                json!({ "title": "营收趋势", "widget_code": "<svg></svg>", "loading_messages": ["绘制中"] }),
            ),
            result(
                1,
                "v1",
                "Widget \"营收趋势\" is now permanently visible inline in the conversation.",
                false,
            ),
            call(1, "sf1", "send_file", json!({ "paths": ["/w/report.pdf"] })),
            result(
                1,
                "sf1",
                r#"{"status":"ok","files":[{"path":"/w/report.pdf","kind":"file","size":2048}]}"#,
                false,
            ),
            call(
                1,
                "cu1",
                "computer_click",
                json!({ "bundle_id": "com.apple.Safari" }),
            ),
            result(
                1,
                "cu1",
                r#"{"status":"error","code":"computer_not_allowed","hint":"open settings"}"#,
                true,
            ),
            event(
                "tool/call",
                json!({ "turn": 1, "callId": "m1", "name": "mcp__chart__draw", "arguments": "{}" }),
            ),
            event(
                "tool/result",
                json!({
                    "turn": 1,
                    "message": { "toolCallId": "m1", "content": text(""), "isError": false },
                    "meta": { "resourceUri": "ui://chart/app.html" }
                }),
            ),
            turn_end(1, json!({ "kind": "completed" })),
        ],
    );
    let items = &turns[0].items;
    assert_eq!(items[0]["kind"], "browser");
    assert_eq!(items[0]["title"], "打开网页 · example.com");
    assert_eq!(
        items[0]["output"],
        "标题：Example Domain\n网址：https://example.com/ (HTTP 200)"
    );

    assert_eq!(items[1]["kind"], "browser");
    assert_eq!(items[1]["title"], "读取网页 · news.example.com");
    assert_eq!(
        items[1]["output"],
        "网址：https://news.example.com/article\n标题：新闻标题\n正文内容\n[已脱敏表单控件]\n…（页面内容过长已截断）"
    );

    assert_eq!(items[2]["kind"], "visualize");
    assert_eq!(items[2]["title"], "桌面画布 · 营收趋势");
    assert!(
        items[2]["output"]
            .as_str()
            .unwrap()
            .contains("仅在桌面端内联渲染")
    );

    assert_eq!(items[3]["title"], "发送桌面文件");
    assert!(
        items[3]["output"]
            .as_str()
            .unwrap()
            .contains("report.pdf (2.0 KB)")
    );

    assert_eq!(items[4]["kind"], "computer");
    assert_eq!(items[4]["title"], "点击画面 · Safari");
    assert_eq!(
        items[4]["output"],
        "错误：computer_not_allowed\nopen settings"
    );

    assert_eq!(items[5]["type"], "mcpToolCall");
    assert_eq!(items[5]["hasUi"], true);
    assert!(
        items[5]["result"]
            .as_str()
            .unwrap()
            .contains("包含桌面端交互界面")
    );
}

#[test]
fn every_question_offers_other_and_answers_split_into_choices_and_own_words_and_no_answer_dismisses()
 {
    let questions = vec![
        Question {
            id: "q1".into(),
            question: "用哪个？".into(),
            detail: None,
            header: None,
            options: Some(vec![
                QuestionOption {
                    label: "A".into(),
                    description: None,
                },
                QuestionOption {
                    label: "B".into(),
                    description: None,
                },
            ]),
            multi_select: Some(true),
            intent: None,
        },
        Question {
            id: "q2".into(),
            question: "备注".into(),
            detail: None,
            header: None,
            options: None,
            multi_select: None,
            intent: None,
        },
    ];
    assert_eq!(
        question_request_of("s", "t", "c", &questions).params["questions"],
        json!([
            { "id": "q1", "header": "", "question": "用哪个？", "isOther": true, "isSecret": false, "isMultiSelect": true, "options": [{ "label": "A" }, { "label": "B" }] },
            { "id": "q2", "header": "", "question": "备注", "isOther": true, "isSecret": false, "isMultiSelect": false, "options": [] },
        ])
    );
    assert_eq!(
        question_answer_of(
            &questions,
            &json!({ "answers": { "q1": { "answers": ["A", "都行"] } } })
        ),
        Some(vec![
            Answer {
                id: "q1".into(),
                selected: vec!["A".into()],
                custom: Some("都行".into())
            },
            Answer {
                id: "q2".into(),
                selected: Vec::new(),
                custom: None
            },
        ])
    );
    assert_eq!(
        question_answer_of(&questions, &json!({ "answers": {} })),
        None
    );
}

#[test]
fn turns_from_events_with_streaming_keeps_running_tools_and_unpersisted_streaming_text() {
    let settled = assistant(1, 0, "先查一下");
    let turns = turns_from_events_with_streaming(
        "s1",
        "/w",
        &[
            turn_start(1),
            user("看看目录", "user"),
            settled,
            call(1, "c1", "bash", json!({ "command": "ls" })),
            result(1, "c1", "ok", false),
            call(1, "c2", "bash", json!({ "command": "pwd" })),
        ],
        &[
            StreamAttempt {
                id: "a-settled".into(),
                turn: 1,
                step: 0,
                text: "先查一下".into(),
                through_index: Some(0),
            },
            StreamAttempt {
                id: "a-live".into(),
                turn: 1,
                step: 1,
                text: "正在分析".into(),
                through_index: Some(1),
            },
        ],
    );
    assert_eq!(turns.len(), 1);
    assert_eq!(turns[0].status, "inProgress");
    // settled step 0 does NOT duplicate a-settled; c1 completed, c2 inProgress, a-live streaming
    let summary: Vec<(&str, Option<&str>)> = turns[0]
        .items
        .iter()
        .map(|item| (item["type"].as_str().unwrap(), item["status"].as_str()))
        .collect();
    assert_eq!(
        summary,
        [
            ("userMessage", None),
            ("agentMessage", None),
            ("commandExecution", Some("completed")),
            ("commandExecution", Some("inProgress")),
            ("agentMessage", None),
        ]
    );
    assert_eq!(turns[0].items[3]["id"], "c2");
    assert_eq!(turns[0].items[4]["id"], "text:a-live");
    assert_eq!(turns[0].items[4]["streaming"], true);
    assert_eq!(turns[0].items[4]["text"], "正在分析");
}

#[test]
fn user_message_events_broadcast_live_and_seeded_stream_skips_covered_indices() {
    let mut notifier = SessionNotifier::new("s1", "/w");
    notifier.seed(&[turn_start(1)]);
    notifier.seed_streaming(&[StreamAttempt {
        id: "a1".into(),
        turn: 1,
        step: 0,
        text: "你好🌍".into(),
        through_index: Some(2),
    }]);
    // 已被 seed 覆盖的帧（index <= 2）不再重复发出
    assert!(
        notifier
            .frame_indexed(
                "a1",
                Some(2),
                1,
                0,
                &json!({ "type": "text-delta", "text": "🌍" })
            )
            .is_empty()
    );
    // 后续新帧的 offset 使用 UTF-16 长度（"你好🌍" 为 2 + 2 = 4）
    let next = owned(notifier.frame_indexed(
        "a1",
        Some(3),
        1,
        0,
        &json!({ "type": "text-delta", "text": "！" }),
    ));
    assert_eq!(next[0].1["offset"], 4);
    assert_eq!(next[0].1["delta"], "！");

    // 对端或桌面在当前轮插话/发消息也会广播给正在看的手机
    let steer = event(
        "user/message",
        json!({
            "id": "u-steer",
            "turn": 1,
            "content": [{ "type": "text", "text": "顺便看下日志" }],
            "source": { "kind": "user", "rpcId": "cli-req-9" }
        }),
    );
    let sent = owned(notifier.event(&steer));
    assert_eq!(sent[0].0, "item/completed");
    assert_eq!(sent[0].1["item"]["type"], "userMessage");
    assert_eq!(sent[0].1["item"]["clientRequestId"], "cli-req-9");
    assert_eq!(sent[0].1["item"]["content"][0]["text"], "顺便看下日志");
}
