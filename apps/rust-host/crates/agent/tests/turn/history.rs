//! 从模型收到的工具结果取引用，检查压缩、重启之后仍可逐字回读同一会话里的原始内容。

use super::*;

const SESSION: &str = "session-history-replay";
const QUERY: &str = "批次-731508";
const USER: &str = "原话📌 请核对批次-731508，只看已结算的行。";
const ANSWER: &str = "核对完成，批次-731508 有两行已结算。";
const MIDDLE: &str = "批次-731508 净额为 4379 元 ✅";

async fn boot(home: &Path, workspace: &Path, url: &str) -> (App, Arc<Engine>) {
    let (app, engine) = engine(home, workspace, url, ModelApi::OpenaiCompletions).await;
    app.register(ftai_agent::deferred::plugin()).unwrap();
    app.enable("tool-search", Value::Null).unwrap();
    assert_eq!(
        app.settled("tool-search").await.unwrap(),
        PluginStatus::Active
    );
    (app, engine)
}

fn tool_text<'a>(request: &'a Value, id: &str) -> &'a str {
    let message = request["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["role"] == "tool" && m["tool_call_id"] == id)
        .unwrap_or_else(|| panic!("模型未收到工具结果 {id}"));
    message["content"].as_str().unwrap()
}

fn tool_json(request: &Value, id: &str) -> Value {
    let text = tool_text(request, id);
    serde_json::from_str(text).unwrap_or_else(|_| panic!("{id} 未返回 JSON：{text}"))
}

async fn compact_ledger(engine: &Arc<Engine>, gateway: &Gateway, path: &Path) -> String {
    let rows = format!("记录📊{}\n", "-".repeat(96)).repeat(80);
    std::fs::write(path, format!("{rows}{MIDDLE}\n{rows}")).unwrap();
    let args = json!({"file_path": path}).to_string();
    gateway.then(Scripted::Sse(tool_calls(&[("ledger", "read", &args)])));
    gateway.then(Scripted::Sse(text_reply(ANSWER, "stop")));
    say(engine, SESSION, MODEL, USER).await;
    let original = tool_text(gateway.requests.lock().unwrap().last().unwrap(), "ledger").to_owned();
    assert!(original.contains(MIDDLE));

    // 第一份检查点还可能保留首轮原话。再推进一轮，让它退出最近两轮的引文范围。
    for summary in ["checkpoint-one", "checkpoint-two"] {
        gateway.then(Scripted::Sse(text_reply(
            &"Working notes. ".repeat(600),
            "stop",
        )));
        say(engine, SESSION, MODEL, "Record the next review.").await;
        gateway.then(Scripted::Sse(text_reply(summary, "stop")));
        let outcome = compaction::compact_now(engine, SESSION).await.unwrap();
        assert_eq!(outcome.kind, "success", "{}", outcome.text);
        let seq = outcome.source_event_seq.expect("未生成摘要");
        let events = engine.session(SESSION).unwrap().unwrap().events_json();
        let saved = &events[seq as usize]["data"]["summary"];
        assert_eq!(saved, &json!([{"type": "text", "text": summary}]));
    }
    original
}

