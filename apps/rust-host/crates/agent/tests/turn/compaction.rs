//! 下一代 Compact（Phase 1）端到端回放测试：
//! - 常规压力路径不提前 prune 新工具结果、不破坏摘要请求前缀缓存；
//! - 手动 `/compact <自定义重点>` 透传焦点指令并落盘 `command/run.args`；
//! - 最近两轮用户原话受硬上限保护（超大粘贴不卡死、不产生 6 倍 HTML 转义膨胀、连续多次压缩不重复）；
//! - 溢出恢复重注入缺失的 `AGENTS.md`、摘要超窗缩半一次、摘要失败时降级裁剪已消费结果并存原样 spill 文件；
//! - 基线被压缩后尾部增量对应的 `AGENTS.md` 被删时正确发出 remove。

use super::*;

#[tokio::test]
async fn pressure_never_prunes_new_tool_result_before_model_reads_it() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let file_path = workspace.path().join("report.txt");
    let content = format!(
        "{}\nMIDDLE_SECRET_42\n{}",
        "head-line\n".repeat(520),
        "tail-line\n".repeat(520)
    );
    std::fs::write(&file_path, &content).unwrap();

    let (url, gateway) = start_gateway().await;
    // 第 1 步：模型调用真实 read 工具，并回报接近 100K 窗口压力阈值的 prompt_tokens（35K > 100K-65536=34464）
    gateway.then(Scripted::Sse(sse(&[
        json!({
            "choices": [{
                "delta": {
                    "tool_calls": [{
                        "index": 0,
                        "id": "call_read_1",
                        "function": {
                            "name": "read",
                            "arguments": json!({ "file_path": file_path.to_string_lossy() }).to_string(),
                        }
                    }]
                }
            }]
        }),
        json!({ "choices": [{ "delta": {}, "finish_reason": "tool_calls" }] }),
        json!({ "choices": [], "usage": { "prompt_tokens": 35_000, "completion_tokens": 20 } }),
    ])));
    // 第 2 步压力压缩会先触发摘要（直接复用未 prune 的前缀），然后主请求发出
    gateway.then(Scripted::Sse(text_reply("compact-summary-ok", "stop")));
    gateway.then(Scripted::Sse(text_reply("verified-middle", "stop")));

    let (app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    app.context()
        .provide(
            ftai_agent::spill::SPILL,
            ftai_agent::spill::SpillStore::new(home.path().to_path_buf()),
        )
        .unwrap();
    let events = say(
        &engine,
        "session-no-early-prune",
        SMALL_MODEL,
        "Read report",
    )
    .await;

    // 常规压力路径绝不产生 compaction/prune
    assert!(
        !events.iter().any(|e| e["type"] == "compaction/prune"),
        "pressure path must not prune tool results"
    );
    // 紧接 tool/result 的主请求必须完整看到 MIDDLE_SECRET_42（未被裁掉中段）
    let requests = gateway.requests.lock();
    let final_req = requests.last().unwrap()["messages"].to_string();
    assert!(
        final_req.contains("MIDDLE_SECRET_42"),
        "newly returned tool result must reach the model intact"
    );
    session_shapes::check(home.path());
}

