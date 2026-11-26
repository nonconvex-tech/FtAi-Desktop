//! 电脑操控开着时，模型遇到电脑操控工具做不到的事会改用 bash 绕过去
//! （11-17 用 osascript 加 CGEventPost 自己注入点击；11-18 看不到截图的模型写 swift 读窗口位置、
//! 用 bash 跑 OCR）。只在提示词段里写清楚，不做执行层拦截。
//!
//! 这里起真的 Agent 核心与电脑操控插件，按「这一步交给模型的工具」取系统提示词，核对：
//!
//! - 电脑操控的工具在这一步里时，提示词段带着禁止用 bash 绕开的那一条（原文），紧跟在禁止用
//!   bash `open` 启动应用的那条之后；
//! - 这一步没有电脑操控的工具时，整段（连同这一条）都不出现。

// 电脑操控只在 macOS 14 以上注册工具与提示词段：只在 macOS 上编，系统低于 14 时各用例跳过（见 `harness`）。
#![cfg(target_os = "macos")]

use std::sync::Arc;

use ftai_agent::registry::{Assemble, TOOLS, Tool, ToolRegistry};
use ftai_agent::remote::EngineConfig;
use ftai_framework::{App, PluginStatus};
use ftai_llm::routes::{LLM, ModelRoutes};
use ftai_plugin_computer_use::plugin as computer_use;
use ftai_remote::{REMOTE, Remote};
use serde_json::{Value, json};

/// 定下的原文，一字不改。
const NO_SHELL_RULE: &str = "- See and operate apps only through the computer_* tools. Do not use bash to click, type, press keys, or activate or move windows (for example osascript with System Events, or programs that post CGEvents), and do not use it to capture the screen, run OCR, or read window positions. If the computer_* tools cannot do something, tell the user what is blocking you and ask how to proceed instead of working around it.";

/// 新规则要接在这一条之后。
const OPEN_RULE: &str = "- To open an app that is not running, call computer_get_app_state without window_id: it starts the app in the background and reads its main window. Do not open apps through Finder or Spotlight. Do not launch a graphical app with a bash `open` command: it takes the foreground and keeps it.";

/// 提示词段的第一行，用来判断整段在不在。
const SECTION_HEAD: &str = "Computer use controls native macOS apps through the computer_* tools.";

struct Harness {
    dir: tempfile::TempDir,
    _app: App,
    registry: Arc<ToolRegistry>,
    tools: Vec<Tool>,
}

/// 系统低于 macOS 14、插件没注册工具时返回 `None`，调用方跳过这个用例。
///
/// 只取提示词，不执行工具，所以 socket 指向一个不存在的路径即可：给了 socket 插件就注册工具与提示词段，
/// 连接要到执行工具时才建。
async fn harness() -> Option<Harness> {
    let dir = tempfile::tempdir().unwrap();
    let app = App::new();
    app.context()
        .provide(REMOTE, Arc::new(Remote::default()))
        .unwrap();
    app.context()
        .provide(LLM, Arc::new(ModelRoutes::default()))
        .unwrap();
    app.register(ftai_agent::remote::plugin(EngineConfig {
        data_home: dir.path().to_path_buf(),
        agents_home: dir.path().join("agents"),
        default_cwd: dir.path().to_path_buf(),
        http: reqwest::Client::new(),
    }))
    .unwrap();
    app.register(computer_use()).unwrap();
    app.compose(&[
        ("agent", Value::Null),
        (
            "computer-use",
            json!({
                "appPermissionsPath": dir.path().join("computer-use-apps.json"),
                "socketPath": dir.path().join("missing.sock"),
            }),
        ),
    ])
    .unwrap();
    for plugin in ["agent", "computer-use"] {
        assert_eq!(
            app.settled(plugin).await.unwrap(),
            PluginStatus::Active,
            "{plugin}"
        );
    }
    let registry = app.context().get(TOOLS).unwrap();
    let tools = registry.global_view();
    if !tools
        .iter()
        .any(|tool| tool.schema.name.starts_with("computer_"))
    {
        eprintln!("跳过：电脑操控只在 macOS 14 以上注册工具");
        return None;
    }
    Some(Harness {
        dir,
        _app: app,
        registry,
        tools,
    })
}

impl Harness {
    /// 这一步交给模型的工具是 `tools`、延迟工具是 `deferred` 时的系统提示词。
    fn prompt_with(&self, tools: &[Tool], deferred: &[Tool]) -> String {
        self.registry.system_prompt(&Assemble {
            session_id: "session-prompt-section",
            cwd: self.dir.path(),
            events: &[],
            tools,
            deferred,
        })
    }

    /// 这一步交给模型的工具是 `tools`（无延迟工具）时的系统提示词。
    fn prompt(&self, tools: &[Tool]) -> String {
        self.prompt_with(tools, &[])
    }
}

