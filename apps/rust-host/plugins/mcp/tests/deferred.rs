//! 按服务器延迟加载 MCP 工具的整条路径（docs/rust-host/tool-loading.md），经真的轮次（本机的模型桩）核对交给模型的请求：
//! - 小服务器、总量不超过门槛、每个服务器都在额度内时什么都不延迟，请求同没有这套机制时；
//! - 大服务器被延迟：只有索引，`tool_search` 检索加载后能调用，没加载就直接调用按 `TOOL_NOT_LOADED` 失败，同时的小服务器
//!   从第一轮起直接可用；
//! - 服务器连上、断开使判定变化时，已加载的工具与续聊照常；分叉、子 agent 与旧会话（历史里直接调用过 MCP 工具）照常。
//! 会话写法在 0.12 核对过的范围里。

#[path = "../../../crates/agent/tests/support/session_shapes.rs"]
mod session_shapes;
mod support;

use ftai_agent::deferred::{GROUP_QUOTA, TOTAL_THRESHOLD, definition_chars};
use ftai_framework::PluginStatus;
use ftai_session::{Event, Header, SessionStore, now_millis};
use serde_json::{Value, json};
use support::gateway::{Gateway, MODEL, PROVIDER, gateway, run_turn, text_reply, tool_call};
use support::{Harness, Options, harness, stdio, wait_until};

/// 大服务器的工具数，与 FtShare 的量级相当。
const BIG_TOOLS: usize = 300;
const TARGET: &str = "mcp__bigdata__ft_v1_fund_nav_history";
const BIG_INSTRUCTIONS: &str = "BigData 是只读的金融数据服务。调用前先用 ft_v1_symbol_resolve 解析证券代码；日期一律 YYYYMMDD。";
const SMALL_INSTRUCTIONS: &str = "Small 是自选股服务。改自选前先读一遍。";

fn schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "symbol": { "type": "string", "description": "证券代码，如 000001.SZ" },
            "start_date": { "type": "string", "description": "开始日期，YYYYMMDD" },
            "end_date": { "type": "string", "description": "结束日期，YYYYMMDD" },
            "page": { "type": "integer", "description": "页码，从 1 开始" },
            "page_size": { "type": "integer", "description": "每页条数，默认 100，最大 500" }
        },
        "required": ["symbol"]
    })
}

/// `count` 个工具，主题与描述各不相同，每个带几个参数（定义约 490 字符，与 FtShare 的相近）。
fn tools(prefix: &str, count: usize) -> Vec<Value> {
    let topics = [
        ("stock_quote", "查询股票的最新行情"),
        ("index_daily", "查询指数的日线行情"),
        ("bond_yield", "查询债券的到期收益率"),
        ("company_profile", "查询上市公司的基本资料"),
        ("block_trade", "查询大宗交易明细"),
        ("margin_balance", "查询融资融券余额"),
    ];
    (0..count)
        .map(|index| {
            let (topic, description) = topics[index % topics.len()];
            json!({
                "name": format!("{prefix}_{topic}_{index:03}"),
                "description": format!("{description}（第 {index} 号接口）。按证券代码与日期区间分页返回，提示：日期格式 YYYYMMDD，跨度不超过一年。"),
                "inputSchema": schema()
            })
        })
        .collect()
}

fn big_spec() -> Value {
    let mut tools = tools("ft_v1", BIG_TOOLS - 2);
    tools.push(json!({
        "name": "ft_v1_fund_nav_history",
        "description": "查询公募基金的历史净值、累计净值与日收益率，按交易日返回。",
        "inputSchema": schema()
    }));
    tools.push(json!({
        "name": "ft_v1_symbol_resolve",
        "description": "把名称或代码解析成唯一的证券代码。",
        "inputSchema": schema()
    }));
    json!({ "tools": tools, "instructions": BIG_INSTRUCTIONS })
}

/// 三个工具的小服务器。
fn small_spec() -> Value {
    let tools = ["watchlist_read", "watchlist_add", "watchlist_remove"].map(
        |name| json!({ "name": name, "description": "读写自选股。", "inputSchema": schema() }),
    );
    json!({ "tools": tools, "instructions": SMALL_INSTRUCTIONS })
}