#[tokio::test]
async fn manual_compact_passes_custom_focus_and_retains_last_two_human_turns() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    gateway.then(Scripted::Sse(text_reply(&"alpha ".repeat(400), "stop")));
    gateway.then(Scripted::Sse(text_reply(&"beta ".repeat(400), "stop")));
    gateway.then(Scripted::Sse(text_reply(&"gamma ".repeat(400), "stop")));
    // 故意让摘要漏掉用户约束，验证宿主保护最近两轮真人原话
    gateway.then(Scripted::Sse(text_reply("minimal-summary", "stop")));
    gateway.then(Scripted::Sse(text_reply("follow-up-ok", "stop")));

    let (app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    app.context()
        .provide(
            ftai_agent::spill::SPILL,
            ftai_agent::spill::SpillStore::new(home.path().to_path_buf()),
        )
        .unwrap();
    let id = "session-focus-retain";
    say(&engine, id, MODEL, "TURN1_DROPPED_RULE").await;
    let session = engine.session(id).unwrap().unwrap();
    for (req_id, text) in [("r2", "TURN2_KEEP_RULE"), ("r3", "TURN3_KEEP_RULE")] {
        let mut follow = session.follow(session.events_json().len() as i64 - 1);
        turn::prompt(&engine, follow_up(id, req_id, text, Mode::Queue))
            .await
            .unwrap();
        follow_until_idle(&mut follow).await;
    }

    let focus = "保留数据库设计与关键报错";
    let outcome = compaction::compact_now_with_instructions(&engine, id, Some(focus))
        .await
        .unwrap();
    assert_eq!(outcome.kind, "success", "{}", outcome.text);

    // 验证 command/run 记录了自定义参数，且摘要请求包含该 focus
    let events = session.events_json();
    let cmd_run = find(&events, "command/run");
    assert_eq!(cmd_run["data"]["args"], focus);
    let summary_req = gateway.requests.lock()[3]["messages"].to_string();
    assert!(summary_req.contains(focus));

    // 续跑一轮：验证模型收到摘要 + 最近两轮用户原话（不带 Turn 1）
    let mut follow = session.follow(session.events_json().len() as i64 - 1);
    turn::prompt(&engine, follow_up(id, "r4", "go on", Mode::Queue))
        .await
        .unwrap();
    follow_until_idle(&mut follow).await;

    let resumed = gateway.requests.lock().last().unwrap()["messages"].to_string();
    assert!(resumed.contains("minimal-summary"));
    assert!(resumed.contains("TURN2_KEEP_RULE"));
    assert!(resumed.contains("TURN3_KEEP_RULE"));
    assert!(!resumed.contains("TURN1_DROPPED_RULE"));
    session_shapes::check(home.path());
}

/// 最后一次请求用的路由撤下（切换登录主体）之后压缩：会话还没换模型时报不可用、不替用户找别的路由；换过之后用换的那个，
/// 不等先发一条消息。原路由还在时照旧用最后一次请求的，换模型不改它（接着用前缀缓存）。
#[tokio::test]
async fn compaction_follows_the_selected_model_once_the_last_requested_one_is_gone() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    let (app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    let routes = app.context().get(LLM).unwrap();
    let spec = routes.resolve("ftai", MODEL).unwrap().model;
    let register = |provider: &str| {
        routes
            .register(
                app.context(),
                ModelRoute {
                    provider: provider.into(),
                    display_name: provider.into(),
                    models: vec![ModelSpec {
                        id: format!("{provider}-model"),
                        ..spec.clone()
                    }],
                },
                Arc::new(GatewayRoute(url.clone())),
            )
            .unwrap()
    };
    let (company, _personal) = (register("company"), register("personal"));
    let id = "session-switched-owner";
    let session = engine.create(id, None).await.unwrap();
    let requested = || gateway.requests.lock().last().unwrap()["model"].clone();
    for request in 1..=3 {
        gateway.then(Scripted::Sse(text_reply(&"alpha ".repeat(400), "stop")));
        let mut follow = session.follow(session.events_json().len() as i64 - 1);
        let mut prompt = prompt(id);
        prompt.request_id = format!("r{request}");
        let setup = prompt.setup.as_mut().unwrap();
        (setup.provider, setup.model) = ("company".into(), "company-model".into());
        turn::prompt(&engine, prompt).await.unwrap();
        follow_until_idle(&mut follow).await;
    }

    engine
        .select_model(&session, "personal", "personal-model", None)
        .unwrap();
    gateway.then(Scripted::Sse(text_reply("first summary", "stop")));
    let outcome = compaction::compact_now(&engine, id).await.unwrap();
    assert_eq!(outcome.kind, "success", "{}", outcome.text);
    assert_eq!(requested(), "company-model");

    engine
        .select_model(&session, "company", "company-model", None)
        .unwrap();
    gateway.then(Scripted::Sse(text_reply(&"beta ".repeat(400), "stop")));
    let mut follow = session.follow(session.events_json().len() as i64 - 1);
    turn::prompt(&engine, follow_up(id, "r4", "go on", Mode::Queue))
        .await
        .unwrap();
    follow_until_idle(&mut follow).await;
    company.replace(Vec::new());
    let sent = gateway.requests.lock().len();
    let outcome = compaction::compact_now(&engine, id).await.unwrap();
    assert_eq!(outcome.error_code.as_deref(), Some("MODEL_UNAVAILABLE"));
    assert_eq!(gateway.requests.lock().len(), sent);

    engine
        .select_model(&session, "personal", "personal-model", None)
        .unwrap();
    gateway.then(Scripted::Sse(text_reply("second summary", "stop")));
    let outcome = compaction::compact_now(&engine, id).await.unwrap();
    assert_eq!(outcome.kind, "success", "{}", outcome.text);
    assert_eq!(requested(), "personal-model");
    session_shapes::check(home.path());
}