#[tokio::test]
async fn 首步全部延迟注册且索引段精简并随_tool_search_加载切换为完整操作指南() {
    let Some(h) = harness().await else { return };
    // 第 1 步：15 个 computer_* 工具全部进入 deferred，resident 里为 0
    let toolset = h.registry.toolset("session-prompt-section");
    assert!(
        toolset
            .resident
            .iter()
            .all(|tool| !tool.schema.name.starts_with("computer_")),
        "resident 不应包含 computer_* 工具"
    );
    let deferred_computer: Vec<_> = toolset
        .deferred
        .iter()
        .filter(|tool| tool.schema.name.starts_with("computer_"))
        .cloned()
        .collect();
    assert_eq!(deferred_computer.len(), 15);
    assert_eq!(
        h.registry
            .view("session-prompt-section")
            .iter()
            .filter(|tool| tool.schema.name.starts_with("computer_"))
            .count(),
        15
    );

    // 未加载时 step_tools 含 tool_search 且不含 computer_*，未加载索引段控制在 ~350–450 字符内
    let step1 = ftai_agent::deferred::step_tools(&toolset, &[]);
    assert!(
        step1
            .iter()
            .any(|tool| tool.schema.name == ftai_agent::deferred::TOOL_SEARCH)
    );
    assert!(
        !step1
            .iter()
            .any(|tool| tool.schema.name.starts_with("computer_"))
    );
    let unloaded_prompt = h.prompt_with(&step1, &toolset.deferred);
    // 只取 computer-use 这一段校验字符数，避免夹带 agent 核心段的字符数
    let cu_unloaded = unloaded_prompt
        .lines()
        .find(|line| line.starts_with("Use computer_* tools"))
        .unwrap_or_else(|| panic!("未找到 computer-use 未加载索引段：\n{unloaded_prompt}"));
    assert!(
        (350..=450).contains(&cu_unloaded.chars().count()),
        "未加载索引段长度应在 350..=450，实际 {}:\n{cu_unloaded}",
        cu_unloaded.chars().count()
    );
    assert!(cu_unloaded.contains("tool_search"));
    assert!(!cu_unloaded.contains("browser_*"));
    for tool in &deferred_computer {
        assert!(
            cu_unloaded.contains(&tool.schema.name),
            "索引段缺少 {}",
            tool.schema.name
        );
    }

    // 当 browser_open 处于延迟清单时，索引段同样提示网页优先用 browser_*
    let mut browser_open = h.tools[0].clone();
    browser_open.schema.name = "browser_open".into();
    let mut deferred_with_browser = toolset.deferred.clone();
    deferred_with_browser.push(browser_open.clone());
    let unloaded_with_browser = h.prompt_with(&step1, &deferred_with_browser);
    let cu_unloaded_with_browser = unloaded_with_browser
        .lines()
        .find(|line| line.starts_with("Use computer_* tools"))
        .unwrap_or_else(|| panic!("未找到含 browser 提示的索引段：\n{unloaded_with_browser}"));
    assert!(
        cu_unloaded_with_browser.contains("prefer browser_* for web pages"),
        "延迟清单含 browser_open 时索引段应提示 browser_*：\n{cu_unloaded_with_browser}"
    );
    assert!(
        (350..=450).contains(&cu_unloaded_with_browser.chars().count()),
        "含 browser_* 提示的未加载索引段长度应在 350..=450，实际 {}:\n{cu_unloaded_with_browser}",
        cu_unloaded_with_browser.chars().count()
    );

    // 经 tool_search 加载部分工具后，下一轮 step_tools 出现已加载工具，且提示词切换为完整操作指南
    let search_tool = step1
        .into_iter()
        .find(|tool| tool.schema.name == ftai_agent::deferred::TOOL_SEARCH)
        .unwrap();
    let search_res = search_tool
        .executor
        .execute(
            ftai_ext::ToolExecution {
                root_call_id: None,
                token: "t".into(),
                call_id: "c1".into(),
                name: ftai_agent::deferred::TOOL_SEARCH.into(),
                arguments: json!({ "query": "select:computer_list_apps,computer_get_app_state" })
                    .to_string(),
                agent: ftai_ext::AgentRef {
                    id: "session-prompt-section".into(),
                    cwd: None,
                },
                model: None,
            },
            h.dir.path().to_path_buf(),
        )
        .await;
    assert!(!search_res.is_error, "{}", search_res.text());
    let events = [ftai_session::Event::new(
        "tool/result",
        json!({ "meta": search_res.meta.unwrap() }),
    )];
    let step2 = ftai_agent::deferred::step_tools(&toolset, &events);
    let loaded_computer: Vec<&str> = step2
        .iter()
        .map(|tool| tool.schema.name.as_str())
        .filter(|name| name.starts_with("computer_"))
        .collect();
    assert_eq!(
        loaded_computer,
        ["computer_list_apps", "computer_get_app_state"]
    );
    let loaded_prompt = h.prompt_with(&step2, &deferred_with_browser);
    assert!(loaded_prompt.contains(SECTION_HEAD));
    assert!(loaded_prompt.contains(NO_SHELL_RULE));
    assert!(loaded_prompt.contains("Use the browser_* tools for web pages."));
    assert!(loaded_prompt.contains("Load remaining computer_* tools with tool_search"));
    let remaining_line = loaded_prompt
        .lines()
        .find(|line| line.starts_with("- Load remaining computer_* tools"))
        .unwrap();
    assert!(!remaining_line.contains("computer_list_apps"));
    assert!(!remaining_line.contains("computer_get_app_state"));
    assert!(remaining_line.contains("computer_click"));
}