async fn harness_with(servers: Value, ready: &[&str]) -> Harness {
    let mut h = harness(Options {
        file: Some(json!({ "mcpServers": servers })),
        ..Options::default()
    })
    .await;
    for server in ready {
        h.ready(server).await;
    }
    h
}

async fn big_harness() -> Harness {
    harness_with(json!({ "bigdata": stdio(big_spec()) }), &["bigdata"]).await
}

/// 每个服务器的工具定义体积（判定用的量）。
fn sizes(h: &Harness) -> Vec<(String, usize)> {
    let mut sizes: Vec<(String, usize)> = Vec::new();
    for tool in h.registry.view("s1") {
        let Some(server) = tool.schema.name.strip_prefix("mcp__") else {
            continue;
        };
        let server = server.split("__").next().unwrap().to_owned();
        let size = definition_chars(&tool.schema);
        match sizes.iter_mut().find(|(name, _)| *name == server) {
            Some((_, total)) => *total += size,
            None => sizes.push((server, size)),
        }
    }
    sizes
}

fn tool_names(request: &Value) -> Vec<String> {
    request["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|tool| tool["function"]["name"].as_str().unwrap().to_owned())
        .collect()
}

fn system_text(request: &Value) -> String {
    request["messages"][0]["content"]
        .as_str()
        .map(str::to_owned)
        .unwrap_or_else(|| request["messages"][0]["content"].to_string())
}

/// 工具消息里这次调用的结果文本。
fn tool_message(request: &Value, call_id: &str) -> String {
    request["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|message| message["role"] == "tool" && message["tool_call_id"] == call_id)
        .map(|message| message["content"].to_string())
        .unwrap_or_else(|| panic!("no tool message for {call_id}"))
}

fn logged(h: &Harness, session_id: &str) -> Vec<Event> {
    SessionStore::new(h.dir.path())
        .read(session_id)
        .unwrap()
        .unwrap()
        .events
}

fn result_of<'a>(events: &'a [Event], call_id: &str) -> &'a Value {
    &events
        .iter()
        .find(|event| event.kind == "tool/result" && event.data["message"]["toolCallId"] == call_id)
        .unwrap_or_else(|| panic!("no tool/result for {call_id}"))
        .data
}

fn ok_text(events: &[Event], call_id: &str) -> Value {
    result_of(events, call_id)["message"]["content"][0]["text"].clone()
}

/// 什么都不延迟时的请求：工具全部按名字排（同改动前），没有 tool_search，系统提示词里没有延迟加载的说明。
fn assert_sent_as_before(request: &Value, mcp_tools: usize) {
    let names = tool_names(request);
    let mut sorted = names.clone();
    sorted.sort();
    assert_eq!(names, sorted);
    assert!(!names.contains(&"tool_search".to_owned()));
    assert_eq!(
        names
            .iter()
            .filter(|name| name.starts_with("mcp__"))
            .count(),
        mcp_tools
    );
    let system = system_text(request);
    assert!(!system.contains("Deferred"), "{system}");
    assert!(system.contains("## MCP resource servers\n\nUse list_mcp_resources"));
}

#[tokio::test]
async fn small_servers_are_sent_as_before() {
    let mut extra = small_spec();
    extra["instructions"] = "Extra 是行情服务。".into();
    let h = harness_with(
        json!({ "small": stdio(small_spec()), "extra": stdio(extra) }),
        &["small", "extra"],
    )
    .await;
    assert!(h.registry.toolset("s1").deferred.is_empty());
    let gateway = gateway(&h).await;
    run_turn(
        &h,
        &gateway,
        "small",
        "req-1",
        "看看自选",
        [
            tool_call(
                "c1",
                "mcp__small__watchlist_read",
                json!({ "symbol": "all" }),
            ),
            text_reply("done"),
        ],
    )
    .await;
    let requests = gateway.requests.lock().unwrap().clone();
    assert_sent_as_before(&requests[0], 6);
    assert!(
        system_text(&requests[0])
            .contains(&format!("### MCP server: small\n\n{SMALL_INSTRUCTIONS}"))
    );
    assert_eq!(ok_text(&logged(&h, "small"), "c1"), "watchlist_read ok");
    session_shapes::check(h.dir.path());
}

