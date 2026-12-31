//! 模型可见文本的守卫（AGENTS.md「模型可见文本」）：用宿主真实的组合（不带插件进程与导入器，临时数据目录、未登录），
//! 模型路由换成本机网关，分别在强制关与强制开 Chrome 扩展（安装说明 `browserExtension: false / true`，能力键
//! `@ftai/browser-extension` 的强制开关）两种变体下跑完四个权限预设，
//! 并通过 `tool_search` 唤醒延迟工具采集第二步请求与标题生成请求。对采集到的全部请求与补充可见文案检查以下结构化不变量：
//!
//! - 不出现旧名、第三方产品名与内部术语（[`FORBIDDEN`]，请求与补充文本里的全部字段名与字符串都查）；
//! - 全局与按预设隔离检查：文中提到的 snake_case 名字都是看得到的工具、参数或枚举值，不跨预设/条件泄漏隐藏工具
//!   （[`NON_TOOL_NAMES`] 是少数文档化例外）；
//! - [`NON_TOOL_NAMES`] 新鲜度门禁：每项例外都必须在本次采集文本里真实出现，且不得与已注册工具/参数重复；
//! - 每个工具的定义（名字、描述与参数 schema）不超过 [`TOOL_BUDGET`] 个字符；
//! - 内置与条件工具注册的参数 schema 已经是发给模型的样子：经 `ToolSpec` 规整前后相同，注册的就是模型看到的；
//! - 各预设第一步发出的工具都在常驻清单 [`RESIDENT`] 里；
//! - 第一步未登录 `read-only` 常驻工具 JSON 总量与系统提示词总长度不超过预算上限（[`STEP_ONE_TOOLS_BUDGET`]、
//!   [`STEP_ONE_SYSTEM_BUDGET`]），防止延迟加载工具意外回退为常驻。
//!
//! 看不到的部分（TS 插件、MCP 服务器、用户的 Skill 与工具执行结果）分别由 TS 侧守卫（如 `packages/plugins/documents/tests/model-visible.test.ts`）
//! 与走查核对。
//!
//! 暂停中：这里的用例要在临时目录里读写文件、起整套宿主组合并经本机网关跑完整轮次，属于集成测试，全部标了 `#[ignore]`，
//! CI 的 `cargo test` 不跑；手动跑加 `-- --include-ignored`。集成测试整理好之后去掉 `#[ignore]` 恢复。

#[path = "support/composed.rs"]
mod composed;

use std::collections::BTreeSet;
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::Router;
use axum::extract::State;
use axum::routing::post;
use composed::compose;
use ftai_agent::engine::FollowItem;
use ftai_agent::registry::TOOLS;
use ftai_agent::remote::ENGINE;
use ftai_agent::turn::{self, Mode, Prompt, Setup};
use ftai_ext::{
    CompletionsCompat, MaxTokensField, ModelApi, ModelRoute, ModelSpec, RouteCredentials,
};
use ftai_framework::PluginStatus;
use ftai_llm::LlmError;
use ftai_llm::routes::{CredentialSource, LLM};
use futures::FutureExt;
use futures::future::BoxFuture;
use parking_lot::Mutex;
use serde_json::{Value, json};

/// 不得出现的词（不分大小写，出现在词首就算：`DSH_HOME`、`dsh-session` 都算，`handshake` 不算）：旧实现的名字、第三方
/// 产品名与模型照做不了的内部术语。
const FORBIDDEN: [&str; 5] = ["dsh", "harness", "rollout", "codex", "claude"];

/// 不是工具、参数或枚举值、但可以出现在说明里的 snake_case 名字：工具返回的错误码与网页内容的边界标签、Chrome 弹窗/截断
/// 状态码，审查者自己的输出字段与截断标记，以及 Skill 目录与 Skill 正文的包裹标签（`<available_skills>`、`<skill_content>`，
/// skills 插件注入的用户消息里用它们框住内容，说明里要指名）。守卫校验每项都必须在采集文本中真实出现，且不得与已知工具/参数名重复。
const NON_TOOL_NAMES: [&str; 13] = [
    "browser_no_history",
    "browser_tab_not_closable",
    "browser_tab_not_found",
    "external_browser",
    "not_closed",
    "browser_action_unsupported",
    "browser_dialog_pending",
    "browser__truncated",
    "risk_level",
    "user_authorization",
    "guardian_truncated",
    "available_skills",
    "skill_content",
];

/// 单个工具定义（名字、描述与参数 schema 的紧凑 JSON）的字符数上限。
const TOOL_BUDGET: usize = 4_000;