#[tokio::test]
async fn oversized_user_paste_is_bounded_and_compacts_without_deadlock() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    gateway.then(Scripted::Sse(text_reply(&"reply ".repeat(800), "stop")));
    gateway.then(Scripted::Sse(text_reply("short-summary", "stop")));

    let (app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    app.context()
        .provide(
            ftai_agent::spill::SPILL,
            ftai_agent::spill::SpillStore::new(home.path().to_path_buf()),
        )
        .unwrap();
    let id = "session-huge-paste";
    let huge_paste = format!(
        "HEAD_USER_RULE {} TAIL_USER_RULE",
        "<div>log-entry</div>".repeat(1_500)
    );
    say(&engine, id, MODEL, &huge_paste).await;

    let outcome = compaction::compact_now(&engine, id).await.unwrap();
    assert_eq!(outcome.kind, "success", "{}", outcome.text);

    let events = engine.session(id).unwrap().unwrap().events_json();
    let checkpoint = events
        .iter()
        .find(|e| {
            e["type"] == "user/message" && e["data"]["source"]["kind"] == "compact-checkpoint"
        })
        .unwrap()
        .to_string();
    assert!(checkpoint.contains("HEAD_USER_RULE"));
    assert!(checkpoint.contains("TAIL_USER_RULE"));
    assert!(checkpoint.contains("truncated for compaction budget"));
    assert!(!checkpoint.contains("\\u003c"));
    session_shapes::check(home.path());
}

#[tokio::test]
async fn overflow_restores_workspace_instructions_on_same_step_retry() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    std::fs::write(
        workspace.path().join("AGENTS.md"),
        "WORKSPACE_RULE_ALPHA: never touch production db.",
    )
    .unwrap();

    let (url, gateway) = start_gateway().await;
    gateway.then(Scripted::Sse(text_reply(&"filler ".repeat(400), "stop")));
    gateway.then(Scripted::Sse(sse(&[
        json!({ "error": { "code": "context_length_exceeded" } }),
    ])));
    gateway.then(Scripted::Sse(text_reply("overflow-summary", "stop")));
    gateway.then(Scripted::Sse(text_reply("after-overflow-ok", "stop")));

    let (app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    app.context()
        .provide(
            ftai_agent::spill::SPILL,
            ftai_agent::spill::SpillStore::new(home.path().to_path_buf()),
        )
        .unwrap();
    let id = "session-overflow-agents-md";
    say(&engine, id, MODEL, "start task").await;
    let session = engine.session(id).unwrap().unwrap();
    let mut follow = session.follow(session.events_json().len() as i64 - 1);
    turn::prompt(&engine, follow_up(id, "r2", "continue", Mode::Queue))
        .await
        .unwrap();
    follow_until_idle(&mut follow).await;

    let retry_req = gateway.requests.lock().last().unwrap()["messages"].to_string();
    assert!(retry_req.contains("overflow-summary"));
    assert!(
        retry_req.contains("WORKSPACE_RULE_ALPHA"),
        "same-step overflow retry must restore compacted AGENTS.md"
    );
    session_shapes::check(home.path());
}