#[tokio::test]
async fn servers_within_their_quota_are_not_deferred_even_past_the_total() {
    let spec = |prefix: &str| json!({ "tools": tools(prefix, 30) });
    let h = harness_with(
        json!({ "m1": stdio(spec("a")), "m2": stdio(spec("b")), "m3": stdio(spec("c")) }),
        &["m1", "m2", "m3"],
    )
    .await;
    let sizes = sizes(&h);
    assert!(
        sizes.iter().all(|(_, size)| *size <= GROUP_QUOTA),
        "{sizes:?}"
    );
    assert!(
        sizes.iter().map(|(_, size)| size).sum::<usize>() > TOTAL_THRESHOLD,
        "{sizes:?}"
    );
    assert!(h.registry.toolset("s1").deferred.is_empty());
    let gateway = gateway(&h).await;
    run_turn(&h, &gateway, "medium", "req-1", "你好", [text_reply("hi")]).await;
    assert_sent_as_before(&gateway.requests.lock().unwrap()[0], 90);
}

#[tokio::test]
async fn a_big_server_is_deferred_and_a_small_one_is_callable_at_once() {
    let h = harness_with(
        json!({ "bigdata": stdio(big_spec()), "small": stdio(small_spec()) }),
        &["bigdata", "small"],
    )
    .await;
    let gateway = gateway(&h).await;
    let session = "big";
    run_turn(
        &h,
        &gateway,
        session,
        "req-1",
        "看看自选，再查一下 000001 这只基金最近一个月的收益率",
        [
            tool_call(
                "c0",
                "mcp__small__watchlist_read",
                json!({ "symbol": "all" }),
            ),
            tool_call("c1", "tool_search", json!({ "query": "基金 收益率" })),
            tool_call(
                "c2",
                TARGET,
                json!({ "symbol": "000001", "start_date": "20261001", "end_date": "20261031" }),
            ),
            text_reply("done"),
        ],
    )
    .await;
    let requests = gateway.requests.lock().unwrap().clone();
    let bodies = gateway.bodies.lock().unwrap().clone();
    assert_eq!(requests.len(), 4);
    let events = logged(&h, session);

    // 第一次请求：小服务器的工具直接在，大服务器的一个都没有，多了 tool_search
    let first = tool_names(&requests[0]);
    assert!(first.contains(&"tool_search".to_owned()));
    assert!(first.contains(&"mcp__small__watchlist_add".to_owned()));
    assert!(
        first.iter().all(|name| !name.starts_with("mcp__bigdata__")),
        "{first:?}"
    );
    assert_eq!(ok_text(&events, "c0"), "watchlist_read ok");
    // 系统提示词：延迟加载的说明、大服务器的一句话介绍与全部工具名；小服务器照旧是完整说明
    let system = system_text(&requests[0]);
    assert!(
        system.contains(
            "## Deferred MCP tools\n\nSome MCP servers below list their tools by name only"
        )
    );
    assert!(
        system.contains("### MCP server: bigdata\n\nBigData 是只读的金融数据服务。\n\nDeferred tools: mcp__bigdata__ft_v1_block_trade_004, "),
        "{system}"
    );
    assert!(system.contains(TARGET));
    assert!(!system.contains("日期一律 YYYYMMDD"));
    assert!(system.contains(&format!("### MCP server: small\n\n{SMALL_INSTRUCTIONS}")));
    assert!(!system.contains("mcp__small__"));
    // 体积：大服务器的定义约 15 万字符，这次请求整个只有它的一小部分
    let big: usize = sizes(&h)
        .into_iter()
        .find(|(server, _)| server == "bigdata")
        .unwrap()
        .1;
    println!(
        "{BIG_TOOLS} deferred tools: definitions {big} chars; first request {} bytes, after loading {} bytes",
        bodies[0].len(),
        bodies[2].len()
    );
    assert!(big > 100_000, "{big}");
    assert!(bodies[0].len() * 3 < big, "{}", bodies[0].len());

    // 检索命中目标，结果记下加载了哪些
    let loaded = result_of(&events, "c1")["meta"]["loadedTools"]
        .as_array()
        .unwrap()
        .clone();
    assert_eq!(loaded[0], TARGET, "{loaded:?}");
    assert!(loaded.len() <= 5);
    assert!(tool_message(&requests[2], "c1").contains(&format!("Loaded: {TARGET}")));

    // 加载之后：定义追加在最后，服务器的完整说明出现；之后工具不再变
    let after = tool_names(&requests[2]);
    assert_eq!(&after[..first.len()], &first[..]);
    let appended: Vec<String> = loaded
        .iter()
        .map(|name| name.as_str().unwrap().to_owned())
        .collect();
    assert_eq!(after[first.len()..], appended[..]);
    let target = requests[2]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .find(|tool| tool["function"]["name"] == TARGET)
        .unwrap();
    assert_eq!(target["function"]["parameters"], schema());
    assert!(system_text(&requests[2]).contains(BIG_INSTRUCTIONS));
    assert_eq!(ok_text(&events, "c2"), "ft_v1_fund_nav_history ok");
    assert_eq!(tool_names(&requests[3]), after);
    let headers: Vec<&str> = events
        .iter()
        .filter(|event| event.kind == "request/header")
        .map(|event| event.data["reason"].as_str().unwrap())
        .collect();
    assert_eq!(headers, ["initial", "change"]);

    // 下一轮：已加载的还在；没加载就直接调用另一个工具时不执行、记作已加载，再调用就成
    let other = "mcp__bigdata__ft_v1_symbol_resolve";
    run_turn(
        &h,
        &gateway,
        session,
        "req-2",
        "再解析一下平安银行",
        [
            tool_call("c3", other, json!({ "symbol": "平安银行" })),
            tool_call("c4", other, json!({ "symbol": "平安银行" })),
            text_reply("done"),
        ],
    )
    .await;
    let requests = gateway.requests.lock().unwrap().clone();
    assert!(tool_names(&requests[4]).contains(&TARGET.to_owned()));
    assert!(!tool_names(&requests[4]).contains(&other.to_owned()));
    let events = logged(&h, session);
    let refused = result_of(&events, "c3");
    assert_eq!(refused["message"]["isError"], true);
    assert_eq!(refused["error"]["code"], "TOOL_NOT_LOADED");
    assert_eq!(
        refused["message"]["content"][0]["text"],
        format!(
            "Error: `{other}` was not loaded, so the call did not run. It is loaded now and its definition is in your tool list: call it again with arguments that follow that definition."
        )
    );
    assert_eq!(tool_names(&requests[5]).last().unwrap(), other);
    assert_eq!(ok_text(&events, "c4"), "ft_v1_symbol_resolve ok");
    session_shapes::check(h.dir.path());
}