/// 允许常驻的工具（`.agents/guides/model-visible.md`「上下文装配」）：每个预设第一步发出的工具都要在这里。其余工具默认按需加载，
/// 加进来须有使用频率数据或走查中的实测失败，并经用户同意，变更写明理由。只对某个 agent 或会话注册的工具（如 Orchestrator
/// 的交接工具）不在默认会话里出现，不归这里管。
/// - `job_kill`：按需加载时实测 flash 级模型照后台命令的说明直接调它，9 次有 8 次第一次失败，失控的命令多跑 1～28 秒。
/// - `browser_navigate`、`browser_keep`：按需加载时实测 flash 级模型不先加载它们，改用 `browser_open` 或不标留下（见 browser 插件）。
const RESIDENT: [&str; 26] = [
    "ask_user_question",
    "bash",
    "browser_keep",
    "browser_navigate",
    "browser_open",
    "data_list",
    "data_query",
    "data_read",
    "data_search",
    "edit",
    "glob",
    "grep",
    "job_kill",
    "job_output",
    "memory_read",
    "memory_write",
    "present",
    "pwsh",
    "read",
    "send_message",
    "skill",
    "todo_write",
    "tool_search",
    "web_fetch",
    "web_search",
    "write",
];

/// 第一步未登录 `read-only`（非 Chrome）常驻工具定义 JSON 总字符数上限（工具默认按需加载后约 20.7k）。
const STEP_ONE_TOOLS_BUDGET: usize = 24_000;

/// 第一步系统提示词总字符数上限（工具默认按需加载后约 12.0k）。
const STEP_ONE_SYSTEM_BUDGET: usize = 13_000;

const PRESETS: [&str; 4] = [
    "read-only",
    "workspace-write",
    "guardian",
    "danger-full-access",
];

const PROVIDER: &str = "ftai";
const MODEL: &str = "deepseek-v4.1-flash";

/// 本机网关的路由：固定地址与令牌。
struct Gateway(String);

impl CredentialSource for Gateway {
    fn credentials(
        &self,
        _provider: &str,
        _api: ftai_ext::ModelApi,
    ) -> BoxFuture<'static, Result<RouteCredentials, LlmError>> {
        let credentials = RouteCredentials {
            base_url: self.0.clone(),
            api_key: Some("test-token".into()),
            headers: Default::default(),
        };
        async move { Ok(credentials) }.boxed()
    }
}

type Requests = Arc<Mutex<Vec<Value>>>;

/// 单个权限预设的采集结果：第一步实际发出的请求，以及该 agent 看到的全部工具（常驻 + 延迟清单）。
struct PresetRun {
    preset: &'static str,
    step_one_request: Value,
    agent_tools: Vec<Value>,
}

/// 一次宿主组合运行的完整采集结果。
struct Collected {
    presets: Vec<PresetRun>,
    /// 经 `tool_search` 加载延迟工具后的第二步请求（用于在 macOS 上捕获完整 `tool:computer-use` 等按需提示词段）。
    loaded_step_request: Value,
    /// `tool_search` 会话看到的全部工具（常驻 + 延迟清单）。
    loaded_agent_tools: Vec<Value>,
    /// 网关收到的全部请求（含四个预设、延迟加载两步与异步标题生成请求）。
    requests: Vec<Value>,
    /// 宿主注册的全部工具定义（`not-assembled` 视角 + 登录或配置后才有的条件工具）。
    registered: Vec<Value>,
}

fn content_has_text(content: &Value, expected: &str) -> bool {
    match content {
        Value::String(text) => text == expected,
        Value::Array(parts) => parts
            .iter()
            .any(|part| part["type"] == "text" && part["text"] == expected),
        _ => false,
    }
}

/// 记下请求；对显式触发延迟加载的会话首步返回 `tool_search` 工具调用，其余请求回一段只有正文的回复。
async fn completions(State(requests): State<Requests>, body: String) -> String {
    let parsed: Value = serde_json::from_str(&body).unwrap();
    let has_tools = parsed["tools"].is_array();
    let messages = parsed["messages"].as_array();
    let has_tool_result = messages
        .into_iter()
        .flatten()
        .any(|message| message["role"] == "tool");
    let wants_tool_search = messages.into_iter().flatten().any(|message| {
        message["role"] == "user" && content_has_text(&message["content"], "load deferred tools")
    });
    requests.lock().push(parsed);
    if has_tools && !has_tool_result && wants_tool_search {
        // 触发真实 tool_search 执行，确保第二步能采集并校验延迟加载后的完整提示词段（例如 tool:computer-use）
        let query = if ftai_plugin_computer_use::supported() {
            "select:computer_list_apps,browser_snapshot"
        } else {
            "select:browser_snapshot"
        };
        let arguments = json!({ "query": query }).to_string();
        return [
            json!({
                "choices": [{
                    "delta": {
                        "tool_calls": [{
                            "index": 0,
                            "id": "call_load_deferred",
                            "type": "function",
                            "function": {
                                "name": "tool_search",
                                "arguments": arguments,
                            }
                        }]
                    }
                }]
            }),
            json!({ "choices": [{ "delta": {}, "finish_reason": "tool_calls" }] }),
        ]
        .iter()
        .map(|chunk| format!("data: {chunk}\n\n"))
        .chain(["data: [DONE]\n\n".to_owned()])
        .collect();
    }
    [
        json!({ "choices": [{ "delta": { "content": "ok" } }] }),
        json!({ "choices": [{ "delta": {}, "finish_reason": "stop" }] }),
    ]
    .iter()
    .map(|chunk| format!("data: {chunk}\n\n"))
    .chain(["data: [DONE]\n\n".to_owned()])
    .collect()
}