#[tokio::test]
async fn overflow_falls_back_to_verbatim_spill_prune_when_summary_fails() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let file_path = workspace.path().join("large.txt");
    let full_text = format!(
        "{}\nEXACT_MIDDLE_LINE_999\n{}",
        "line-a\n".repeat(900),
        "line-b\n".repeat(900)
    );
    std::fs::write(&file_path, &full_text).unwrap();

    let (url, gateway) = start_gateway().await;
    // Turn 1：read 超大文件并正常完成回复（该工具结果成为已消费结果）
    gateway.then(Scripted::Sse(sse(&[
        json!({
            "choices": [{
                "delta": {
                    "tool_calls": [{
                        "index": 0,
                        "id": "call_read_big",
                        "function": {
                            "name": "read",
                            "arguments": json!({ "file_path": file_path.to_string_lossy() }).to_string(),
                        }
                    }]
                }
            }]
        }),
        json!({ "choices": [{ "delta": {}, "finish_reason": "tool_calls" }] }),
    ])));
    gateway.then(Scripted::Sse(text_reply("read done", "stop")));
    // Turn 2：主请求报超窗 → 摘要返回被截断（Failure::Summary）→ 降级执行溢出裁剪（保留原样 spill）→ 重试成功
    gateway.then(Scripted::Sse(sse(&[
        json!({ "error": { "code": "context_length_exceeded" } }),
    ])));
    gateway.then(Scripted::Sse(text_reply("partial", "length")));
    gateway.then(Scripted::Sse(text_reply("recovered-via-prune", "stop")));

    let (app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    app.context()
        .provide(
            ftai_agent::spill::SPILL,
            ftai_agent::spill::SpillStore::new(home.path().to_path_buf()),
        )
        .unwrap();
    let id = "session-overflow-prune-fallback";
    say(&engine, id, MODEL, "read big file").await;
    let session = engine.session(id).unwrap().unwrap();
    let mut follow = session.follow(session.events_json().len() as i64 - 1);
    turn::prompt(&engine, follow_up(id, "r2", "next step", Mode::Queue))
        .await
        .unwrap();
    let events = events_of(&follow_until_idle(&mut follow).await);

    assert_eq!(
        find(&events, "turn/end")["data"]["reason"]["kind"],
        "completed"
    );
    let pruned_event = events
        .iter()
        .find(|e| e["type"] == "tool/result" && e["surfaceOp"]["op"] == "replace")
        .expect("expected fallback prune replacement");
    let pruned_text = pruned_event["data"]["message"]["content"][0]["text"]
        .as_str()
        .unwrap();
    assert!(pruned_text.contains("full output saved to "));
    // 提取 spill 路径并验证为原样可读文本（未做 JSON 逐行分片编码）
    let path_start =
        pruned_text.find("full output saved to ").unwrap() + "full output saved to ".len();
    let path_end = pruned_text[path_start..].find(" (").unwrap() + path_start;
    let spill_path = &pruned_text[path_start..path_end];
    let spilled = std::fs::read_to_string(spill_path).unwrap();
    assert!(spilled.contains("EXACT_MIDDLE_LINE_999"));
    assert!(!spilled.starts_with('"'));
}

#[tokio::test]
async fn summary_overflow_shrinks_range_once_and_succeeds() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    gateway.then(Scripted::Sse(text_reply(&"part-one ".repeat(350), "stop")));
    gateway.then(Scripted::Sse(text_reply(&"part-two ".repeat(350), "stop")));
    gateway.then(Scripted::Sse(text_reply(
        &"part-three ".repeat(350),
        "stop",
    )));
    // 第一次摘要请求超窗 → 缩半后第二次成功
    gateway.then(Scripted::Sse(sse(&[
        json!({ "error": { "code": "context_length_exceeded" } }),
    ])));
    gateway.then(Scripted::Sse(text_reply("shrunk-summary-ok", "stop")));

    let (app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    app.context()
        .provide(
            ftai_agent::spill::SPILL,
            ftai_agent::spill::SpillStore::new(home.path().to_path_buf()),
        )
        .unwrap();
    let id = "session-summary-shrink";
    say(&engine, id, MODEL, "turn 1").await;
    let session = engine.session(id).unwrap().unwrap();
    for (req_id, msg) in [("r2", "turn 2"), ("r3", "turn 3")] {
        let mut follow = session.follow(session.events_json().len() as i64 - 1);
        turn::prompt(&engine, follow_up(id, req_id, msg, Mode::Queue))
            .await
            .unwrap();
        follow_until_idle(&mut follow).await;
    }

    let outcome = compaction::compact_now(&engine, id).await.unwrap();
    assert_eq!(outcome.kind, "success", "{}", outcome.text);
    let requests = gateway.requests.lock();
    let first_summary_len = requests[3]["messages"].to_string().len();
    let second_summary_len = requests[4]["messages"].to_string().len();
    assert!(
        second_summary_len < first_summary_len,
        "shrunk summary request should be strictly shorter"
    );
    session_shapes::check(home.path());
}