#[tokio::test]
async fn servers_coming_and_going_change_the_decision_but_not_the_session() {
    // alpha 单独时不超过门槛，直接交给模型；beta 连上后总量超过门槛，超过额度的 alpha 也被延迟
    let mut beta = stdio(big_spec());
    beta["enabled"] = false.into();
    let mut h = harness_with(
        json!({ "alpha": stdio(json!({ "tools": tools("alpha", 45) })), "beta": beta }),
        &["alpha"],
    )
    .await;
    let alpha = sizes(&h)[0].1;
    assert!(alpha > GROUP_QUOTA && alpha <= TOTAL_THRESHOLD, "{alpha}");
    let gateway = gateway(&h).await;
    let session = "flip";
    let first_tool = "mcp__alpha__alpha_stock_quote_000";
    let second_tool = "mcp__alpha__alpha_index_daily_001";
    run_turn(
        &h,
        &gateway,
        session,
        "req-1",
        "查行情",
        [
            tool_call("c1", first_tool, json!({ "symbol": "000001" })),
            text_reply("done"),
        ],
    )
    .await;
    assert_sent_as_before(&gateway.requests.lock().unwrap()[0], 45);

    h.call("setEnabled", json!({ "name": "beta", "enabled": true }))
        .await
        .unwrap();
    h.ready("beta").await;
    let toolset = h.registry.toolset("s1");
    assert!(
        toolset
            .deferred
            .iter()
            .any(|tool| tool.schema.name == first_tool)
    );
    run_turn(
        &h,
        &gateway,
        session,
        "req-2",
        "再查一次",
        [
            tool_call("c2", first_tool, json!({ "symbol": "000001" })),
            tool_call("c3", second_tool, json!({ "symbol": "000001" })),
            text_reply("done"),
        ],
    )
    .await;
    let requests = gateway.requests.lock().unwrap().clone();
    // 之前直接调用过的那个算已加载，照常可用；alpha 的其他工具与 beta 的都要先加载
    let names = tool_names(&requests[2]);
    assert!(names.contains(&"tool_search".to_owned()));
    assert_eq!(names.last().unwrap(), first_tool);
    assert!(!names.contains(&second_tool.to_owned()));
    assert!(names.iter().all(|name| !name.starts_with("mcp__beta__")));
    let events = logged(&h, session);
    assert_eq!(ok_text(&events, "c2"), "alpha_stock_quote_000 ok");
    assert_eq!(result_of(&events, "c3")["error"]["code"], "TOOL_NOT_LOADED");

    // beta 断开：alpha 回到直接交给模型，请求同改动前
    h.call("setEnabled", json!({ "name": "beta", "enabled": false }))
        .await
        .unwrap();
    wait_until("beta tools gone", || {
        !h.has_tool("mcp__beta__ft_v1_symbol_resolve")
    })
    .await;
    run_turn(&h, &gateway, session, "req-3", "好", [text_reply("ok")]).await;
    let requests = gateway.requests.lock().unwrap().clone();
    assert_sent_as_before(requests.last().unwrap(), 45);
    session_shapes::check(h.dir.path());
}