async fn start_gateway() -> (String, Requests) {
    let requests = Requests::default();
    let app = Router::new()
        .route("/chat/completions", post(completions))
        .with_state(requests.clone());
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (url, requests)
}

fn route() -> ModelRoute {
    ModelRoute {
        provider: PROVIDER.into(),
        display_name: "FTAI".into(),
        models: vec![ModelSpec {
            id: MODEL.into(),
            name: "DeepSeek V4.1 Flash".into(),
            api: ModelApi::OpenaiCompletions,
            context_window: 200_000,
            max_output_tokens: 32_768,
            reasoning_efforts: Vec::new(),
            default_reasoning_effort: None,
            images: true,
            hidden: false,
            reserve_output: false,
            verbosity: None,
            compat: Some(ftai_ext::ModelCompat::Completions(CompletionsCompat {
                supports_developer_role: false,
                supports_store: false,
                max_tokens_field: MaxTokensField::MaxTokens,
                supports_reasoning_effort: false,
            })),
        }],
    }
}

/// 跑一轮指定会话，返回该轮中带 `tools` 数组发出的网关请求列表。
async fn run_turn(
    engine: &Arc<ftai_agent::engine::Engine>,
    requests: &Requests,
    session_id: &str,
    preset: &str,
    text: &str,
) -> Vec<Value> {
    let before = requests.lock().len();
    let session = engine.create(session_id, None).await.unwrap();
    let mut follow = session.follow(-1);
    turn::prompt(
        engine,
        Prompt {
            session_id: session_id.into(),
            request_id: "req-1".into(),
            texts: vec![text.into()],
            attachments: Vec::new(),
            setup: Some(Setup {
                cwd: None,
                permission_preset: preset.into(),
                provider: PROVIDER.into(),
                model: MODEL.into(),
                reasoning_effort: None,
            }),
            mode: Mode::Queue,
            client_time_zone: Some("Asia/Shanghai".into()),
        },
    )
    .await
    .unwrap();
    let mut started = false;
    loop {
        let item = tokio::time::timeout(Duration::from_secs(20), follow.recv())
            .await
            .expect("the turn did not finish")
            .unwrap();
        if matches!(item, FollowItem::Status { running: false }) && started {
            break;
        }
        started |= matches!(item, FollowItem::Status { running: true });
    }
    requests.lock()[before..]
        .iter()
        .filter(|request| request["tools"].is_array())
        .cloned()
        .collect()
}