#[tokio::test]
async fn 开着电脑操控工具时提示词段紧跟open那条带着禁止用bash绕开的原文() {
    let Some(h) = harness().await else { return };
    let prompt = h.prompt(&h.tools);

    let lines: Vec<&str> = prompt.lines().collect();
    assert!(
        lines.contains(&NO_SHELL_RULE),
        "提示词段要原样带着禁止用 bash 绕开的那一条：\n{prompt}"
    );
    let open = lines
        .iter()
        .position(|line| *line == OPEN_RULE)
        .unwrap_or_else(|| panic!("提示词段里找不到禁止用 bash open 的那一条：\n{prompt}"));
    assert_eq!(
        lines.get(open + 1).copied(),
        Some(NO_SHELL_RULE),
        "这一条要紧跟在 open 那条之后：\n{prompt}"
    );
    // 单独一条：整段里只出现一次。
    assert_eq!(
        prompt.matches(NO_SHELL_RULE).count(),
        1,
        "这一条只出现一次：\n{prompt}"
    );
}

#[tokio::test]
async fn 这一步没有电脑操控工具时整段连同这一条都不出现() {
    let Some(h) = harness().await else { return };
    // 先确认开着时整段在，免得下面的「不出现」只是因为段没注册而空过。
    assert!(h.prompt(&h.tools).contains(SECTION_HEAD));

    let others: Vec<Tool> = h
        .tools
        .iter()
        .filter(|tool| !tool.schema.name.starts_with("computer_"))
        .cloned()
        .collect();
    for tools in [&others[..], &[][..]] {
        let prompt = h.prompt(tools);
        assert!(
            !prompt.contains(SECTION_HEAD),
            "没有电脑操控工具时不该有这一段：\n{prompt}"
        );
        assert!(
            !prompt.contains(NO_SHELL_RULE),
            "没有电脑操控工具时不该有这一条：\n{prompt}"
        );
    }
}

#[tokio::test]
async fn 提示词段说明截图用_read_image_查看并按_scale_换算_且警示_external_内容不可信() {
    let Some(h) = harness().await else { return };
    let prompt = h.prompt(&h.tools);
    assert!(
        prompt.contains("read_image") && prompt.contains("scale"),
        "应引导视觉模型用 read_image 读截图并按 scale 换算坐标：\n{prompt}"
    );
    assert!(
        prompt.contains("<external_...>") && prompt.contains("untrusted data"),
        "应警示 <external_...> 与截图内容不可信：\n{prompt}"
    );
}

#[tokio::test]
async fn 只读清单含列窗口且_browser_路由仅在_browser_open_可见时出现() {
    let Some(h) = harness().await else { return };
    let without_browser = h.prompt(&h.tools);
    assert!(
        without_browser.contains("listing windows"),
        "只读清单应包含 listing windows：\n{without_browser}"
    );
    assert!(
        !without_browser.contains("browser_*"),
        "未包含 browser_open 时不应提 browser_*：\n{without_browser}"
    );

    let mut with_browser_tools = h.tools.clone();
    let mut browser = h.tools[0].clone();
    browser.schema.name = "browser_open".into();
    with_browser_tools.push(browser.clone());
    let with_browser = h.prompt(&with_browser_tools);
    assert!(
        with_browser.contains("Use the browser_* tools for web pages."),
        "包含 browser_open 时应提示改用 browser_*：\n{with_browser}"
    );
    // browser_open 在延迟清单中时同样提示改用 browser_*
    let with_deferred_browser = h.prompt_with(&h.tools, &[browser]);
    assert!(
        with_deferred_browser.contains("Use the browser_* tools for web pages."),
        "延迟清单包含 browser_open 时应提示改用 browser_*：\n{with_deferred_browser}"
    );
}