#[tokio::test]
async fn repeated_compactions_do_not_duplicate_retained_user_quotes() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    gateway.then(Scripted::Sse(text_reply(&"work-a ".repeat(400), "stop")));
    gateway.then(Scripted::Sse(text_reply("summary-1", "stop")));
    gateway.then(Scripted::Sse(text_reply(&"work-b ".repeat(400), "stop")));
    gateway.then(Scripted::Sse(text_reply("summary-2", "stop")));

    let (app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    app.context()
        .provide(
            ftai_agent::spill::SPILL,
            ftai_agent::spill::SpillStore::new(home.path().to_path_buf()),
        )
        .unwrap();
    let id = "session-repeat-compact";
    say(&engine, id, MODEL, "UNIQUE_USER_CONSTRAINT_777").await;
    assert_eq!(
        compaction::compact_now(&engine, id).await.unwrap().kind,
        "success"
    );

    let session = engine.session(id).unwrap().unwrap();
    let mut follow = session.follow(session.events_json().len() as i64 - 1);
    turn::prompt(&engine, follow_up(id, "r2", "continue", Mode::Queue))
        .await
        .unwrap();
    follow_until_idle(&mut follow).await;

    assert_eq!(
        compaction::compact_now(&engine, id).await.unwrap().kind,
        "success"
    );

    let derived = serde_json::to_string(&session.derived_messages()).unwrap();
    assert_eq!(
        derived.matches("UNIQUE_USER_CONSTRAINT_777").count(),
        1,
        "retained user constraint must appear exactly once after repeated compactions"
    );
    session_shapes::check(home.path());
}

#[tokio::test]
async fn deleting_workspace_instructions_after_compaction_emits_remove() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let agents_md = workspace.path().join("AGENTS.md");
    std::fs::write(&agents_md, "RULE_V1").unwrap();

    let (url, gateway) = start_gateway().await;
    gateway.then(Scripted::Sse(text_reply(&"step-1 ".repeat(350), "stop")));
    gateway.then(Scripted::Sse(text_reply("step-2", "stop")));
    gateway.then(Scripted::Sse(text_reply("compact-summary", "stop")));
    gateway.then(Scripted::Sse(text_reply("step-3", "stop")));

    let (_app, engine) = engine(
        home.path(),
        workspace.path(),
        &url,
        ModelApi::OpenaiCompletions,
    )
    .await;
    let id = "session-delete-agents-md";
    say(&engine, id, MODEL, "turn 1").await;

    // 修改 AGENTS.md 产生增量更新（落在第二轮）
    std::fs::write(&agents_md, "RULE_V2").unwrap();
    let session = engine.session(id).unwrap().unwrap();
    let mut follow = session.follow(session.events_json().len() as i64 - 1);
    turn::prompt(&engine, follow_up(id, "r2", "turn 2", Mode::Queue))
        .await
        .unwrap();
    follow_until_idle(&mut follow).await;

    // 手动压缩吞掉基线，保留末尾
    assert_eq!(
        compaction::compact_now(&engine, id).await.unwrap().kind,
        "success"
    );

    // 删除 AGENTS.md 后发第 3 轮：不能残留已删除的旧规则
    std::fs::remove_file(&agents_md).unwrap();
    let mut follow = session.follow(session.events_json().len() as i64 - 1);
    turn::prompt(&engine, follow_up(id, "r3", "turn 3", Mode::Queue))
        .await
        .unwrap();
    let events = events_of(&follow_until_idle(&mut follow).await);

    let all_text = serde_json::to_string(&events).unwrap();
    assert!(
        !all_text.contains("RULE_V2") || all_text.contains("removed"),
        "deleted AGENTS.md must not linger without a remove notice"
    );
}