/// 起一份宿主（按 `browser_extension` 切换内置浏览器 / Chrome 扩展变体），跑完四个权限预设并触发一次延迟工具加载，
/// 返回网关收到的全部请求、各预设可见工具与宿主注册的全部工具定义。
async fn collect_variant(browser_extension: bool) -> Collected {
    let root = tempfile::tempdir().unwrap();
    let workspace = root.path().join("workspace");
    std::fs::create_dir_all(&workspace).unwrap();
    let paths = ftai_host::Paths {
        data_home: root.path().join("host"),
        ftai_home: root.path().join("ftai"),
        agents_home: root.path().join("agents"),
        // 安装说明的强制开关（能力键 `@ftai/browser-extension`）：两种变体分别固定关 / 开，不登录也不看服务端
        install: ftai_host::install::Install {
            browser_extension: Some(browser_extension),
            ..Default::default()
        },
    };
    for home in [&paths.data_home, &paths.agents_home] {
        std::fs::create_dir_all(home).unwrap();
        std::fs::write(home.join("AGENTS.md"), "global rules\n").unwrap();
    }
    // 临时目录默认没有 Skill。提供一份最小样例，让真实插件生成目录和标签，守卫不依赖本机安装状态。
    let skill = paths.agents_home.join("skills/example");
    std::fs::create_dir_all(&skill).unwrap();
    std::fs::write(
        skill.join("SKILL.md"),
        "---\nname: example\ndescription: Format a sample table.\n---\nUse a header row.\n",
    )
    .unwrap();
    // 回复风格选了非默认值，系统提示词里才有这一段，守卫才看得到它（「更多」「更少」各占几项）
    std::fs::write(
        paths.data_home.join("personalization.json"),
        r#"{"baseStyle":"professional","warmth":"more","enthusiasm":"less","headersAndLists":"more","emoji":"less"}"#,
    )
    .unwrap();
    let (url, requests) = start_gateway().await;
    let (app, _remote, names) = compose(&paths, &workspace).await;
    // 等核心插件全部起来：有的插件要等别的插件提供服务，先停在 Waiting
    let deadline = Instant::now() + Duration::from_secs(20);
    while let Some(name) = names
        .iter()
        .find(|name| app.status(name).unwrap() != PluginStatus::Active)
    {
        assert!(Instant::now() < deadline, "{name} did not start");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    app.context()
        .get(LLM)
        .unwrap()
        .register(
            &app.context().child("test-route"),
            route(),
            Arc::new(Gateway(url)),
        )
        .unwrap();
    let engine = app.context().get(ENGINE).unwrap();
    let tool_registry = app.context().get(TOOLS).unwrap();

    let mut presets = Vec::with_capacity(PRESETS.len());
    for preset in PRESETS {
        let turn_requests = run_turn(&engine, &requests, preset, preset, "hello").await;
        assert_eq!(
            turn_requests.len(),
            1,
            "{preset}: expected 1 step-1 turn request"
        );
        let step_one_request = turn_requests.into_iter().next().unwrap();
        // 只有核心工具常驻，其余在索引表里按需加载：第一步的工具表里要有 read 与 tool_search
        let step_one_names: Vec<&str> = step_one_request["tools"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|tool| tool["name"].as_str().or(tool["function"]["name"].as_str()))
            .collect();
        assert!(
            step_one_names.contains(&"read") && step_one_names.contains(&"tool_search"),
            "{preset}: step-1 tools must include read and tool_search, got {step_one_names:?}"
        );
        let toolset = tool_registry.toolset(preset);
        let agent_tools = toolset
            .resident
            .iter()
            .chain(&toolset.deferred)
            .map(|tool| serde_json::to_value(&tool.schema).unwrap())
            .collect();
        presets.push(PresetRun {
            preset,
            step_one_request,
            agent_tools,
        });
    }

    // 额外跑一次带 tool_search 的两步会话，捕获加载延迟工具后的系统提示词（覆盖 computer-use 完整手册等）
    let loaded_turns = run_turn(
        &engine,
        &requests,
        "load-deferred",
        "read-only",
        "load deferred tools",
    )
    .await;
    assert_eq!(
        loaded_turns.len(),
        2,
        "load-deferred session should run 2 steps"
    );
    let loaded_step_request = loaded_turns.into_iter().nth(1).unwrap();
    let loaded_toolset = tool_registry.toolset("load-deferred");
    let loaded_agent_tools = loaded_toolset
        .resident
        .iter()
        .chain(&loaded_toolset.deferred)
        .map(|tool| serde_json::to_value(&tool.schema).unwrap())
        .collect();

    // 等待异步标题生成请求到达网关，避免因竞态漏检 session-title 系统提示词
    let expected_titles = PRESETS.len() + 1;
    let title_deadline = Instant::now() + Duration::from_secs(10);
    while requests
        .lock()
        .iter()
        .filter(|request| !request["tools"].is_array())
        .count()
        < expected_titles
    {
        assert!(
            Instant::now() < title_deadline,
            "title generation requests did not arrive in time"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }

    let requests = requests.lock().clone();
    assert!(
        Value::Array(requests.clone())
            .to_string()
            .contains("$FTAI_HOST_HOME/AGENTS.md")
    );
    // 按条件收起工具的插件（web_search、浏览器）在每一步组装之前按 agent 收起，没有组装过的 agent 看得到注册的全部工具；
    // `view` 含常驻的与被延迟的。
    let registered: Vec<Value> = tool_registry
        .view("not-assembled")
        .iter()
        .map(|tool| serde_json::to_value(&tool.schema).unwrap())
        .collect();

    // 确认 Chrome 扩展变体切换真实生效，且 macOS 上第二步确实加载出了 computer-use 完整手册
    let has_dialog = registered
        .iter()
        .any(|tool| tool["name"] == "browser_dialog");
    assert_eq!(
        has_dialog, browser_extension,
        "browser_dialog presence must match browser_extension={browser_extension}"
    );
    if ftai_plugin_computer_use::supported() {
        let loaded_system = loaded_step_request["messages"]
            .as_array()
            .unwrap()
            .iter()
            .find(|message| message["role"] == "system")
            .and_then(|message| message["content"].as_str())
            .unwrap_or_default();
        assert!(
            loaded_system.contains("bundle_id") && loaded_system.contains("read_image"),
            "tool_search step 2 should include loaded computer-use prompt section"
        );
    }

    Collected {
        presets,
        loaded_step_request,
        loaded_agent_tools,
        requests,
        registered,
    }
}

/// 采集强制关与强制开 Chrome 扩展两种变体的宿主运行结果。
async fn collect_all() -> [Collected; 2] {
    [collect_variant(false).await, collect_variant(true).await]
}

/// 工具定义（名字、描述与参数 schema），按名字去重：先取请求里发出的（`function` 一项），再补上注册了而没有发出的。
/// 同一工具在 Chrome 与非 Chrome 下可能版本不同（如 `browser_tabs`），两套采集结果分开调用本函数即可同时保留。
fn tools(requests: &[Value], registered: &[Value]) -> Vec<Value> {
    let mut seen = BTreeSet::new();
    requests
        .iter()
        .filter_map(|request| request["tools"].as_array())
        .flatten()
        .map(|tool| &tool["function"])
        .chain(registered)
        .filter(|tool| seen.insert(tool["name"].as_str().unwrap().to_owned()))
        .cloned()
        .collect()
}

/// 按名字去重合并两套采集里的工具定义，保留非 Chrome 与 Chrome 的全部变体（同名时非 Chrome/Chrome 描述分别进文本检查）。
fn all_tools_both_variants(variants: &[Collected; 2]) -> Vec<Value> {
    let mut out = Vec::new();
    for variant in variants {
        out.extend(tools(&variant.requests, &variant.registered));
    }
    out
}

/// 网关普通轮次里未出现、但随插件或动态模板进入模型上下文的补充文案，同时接受禁用词与命名校验。
fn extra_prompt_texts() -> Vec<(String, String)> {
    let mut out = vec![
        (
            "guardian reviewer system prompt (sandboxed)".into(),
            ftai_plugin_guardian::prompt::reviewer_system_prompt_for(true),
        ),
        (
            "guardian reviewer system prompt (unsandboxed)".into(),
            ftai_plugin_guardian::prompt::reviewer_system_prompt_for(false),
        ),
        (
            "ftai:memory consolidation prompt".into(),
            ftai_plugin_memory::consolidate::CONSOLIDATION_SYSTEM_PROMPT.to_owned(),
        ),
    ];
    for locale in ["zh-CN", "en-US"] {
        let request = ftai_plugin_schedule::suggestions::ScheduleSuggestRequest {
            provider: String::new(),
            model: String::new(),
            locale: locale.into(),
            chats: Vec::new(),
            memories: Vec::new(),
        };
        out.push((
            format!("schedule suggestions prompt ({locale})"),
            ftai_plugin_schedule::suggestions::prompt(&request, &[], &[]),
        ));
    }
    for (index, style) in response_styles().into_iter().enumerate() {
        out.push((format!("response style variant #{index}"), style));
    }
    let prompts = &ftai_plugin_browser::result::definitions().prompts;
    out.push((
        "browser prompt not_closed".into(),
        prompts.not_closed.clone(),
    ));
    out.push((
        "browser prompt stop_on_failure".into(),
        prompts.stop_on_failure.clone(),
    ));
    out.push((
        "browser prompt stop_on_failure_builtin".into(),
        prompts.stop_on_failure_builtin.clone(),
    ));
    out.push((
        "browser prompt review_denied_hint".into(),
        prompts.review_denied_hint.clone(),
    ));
    out.push((
        "browser prompt review_denied_without_reason".into(),
        prompts.review_denied_without_reason.clone(),
    ));
    out.push((
        "browser prompt review_failed".into(),
        prompts.review_failed.clone(),
    ));
    for (code, hint) in &prompts.error_hints {
        out.push((format!("browser error_hint {code}"), hint.clone()));
    }
    for (code, hint) in &prompts.chrome_error_hints {
        out.push((format!("browser chrome_error_hint {code}"), hint.clone()));
    }
    out
}

/// 从单次请求的 `messages` 与工具定义中提取全部模型可见字符串。
fn texts_of_request(request: &Value, prefix: &str) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for message in request["messages"].as_array().into_iter().flatten() {
        let mut strings = Vec::new();
        collect_strings(&message["content"], &mut strings);
        out.push((
            format!("{prefix} {} message", message["role"]),
            strings.join("\n"),
        ));
    }
    for tool in request["tools"].as_array().into_iter().flatten() {
        let function = &tool["function"];
        let mut strings = Vec::new();
        collect_strings(&function["description"], &mut strings);
        collect_strings(&function["parameters"], &mut strings);
        out.push((
            format!("{prefix} tool {}", function["name"]),
            strings.join("\n"),
        ));
    }
    out
}

/// 从某次采集结果与去重后的工具集中收集全部模型可见文本。
fn texts(variants: &[Collected; 2], all_tools: &[Value]) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for (variant_index, variant) in variants.iter().enumerate() {
        let label = if variant_index == 0 {
            "builtin"
        } else {
            "chrome"
        };
        for request in &variant.requests {
            for message in request["messages"].as_array().into_iter().flatten() {
                let mut strings = Vec::new();
                collect_strings(&message["content"], &mut strings);
                out.push((
                    format!("{label} {} message", message["role"]),
                    strings.join("\n"),
                ));
            }
        }
    }
    for tool in all_tools {
        let mut strings = Vec::new();
        collect_strings(&tool["description"], &mut strings);
        collect_strings(&tool["parameters"], &mut strings);
        out.push((format!("tool {}", tool["name"]), strings.join("\n")));
    }
    out.extend(extra_prompt_texts());
    out
}