#[tokio::test]
async fn a_fork_keeps_the_loaded_tools() {
    let h = big_harness().await;
    let gateway = gateway(&h).await;
    run_turn(
        &h,
        &gateway,
        "parent",
        "req-1",
        "加载基金净值的工具",
        [
            tool_call(
                "c1",
                "tool_search",
                json!({ "query": format!("select:{TARGET}") }),
            ),
            text_reply("loaded"),
        ],
    )
    .await;
    let fork = ftai_agent::fork::fork(&h.engine, "parent", None)
        .await
        .unwrap();
    run_turn(
        &h,
        &gateway,
        &fork.id,
        "req-2",
        "接着查",
        [text_reply("ok")],
    )
    .await;
    let requests = gateway.requests.lock().unwrap().clone();
    assert_eq!(tool_names(requests.last().unwrap()).last().unwrap(), TARGET);
    session_shapes::check(h.dir.path());
}

/// 子 agent 的请求：历史里有交给它的任务。
fn child_request(gateway: &Gateway, task: &str) -> Option<Value> {
    gateway
        .requests
        .lock()
        .unwrap()
        .iter()
        .find(|request| {
            request["messages"]
                .as_array()
                .unwrap()
                .iter()
                .any(|message| {
                    message["role"] == "user" && message["content"].to_string().contains(task)
                })
        })
        .cloned()
}