#[tokio::test]
async fn search_and_read_originals_after_repeated_compaction_and_restart() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let path = workspace.path().join("ledger.txt");
    let (url, gateway) = start_gateway().await;
    let original = {
        let (app, engine) = boot(home.path(), workspace.path(), &url).await;
        let original = compact_ledger(&engine, &gateway, &path).await;
        app.shutdown();
        original
    };

    std::fs::write(&path, "替换后的账本").unwrap();
    gateway.requests.lock().unwrap().clear();
    let (_app, engine) = boot(home.path(), workspace.path(), &url).await;
    gateway.then(Scripted::Sse(tool_calls(&[(
        "load",
        "tool_search",
        r#"{"query":"select:history_search,history_read"}"#,
    )])));
    // 三种来源有相同的关键字，只有按角色找对原文，随后的回读才能逐字相符。
    let search = |role: &str| json!({"query": QUERY, "role": role}).to_string();
    gateway.then(Scripted::Sse(tool_calls(&[
        ("find_user", "history_search", &search("user")),
        ("find_assistant", "history_search", &search("assistant")),
        ("find_tool", "history_search", &search("tool")),
    ])));
    gateway.then(Scripted::Sse(text_reply("Found the records.", "stop")));
    say(&engine, SESSION, MODEL, "Find the original records.").await;
    let [user, assistant, tool] = {
        let requests = gateway.requests.lock().unwrap();
        let resumed = requests.first().unwrap();
        let messages = resumed["messages"].to_string();
        assert!(messages.contains("checkpoint-two"));
        assert!(!messages.contains(QUERY));
        let has_tool = |request: &Value, name: &str| {
            request["tools"]
                .as_array()
                .unwrap()
                .iter()
                .any(|t| t["function"]["name"] == name)
        };
        assert!(has_tool(resumed, "tool_search"));
        for name in ["history_search", "history_read"] {
            assert!(!has_tool(resumed, name));
            assert!(
                has_tool(&requests[1], name),
                "未按需加载 {name}，tool_search 返回 {}",
                tool_text(&requests[1], "load")
            );
        }
        let results = requests.last().unwrap();
        [
            ("user", USER),
            ("assistant", ANSWER),
            ("tool", original.as_str()),
        ]
        .map(|(role, source)| {
            let result = tool_json(results, &format!("find_{role}"));
            let hit = &result["results"][0];
            assert_eq!(hit["role"], role, "{result}");
            assert!(hit["snippet"].as_str().unwrap().contains(QUERY));
            let (before, _) = source.split_once(QUERY).unwrap();
            assert_eq!(hit["offset"], before.chars().count());
            let mut args = json!({"ref": hit["ref"]});
            if role == "tool" {
                // 真实 read 结果还含行号和文件头，偏移量必须按当时的工具文本计算。
                args["offset"] = hit["offset"].clone();
                args["limit"] = MIDDLE.chars().count().into();
            }
            args.to_string()
        })
    };
    gateway.then(Scripted::Sse(tool_calls(&[
        ("read_user", "history_read", &user),
        ("read_assistant", "history_read", &assistant),
        ("read_tool", "history_read", &tool),
    ])));
    gateway.then(Scripted::Sse(text_reply("Verified.", "stop")));
    say(&engine, SESSION, MODEL, "Read the originals.").await;
    let requests = gateway.requests.lock().unwrap();
    let results = requests.last().unwrap();
    assert_eq!(tool_json(results, "read_user")["text"], USER);
    assert_eq!(tool_json(results, "read_assistant")["text"], ANSWER);
    let tool = tool_json(results, "read_tool");
    assert_eq!(tool["text"], MIDDLE);
    let offset = original.split_once(QUERY).unwrap().0.chars().count();
    assert_eq!(tool["offset"], offset);
    assert_eq!(tool["nextOffset"], offset + MIDDLE.chars().count());
    session_shapes::check(home.path());
}

#[tokio::test]
async fn revoked_tool_access_invalidates_search_hits_and_plugin_execution_cannot_read_history() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (url, gateway) = start_gateway().await;
    let (app, engine) = boot(home.path(), workspace.path(), &url).await;
    let file = workspace.path().join("ledger.txt");
    std::fs::write(&file, MIDDLE).unwrap();
    let search = json!({"query":QUERY,"role":"tool"}).to_string();
    gateway.then(Scripted::Sse(tool_calls(&[
        ("original", "read", &json!({"file_path":file}).to_string()),
        (
            "load",
            "tool_search",
            r#"{"query":"select:history_search,history_read"}"#,
        ),
    ])));
    gateway.then(Scripted::Sse(tool_calls(&[(
        "match",
        "history_search",
        &search,
    )])));
    gateway.then(Scripted::Sse(text_reply("Located.", "stop")));
    say(&engine, SESSION, MODEL, USER).await;
    let found = tool_json(gateway.requests.lock().unwrap().last().unwrap(), "match");
    let reference = found["results"][0]["ref"].as_str().unwrap();
    let read = json!({"ref":reference}).to_string();
    let (_, plugin) = turn::execute_tool(
        &engine,
        ftai_ext::ToolExecuteInput {
            agent: SESSION.into(),
            name: "history_read".into(),
            call_id: "external".into(),
            root_call_id: None,
            arguments: read.clone(),
        },
    )
    .await
    .unwrap();
    assert_eq!(plugin.error.unwrap().code, "HISTORY_UNAVAILABLE");

    // 隐藏来源后既不能用旧引用回读，也不能借上次的搜索结果再次命中。
    let scope = app.context().child("hide-source");
    engine
        .registry()
        .restrict(
            &scope,
            SESSION,
            ftai_ext::ToolFilter {
                allow: None,
                deny: Some(vec!["read".into()]),
            },
        )
        .unwrap();
    gateway.then(Scripted::Sse(tool_calls(&[
        ("again", "history_search", &search),
        ("old", "history_read", &read),
        (
            "path",
            "history_read",
            r#"{"ref":"fake","session_id":"outside"}"#,
        ),
    ])));
    gateway.then(Scripted::Sse(text_reply("Done.", "stop")));
    say(&engine, SESSION, MODEL, "Verify access.").await;
    let requests = gateway.requests.lock().unwrap();
    let request = requests.last().unwrap();
    assert_eq!(tool_json(request, "again")["results"], json!([]));
    let events = engine.session(SESSION).unwrap().unwrap().events_json();
    for (id, code) in [("old", "HISTORY_UNAVAILABLE"), ("path", "INVALID_ARGS")] {
        let event = events
            .iter()
            .find(|e| e["type"] == "tool/result" && e["data"]["message"]["toolCallId"] == id)
            .unwrap();
        assert_eq!(event["data"]["error"]["code"], code);
        assert!(!tool_text(request, id).contains(QUERY));
    }
    session_shapes::check(home.path());
}