/// 值里的全部字符串（schema 里就是说明、类型与枚举值）。
fn collect_strings(value: &Value, out: &mut Vec<String>) {
    match value {
        Value::Object(entries) => entries
            .values()
            .for_each(|value| collect_strings(value, out)),
        Value::Array(items) => items.iter().for_each(|item| collect_strings(item, out)),
        Value::String(text) => out.push(text.clone()),
        _ => {}
    }
}

/// 值里的全部字段名与字符串。
fn collect_keys_and_strings(value: &Value, out: &mut Vec<String>) {
    match value {
        Value::Object(entries) => {
            for (key, value) in entries {
                out.push(key.clone());
                collect_keys_and_strings(value, out);
            }
        }
        Value::Array(items) => items
            .iter()
            .for_each(|item| collect_keys_and_strings(item, out)),
        Value::String(text) => out.push(text.clone()),
        _ => {}
    }
}

/// schema 里参数的名字与枚举值。
fn collect_names(value: &Value, out: &mut BTreeSet<String>) {
    match value {
        Value::Object(entries) => {
            if let Some(Value::Object(properties)) = entries.get("properties") {
                out.extend(properties.keys().cloned());
            }
            if let Some(Value::Array(values)) = entries.get("enum") {
                out.extend(values.iter().filter_map(Value::as_str).map(str::to_owned));
            }
            entries.values().for_each(|value| collect_names(value, out));
        }
        Value::Array(items) => items.iter().for_each(|item| collect_names(item, out)),
        _ => {}
    }
}