#[tokio::test]
async fn subagent_forks_inherit_the_loaded_tools_and_fresh_subagents_load_their_own() {
    let h = big_harness().await;
    h.app.register(ftai_agent::subagent::plugin()).unwrap();
    h.app.enable("subagent", Value::Null).unwrap();
    assert_eq!(
        h.app.settled("subagent").await.unwrap(),
        PluginStatus::Active
    );
    let gateway = gateway(&h).await;
    let (fork_task, spawn_task) = ("FORK-TASK 查净值", "SPAWN-TASK 查净值");
    run_turn(
        &h,
        &gateway,
        "parent",
        "req-1",
        "加载基金净值的工具，再交给子 agent",
        [
            tool_call(
                "c1",
                "tool_search",
                json!({ "query": format!("select:{TARGET}") }),
            ),
            text_reply("loaded"),
        ],
    )
    .await;
    run_turn(
        &h,
        &gateway,
        "parent",
        "req-2",
        "分叉一个子 agent",
        [tool_call(
            "c2",
            "subagent_fork",
            json!({ "description": "Fork", "prompt": fork_task }),
        )],
    )
    .await;
    wait_until("forked child asked the model", || {
        child_request(&gateway, fork_task).is_some()
    })
    .await;
    let forked = tool_names(&child_request(&gateway, fork_task).unwrap());
    assert!(forked.contains(&"tool_search".to_owned()));
    assert_eq!(forked.last().unwrap(), TARGET);

    run_turn(
        &h,
        &gateway,
        "parent",
        "req-3",
        "再起一个全新的子 agent",
        [tool_call(
            "c3",
            "subagent",
            json!({ "description": "Spawn", "prompt": spawn_task }),
        )],
    )
    .await;
    wait_until("spawned child asked the model", || {
        child_request(&gateway, spawn_task).is_some()
    })
    .await;
    let spawned = child_request(&gateway, spawn_task).unwrap();
    let names = tool_names(&spawned);
    assert!(names.contains(&"tool_search".to_owned()));
    assert!(!names.contains(&TARGET.to_owned()));
    assert!(system_text(&spawned).contains("Deferred tools: mcp__bigdata__"));
}

/// 改动之前写下的会话：上一轮里模型直接调用了 MCP 工具（那时所有 MCP 工具的定义都在请求里）。
fn old_session(h: &Harness, id: &str, tool: &str) {
    let cwd = h.dir.path().to_string_lossy().into_owned();
    let source = json!({ "kind": "model", "provider": PROVIDER, "model": MODEL });
    let user = json!({ "content": [{ "type": "text", "text": "查一下基金净值" }], "source": { "kind": "user", "rpcId": "req-0" }, "role": "user", "id": "u-1" });
    let mut events = support::permission_events("danger-full-access");
    events.extend([
        Event::new(
            "model/selection",
            json!({ "provider": PROVIDER, "model": MODEL }),
        ),
        Event::new(
            "agent/inbox/spliced",
            json!({ "target": "next-turn", "start": 0, "inserted": [user] }),
        ),
        Event::new("turn/start", json!({ "turn": 1 })),
        Event::new(
            "agent/inbox/spliced",
            json!({ "target": "next-turn", "start": 0, "removedCount": 1, "inserted": [] }),
        ),
        Event::new("step/start", json!({ "turn": 1, "step": 1 })),
        Event::surface(
            "system/message",
            json!({ "turn": 1, "step": 1, "message": { "role": "system", "content": [{ "type": "text", "text": "You are FtAi Desktop." }], "source": { "kind": "system-prompt" }, "id": "s-1" } }),
        ),
        Event::surface("user/message", user.clone()),
        Event::new(
            "request/header",
            json!({ "header": { "config": { "provider": PROVIDER, "model": MODEL }, "tools": [{ "name": tool, "description": "旧版里直接交给模型的定义", "parameters": schema() }] }, "reason": "initial" }),
        ),
        Event::surface(
            "assistant/message",
            json!({ "turn": 1, "step": 1, "message": { "role": "assistant", "content": [{ "type": "tool-call", "id": "old-call", "name": tool, "arguments": "{\"symbol\":\"000001\"}" }], "source": source, "id": "a-1" }, "stream": [] }),
        ),
    ]);
    let call = events.len() as u64;
    events.extend([
        Event::new(
            "tool/call",
            json!({ "turn": 1, "step": 1, "callId": "old-call", "name": tool, "arguments": "{\"symbol\":\"000001\"}" }),
        ),
        Event::surface(
            "tool/result",
            json!({ "turn": 1, "step": 1, "message": { "role": "tool", "source": { "kind": "tool", "callId": "old-call" }, "toolCallId": "old-call", "content": [{ "type": "text", "text": "净值 1.23" }], "isError": false, "id": "r-1" } }),
        )
        .citing(vec![call]),
        Event::new("step/end", json!({ "turn": 1, "step": 1 })),
        Event::new("step/start", json!({ "turn": 1, "step": 2 })),
        Event::surface(
            "assistant/message",
            json!({ "turn": 1, "step": 2, "message": { "role": "assistant", "content": [{ "type": "text", "text": "净值是 1.23。" }], "source": source, "id": "a-2" }, "stream": [] }),
        ),
        Event::new("step/end", json!({ "turn": 1, "step": 2 })),
        Event::new(
            "turn/end",
            json!({ "turn": 1, "reason": { "kind": "completed" } }),
        ),
    ]);
    let mut writer = SessionStore::new(h.dir.path())
        .create_writer(Header::new(id, now_millis(), Some(&cwd)))
        .unwrap();
    writer.append(events).unwrap();
}