/// 由一组工具定义抽出合法的 snake_case 名字集合（工具名、参数名与枚举值）。
fn schema_names_of<'a>(tools: impl IntoIterator<Item = &'a Value>) -> BTreeSet<String> {
    let mut names = BTreeSet::new();
    for tool in tools {
        names.insert(tool["name"].as_str().unwrap().to_owned());
        collect_names(&tool["parameters"], &mut names);
    }
    names
}

/// 回复风格段的每种写法：每种基础风格各一份，四项特征全「更多」与全「更少」各一份。请求里只有组合写的那一种。
fn response_styles() -> Vec<String> {
    use ftai_plugin_personalization::settings::{BaseStyle, Personalization, TraitLevel};
    use ftai_plugin_personalization::style::render;
    let traits = |level| Personalization {
        warmth: level,
        enthusiasm: level,
        headers_and_lists: level,
        emoji: level,
        ..Default::default()
    };
    [
        BaseStyle::Professional,
        BaseStyle::Friendly,
        BaseStyle::Candid,
        BaseStyle::Efficient,
    ]
    .into_iter()
    .map(|base_style| Personalization {
        base_style,
        ..Default::default()
    })
    .chain([traits(TraitLevel::More), traits(TraitLevel::Less)])
    .map(|settings| render(&settings))
    .collect()
}

/// 文字里禁用词出现在词首的地方（前面不是字母），带前后各 40 个字符。
fn forbidden_words(text: &str) -> Vec<String> {
    let lower = text.to_ascii_lowercase();
    FORBIDDEN
        .iter()
        .flat_map(|word| lower.match_indices(word))
        .filter(|(index, _)| {
            !lower[..*index]
                .chars()
                .next_back()
                .is_some_and(|c| c.is_ascii_alphabetic())
        })
        .map(|(index, word)| {
            let start = text.floor_char_boundary(index.saturating_sub(40));
            let end = text.ceil_char_boundary((index + word.len() + 40).min(text.len()));
            text[start..end].to_owned()
        })
        .collect()
}

/// 文中的 snake_case 名字（小写、至少一个下划线）。
fn snake_names(text: &str) -> impl Iterator<Item = &str> {
    text.split(|c: char| !(c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_'))
        .map(|name| name.trim_matches('_'))
        .filter(|name| name.contains('_') && name.starts_with(|c: char| c.is_ascii_lowercase()))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "集成测试（读写磁盘、起整套宿主组合），整理好之前不进 CI"]
async fn no_legacy_product_or_internal_names() {
    let variants = collect_all().await;
    let mut strings = Vec::new();
    for variant in &variants {
        variant
            .requests
            .iter()
            .chain(&variant.registered)
            .for_each(|value| collect_keys_and_strings(value, &mut strings));
    }
    // 组合里写了非默认的回复风格：请求的系统提示词里应当有这一段，否则说明这一段没被检查到
    assert!(
        strings
            .iter()
            .any(|text| text.contains("## Response style")),
        "the response style section was not sent"
    );
    strings.extend(extra_prompt_texts().into_iter().map(|(_, text)| text));
    let found: BTreeSet<String> = strings
        .iter()
        .flat_map(|text| forbidden_words(text))
        .collect();
    assert!(found.is_empty(), "forbidden words: {found:#?}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "集成测试（读写磁盘、起整套宿主组合），整理好之前不进 CI"]
async fn mentioned_names_are_visible_tools_parameters_or_values() {
    let variants = collect_all().await;
    let all_tools = all_tools_both_variants(&variants);
    let schema_names = schema_names_of(all_tools.iter());
    let mut known = schema_names.clone();
    known.extend(NON_TOOL_NAMES.iter().map(|name| (*name).to_owned()));

    let all_texts = texts(&variants, &all_tools);
    let mut mentioned = BTreeSet::new();
    let mut unknown = BTreeSet::new();
    for (origin, text) in &all_texts {
        for name in snake_names(text) {
            mentioned.insert(name.to_owned());
            if !known.contains(name) {
                unknown.insert(format!("{origin}: {name}"));
            }
        }
    }
    assert!(
        unknown.is_empty(),
        "names that are not visible tools or parameters: {unknown:#?}"
    );

    // NON_TOOL_NAMES 新鲜度门禁：确保表中每一项都在模型可见文本中出现且不与真实 schema 名字重复
    let stale_exceptions: Vec<&str> = NON_TOOL_NAMES
        .iter()
        .copied()
        .filter(|name| !mentioned.contains(*name))
        .collect();
    assert!(
        stale_exceptions.is_empty(),
        "stale NON_TOOL_NAMES entries never appeared in collected texts: {stale_exceptions:?}"
    );
    let redundant_exceptions: Vec<&str> = NON_TOOL_NAMES
        .iter()
        .copied()
        .filter(|name| schema_names.contains(*name))
        .collect();
    assert!(
        redundant_exceptions.is_empty(),
        "redundant NON_TOOL_NAMES entries already exist in tool schemas: {redundant_exceptions:?}"
    );

    // 按预设与构建变体分别隔离校验：每条请求的系统提示词、运行环境与可见工具只能引用该 agent 自身看得见的工具
    // （当步工具 + 该 agent 延迟清单）及参数，防止跨预设、跨身份或跨功能开关泄漏隐藏工具名
    let mut per_preset_unknown = BTreeSet::new();
    for (variant_index, variant) in variants.iter().enumerate() {
        let mode = if variant_index == 0 {
            "builtin"
        } else {
            "chrome"
        };
        let mut sessions: Vec<(String, &Value, &[Value])> = variant
            .presets
            .iter()
            .map(|run| {
                (
                    format!("{mode}/{}", run.preset),
                    &run.step_one_request,
                    run.agent_tools.as_slice(),
                )
            })
            .collect();
        sessions.push((
            format!("{mode}/load-deferred-step2"),
            &variant.loaded_step_request,
            variant.loaded_agent_tools.as_slice(),
        ));

        for (label, request, agent_tools) in sessions {
            let messages = request["messages"].as_array().unwrap();
            assert!(
                messages.iter().any(|message| message["role"] == "system"),
                "{label}: missing system prompt message"
            );
            assert!(
                messages.iter().any(|message| {
                    message["role"] == "user"
                        && message["content"]
                            .as_str()
                            .is_some_and(|text| text.contains("Current runtime context"))
                }),
                "{label}: missing runtime-context message"
            );
            let request_tool_functions: Vec<&Value> = request["tools"]
                .as_array()
                .unwrap()
                .iter()
                .map(|tool| &tool["function"])
                .collect();
            let mut preset_known =
                schema_names_of(request_tool_functions.into_iter().chain(agent_tools.iter()));
            preset_known.extend(NON_TOOL_NAMES.iter().map(|name| (*name).to_owned()));
            for (origin, text) in texts_of_request(request, &label) {
                let is_system = origin.ends_with(" \"system\" message");
                for name in snake_names(&text) {
                    // `tool:browser`（browser.json）静态写了 "when web_search is absent" / "without web_search" 的换路条件，
                    // 未登录收起 `web_search` 时仅系统提示词允许按条件提到该名字；运行环境段与各工具定义一律不允许提及隐藏工具。
                    if is_system && name == "web_search" {
                        continue;
                    }
                    if !preset_known.contains(name) {
                        per_preset_unknown.insert(format!("{origin}: {name}"));
                    }
                }
            }
        }
    }
    assert!(
        per_preset_unknown.is_empty(),
        "cross-preset or hidden-tool mentions in request: {per_preset_unknown:#?}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "集成测试（读写磁盘、起整套宿主组合），整理好之前不进 CI"]
async fn registered_tool_schemas_are_sent_as_registered() {
    let variants = collect_all().await;
    // 必须校验未经 `ToolSpec::new` 规整前的原始注册 schema（`registered`），再加上动态生成的 `tool_search`
    let tool_searches = variants.iter().flat_map(|variant| {
        variant
            .requests
            .iter()
            .filter_map(|request| request["tools"].as_array())
            .flatten()
            .map(|tool| &tool["function"])
            .filter(|tool| tool["name"] == "tool_search")
    });
    let changed: Vec<String> = variants
        .iter()
        .flat_map(|variant| variant.registered.iter())
        .chain(tool_searches)
        .filter(|tool| {
            let spec = ftai_llm::ToolSpec::new("", "", &tool["parameters"]);
            spec.parameters() != &tool["parameters"]
                || spec.parameters().to_string() != tool["parameters"].to_string()
        })
        .map(|tool| tool["name"].as_str().unwrap_or_default().to_owned())
        .collect();
    assert!(
        changed.is_empty(),
        "tool schemas changed by normalization (top level must be an object schema with only the kept keys): {changed:?}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "集成测试（读写磁盘、起整套宿主组合），整理好之前不进 CI"]
async fn tool_definitions_stay_within_budget() {
    let variants = collect_all().await;
    let over: Vec<String> = all_tools_both_variants(&variants)
        .iter()
        .map(|tool| (tool["name"].clone(), tool.to_string().chars().count()))
        .filter(|(_, size)| *size > TOOL_BUDGET)
        .map(|(name, size)| format!("{name}: {size}"))
        .collect();
    assert!(
        over.is_empty(),
        "tools over {TOOL_BUDGET} characters: {over:#?}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "集成测试（读写磁盘、起整套宿主组合），整理好之前不进 CI"]
async fn step_one_footprint_stays_within_budget() {
    // 门禁校验第一步（非 Chrome 与 Chrome 两套变体）：每个预设发出的工具都在常驻清单里，
    // 未登录 `read-only` 的真实发送体积不超预算，防止工具回退常驻或提示词/schema 膨胀
    for (mode, variant) in [
        ("builtin", collect_variant(false).await),
        ("chrome", collect_variant(true).await),
    ] {
        for run in &variant.presets {
            let unexpected: Vec<&str> = run.step_one_request["tools"]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(|tool| tool["function"]["name"].as_str())
                .filter(|name| !RESIDENT.contains(name))
                .collect();
            assert!(
                unexpected.is_empty(),
                "{mode}/{}: step-1 tools not in RESIDENT (defer them, or get approval to add them): {unexpected:?}",
                run.preset
            );
        }

        let read_only = variant
            .presets
            .iter()
            .find(|run| run.preset == "read-only")
            .expect("read-only preset run");
        let tools = read_only.step_one_request["tools"].as_array().unwrap();
        let tool_names: BTreeSet<&str> = tools
            .iter()
            .filter_map(|tool| tool["function"]["name"].as_str())
            .collect();
        assert!(
            tool_names.contains("tool_search")
                && tool_names.contains("browser_open")
                && tool_names.contains("browser_navigate"),
            "{mode}: expected tool_search and resident browser entry tools in step-1"
        );

        let tools_chars: usize = tools
            .iter()
            .map(|tool| tool["function"].to_string().chars().count())
            .sum();
        assert!(
            tools_chars <= STEP_ONE_TOOLS_BUDGET,
            "{mode}: step-1 read-only resident tools JSON {tools_chars} chars exceeds budget {STEP_ONE_TOOLS_BUDGET}"
        );

        let system_prompt = read_only.step_one_request["messages"]
            .as_array()
            .unwrap()
            .iter()
            .find(|message| message["role"] == "system")
            .and_then(|message| message["content"].as_str())
            .expect("step-1 system message");
        let system_chars = system_prompt.chars().count();
        assert!(
            system_chars <= STEP_ONE_SYSTEM_BUDGET,
            "{mode}: step-1 read-only system prompt {system_chars} chars exceeds budget {STEP_ONE_SYSTEM_BUDGET}"
        );
    }
}