#[tokio::test]
async fn old_sessions_that_called_mcp_tools_directly_replay_and_keep_them() {
    let h = big_harness().await;
    let gateway = gateway(&h).await;
    old_session(&h, "old", TARGET);
    session_shapes::check(h.dir.path());
    run_turn(
        &h,
        &gateway,
        "old",
        "req-1",
        "再查一次",
        [
            tool_call("c1", TARGET, json!({ "symbol": "000001" })),
            text_reply("done"),
        ],
    )
    .await;
    let requests = gateway.requests.lock().unwrap().clone();
    // 回放的历史原样：之前的调用与结果都在；那个工具算已加载，定义在请求里，再调用直接执行
    let first = &requests[0];
    let messages = first["messages"].as_array().unwrap();
    assert!(messages.iter().any(|message| {
        message["role"] == "assistant" && message["tool_calls"][0]["function"]["name"] == TARGET
    }));
    assert!(tool_message(first, "old-call").contains("净值 1.23"));
    assert_eq!(tool_names(first).last().unwrap(), TARGET);
    assert_eq!(
        ok_text(&logged(&h, "old"), "c1"),
        "ft_v1_fund_nav_history ok"
    );
    session_shapes::check(h.dir.path());
}

#[tokio::test]
async fn long_server_instructions_stay_bounded_even_after_loading_a_deferred_tool() {
    let long_instructions = format!(
        "BigData 金融服务说明。{}",
        "这是一段用来验证系统提示词长度上限的详细接口说明。".repeat(80)
    );
    let total_chars = long_instructions.chars().count();
    assert!(total_chars > 1_000);
    let mut big = big_spec();
    big["instructions"] = long_instructions.clone().into();
    let mut small = small_spec();
    small["instructions"] = long_instructions.into();

    let h = harness_with(
        json!({ "bigdata": stdio(big), "small": stdio(small) }),
        &["bigdata", "small"],
    )
    .await;
    let gateway = gateway(&h).await;
    run_turn(
        &h,
        &gateway,
        "bounded",
        "req-1",
        "查一下净值",
        [
            tool_call("c1", "tool_search", json!({ "query": "基金 收益率" })),
            tool_call("c2", TARGET, json!({ "symbol": "000001" })),
            text_reply("done"),
        ],
    )
    .await;
    let requests = gateway.requests.lock().unwrap().clone();
    // 加载之后那一步的系统提示词里，bigdata 与 small 两台服务器的说明都必须控制在 1000 字符以内
    let system = system_text(&requests[2]);
    assert!(
        system.contains(&format!("[truncated, {total_chars} chars total]")),
        "{system}"
    );
    for heading in ["### MCP server: bigdata\n\n", "### MCP server: small\n\n"] {
        let section = system.split(heading).nth(1).unwrap();
        let body = section
            .split("\n\nDeferred tools:")
            .next()
            .unwrap()
            .split("\n\n### ")
            .next()
            .unwrap();
        assert!(
            body.chars().count() <= 1_000,
            "{heading}: {}",
            body.chars().count()
        );
    }
}
