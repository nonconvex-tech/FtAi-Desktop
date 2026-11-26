//! 内置内联可视化核心插件 `visualize`（`docs/features/visualize.md`）：
//!
//! - 启动时把编译期内嵌的 `widget.html` 登记为 `ftaiMcp` 的内存级内置 MCP App 资源
//!   （`server = "ftai_visualize"`，`uri = "ui://ftai-visualize/widget.html"`），不起外部子进程、不占「设置 → MCP」列表。
//! - 注册按需读取规范的 `visualize_read_guide` 与流式呈现画布的 `show_widget` 两个工具，以及一段精炼英文系统提示词。
//! - 主对话与侧聊均可用；子 agent 会话（`subagent/descriptor`）在每步组装前收起这两个工具及对应系统提示段，避免子 agent
//!   在后台会话里画图而父会话用户看不到。
//! - `show_widget` 的结果沿用标准 `McpAppResultMeta` 写进 `tool/result.meta`，会话落盘形状与 0.12 完全兼容。

pub mod guides;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use ftai_agent::args;
use ftai_agent::engine::Engine;
use ftai_agent::registry::{TOOLS, Tool, ToolExecutor, ToolRegistry, ToolResult};
use ftai_agent::remote::ENGINE;
use ftai_ext::{PreAssemble, PreAssemblePoint, ToolExecution, ToolFilter, ToolSchema};
use ftai_framework::{Context, PluginSpec};
use ftai_plugin_mcp::FTAI_MCP;
use ftai_plugin_mcp::app::{MCP_APPS_RESOURCE_MIME_TYPE, McpAppResultMeta, McpAppToolResult};
use futures::FutureExt;
use futures::future::BoxFuture;
use serde_json::{Value, json};

pub const SERVER_NAME: &str = "ftai_visualize";
pub const WIDGET_URI: &str = "ui://ftai-visualize/widget.html";
pub const READ_GUIDE_TOOL: &str = "visualize_read_guide";
pub const SHOW_WIDGET_TOOL: &str = "show_widget";
pub const MAX_WIDGET_CODE_BYTES: usize = 262_144;

const WIDGET_HTML: &str = include_str!("widget.html");
const SECTION: &str = "tool:visualize";
/// 排在 `data-sources`（3130）之后，避免同序碰撞。
const SECTION_ORDER: i32 = 3135;

const ALLOWED_CDNS: [&str; 3] = [
    "https://esm.sh",
    "https://cdn.jsdelivr.net",
    "https://cdnjs.cloudflare.com",
];

// 仅在系统提示段说明何时选用 show_widget 及路由边界；调用参数规则归 show_widget，视觉规范归 visualize_read_guide
pub const SECTION_TEXT: &str = "\
# Inline Visualization
- Use show_widget for inline diagrams, UI mockups, interactive explainers, or data charts when a visual clarifies structure, flow, layout, or data better than prose.
- Use Markdown text or small tables for plain prose or simple tables, ask_user_question for user questions or choices, and send_file or present for existing files on disk.
- Call visualize_read_guide once before your first show_widget in a conversation for the modules you need (`diagram`, `mockup`, `interactive`, `chart`); skip repeat calls for modules already loaded.";

pub fn read_guide_schema() -> ToolSchema {
    ToolSchema {
        name: READ_GUIDE_TOOL.into(),
        description: "Load FtAi design tokens and layout guidance before show_widget. Request all needed modules in one call; skip modules already loaded in this conversation.".into(),
        parameters: json!({
            "type": "object",
            "additionalProperties": false,
            "properties": {
                "modules": {
                    "type": "array",
                    "description": "Modules to load: diagram (flows, architecture, sequence, state), mockup (UI wireframes, previews), interactive (calculators, simulators, steppers), chart (metrics, trends, distributions).",
                    "items": {
                        "type": "string",
                        "enum": guides::VALID_MODULES,
                    }
                }
            },
            "required": ["modules"]
        }),
    }
}

pub fn show_widget_schema() -> ToolSchema {
    ToolSchema {
        name: SHOW_WIDGET_TOOL.into(),
        description: "Render a self-contained SVG or HTML visual inline (load tokens with visualize_read_guide first). Each call permanently appends a new visual and never replaces an earlier one: verify markup and script before calling, and do not re-emit in the same turn. Provide title and loading_messages before widget_code for immediate streaming progress. Keep surrounding chat prose concise without repeating visible canvas details.".into(),
        parameters: json!({
            "type": "object",
            "additionalProperties": false,
            "properties": {
                "title": {
                    "type": "string",
                    "description": "Short lowercase underscore identifier for the panel tab and default download filename."
                },
                "loading_messages": {
                    "type": "array",
                    "description": "1 to 4 brief status phrases in the user's language shown while streaming.",
                    "items": { "type": "string" }
                },
                "widget_code": {
                    "type": "string",
                    "description": "Complete <svg ...>...</svg> or HTML fragment (no DOCTYPE, <html>, <head>, or <body> wrapper; <= 256 KB). Order <style>, markup, <script>."
                }
            },
            "required": ["title", "loading_messages", "widget_code"]
        }),
    }
}

fn widget_resource_payload() -> Value {
    json!({
        "contents": [{
            "uri": WIDGET_URI,
            "mimeType": MCP_APPS_RESOURCE_MIME_TYPE,
            "text": WIDGET_HTML,
            "_meta": {
                "ui": {
                    "prefersBorder": false,
                    "csp": {
                        "resourceDomains": ALLOWED_CDNS,
                        "connectDomains": ALLOWED_CDNS,
                    }
                }
            }
        }]
    })
}

fn invalid_args(detail: &str) -> ToolResult {
    ToolResult::failed(
        &format!("invalid arguments: {detail}"),
        "ToolArgsError",
        "INVALID_ARGS",
    )
}

struct ReadGuideExecutor;

impl ToolExecutor for ReadGuideExecutor {
    fn execute(&self, exec: ToolExecution, _cwd: PathBuf) -> BoxFuture<'static, ToolResult> {
        async move {
            let schema = read_guide_schema();
            let value = args::parse(&exec.arguments);
            let violations = args::violations(&schema.parameters, &value);
            if !violations.is_empty() {
                return invalid_args(&violations.join("; "));
            }
            let modules: Vec<String> = value["modules"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect();
            match guides::render_guides(&modules) {
                Ok(guide) => ToolResult::ok(guide),
                Err(reason) => invalid_args(&reason),
            }
        }
        .boxed()
    }

    fn concurrency_safe(&self, _arguments: &str) -> bool {
        true
    }
}

struct ShowWidgetExecutor;

impl ToolExecutor for ShowWidgetExecutor {
    fn execute(&self, exec: ToolExecution, _cwd: PathBuf) -> BoxFuture<'static, ToolResult> {
        async move {
            let schema = show_widget_schema();
            let value = args::parse(&exec.arguments);
            let violations = args::violations(&schema.parameters, &value);
            if !violations.is_empty() {
                return invalid_args(&violations.join("; "));
            }
            let title = value["title"].as_str().unwrap_or_default().trim();
            if title.is_empty() {
                return invalid_args("\"title\" must not be empty");
            }
            let loading_count = value["loading_messages"].as_array().map_or(0, Vec::len);
            if !(1..=4).contains(&loading_count) {
                return invalid_args("\"loading_messages\" must contain 1 to 4 strings");
            }
            let code = value["widget_code"].as_str().unwrap_or_default();
            if code.trim().is_empty() {
                return invalid_args("\"widget_code\" must not be empty");
            }
            if code.len() > MAX_WIDGET_CODE_BYTES {
                // 超限时提示精简画布或改写独立文件并通过 present 交付，避免模型陷入截断重试
                return invalid_args(&format!(
                    "\"widget_code\" exceeds the {MAX_WIDGET_CODE_BYTES}-byte limit ({} bytes); simplify the visual or write a standalone HTML file and deliver it with present",
                    code.len()
                ));
            }

            let summary = format!(
                "Widget \"{title}\" is now rendered inline (append-only: do not call show_widget again to revise unless asked). Summarize the takeaway concisely without repeating visible canvas details."
            );
            let meta = McpAppResultMeta {
                server: SERVER_NAME.into(),
                pack: None,
                tool: SHOW_WIDGET_TOOL.into(),
                resource_uri: WIDGET_URI.into(),
                result: McpAppToolResult {
                    content: vec![json!({ "type": "text", "text": summary })],
                    structured_content: None,
                    is_error: None,
                    meta: None,
                },
            };
            let meta_value = serde_json::to_value(meta).expect("serializable McpAppResultMeta");
            ToolResult::ok(summary).with_meta(meta_value)
        }
        .boxed()
    }

    fn concurrency_safe(&self, _arguments: &str) -> bool {
        true
    }
}

fn shows_visualize(tools: &[Tool]) -> bool {
    tools
        .iter()
        .any(|tool| tool.schema.name == SHOW_WIDGET_TOOL)
}

fn is_subagent_session(engine: &Engine, session_id: &str) -> bool {
    let Some(session) = engine.session(session_id).ok().flatten() else {
        return false;
    };
    session.header().origin.as_deref() == Some("subagent")
}

struct VisibilityGuard {
    ctx: Context,
    engine: Arc<Engine>,
    registry: Arc<ToolRegistry>,
    hidden: Mutex<HashMap<String, Context>>,
}

impl VisibilityGuard {
    /// 子 agent 的结果经文本回报父会话，没有面向用户的对话流：收起可视化工具与对应提示段；主对话与侧聊保持可见。
    fn update(&self, agent: &str) {
        self.apply(agent, is_subagent_session(&self.engine, agent));
    }

    fn apply(&self, agent: &str, hide: bool) {
        let mut hidden = self.hidden.lock().unwrap();
        if let Some(scope) = hidden.remove(agent) {
            scope.dispose();
        }
        if !hide {
            return;
        }
        let scope = self.ctx.child(&format!("visualize:{agent}"));
        let filter = ToolFilter {
            allow: None,
            deny: Some(vec![READ_GUIDE_TOOL.into(), SHOW_WIDGET_TOOL.into()]),
        };
        if self.registry.restrict(&scope, agent, filter).is_ok() {
            hidden.insert(agent.to_owned(), scope);
        }
    }
}

pub fn plugin() -> PluginSpec {
    PluginSpec::new("visualize", |ctx: Context, (): ()| async move {
        let registry = ctx
            .get(TOOLS)
            .ok_or_else(|| anyhow::anyhow!("tool registry is gone"))?;
        let engine = ctx
            .get(ENGINE)
            .ok_or_else(|| anyhow::anyhow!("agent engine is gone"))?;
        let mcp = ctx
            .get(FTAI_MCP)
            .ok_or_else(|| anyhow::anyhow!("ftaiMcp service is gone"))?;

        mcp.register_builtin_app_resource(
            &ctx,
            SERVER_NAME,
            WIDGET_URI,
            &widget_resource_payload(),
        )
        .map_err(|error| anyhow::anyhow!("builtin visualize widget rejected: {error}"))?;

        registry.register(
            &ctx,
            None,
            Tool {
                schema: read_guide_schema(),
                executor: Arc::new(ReadGuideExecutor),
                needs_approval: false,
            },
        )?;
        registry.register(
            &ctx,
            None,
            Tool {
                schema: show_widget_schema(),
                executor: Arc::new(ShowWidgetExecutor),
                needs_approval: false,
            },
        )?;
        registry.section_with(
            &ctx,
            None,
            SECTION,
            SECTION_ORDER,
            Arc::new(|input| {
                if shows_visualize(input.tools) {
                    SECTION_TEXT.to_owned()
                } else {
                    String::new()
                }
            }),
        );

        let guard = Arc::new(VisibilityGuard {
            ctx: ctx.clone(),
            engine,
            registry,
            hidden: Mutex::default(),
        });
        let releasing = guard.clone();
        ctx.effect(move || {
            for (_, scope) in releasing.hidden.lock().unwrap().drain() {
                scope.dispose();
            }
        });
        let stepping = Arc::downgrade(&guard);
        ctx.on::<PreAssemblePoint, _, _>(move |input: PreAssemble| {
            if let Some(guard) = stepping.upgrade() {
                guard.update(&input.agent.id);
            }
            async {}
        });

        Ok(())
    })
    .inject(&[TOOLS.name(), ENGINE.name(), FTAI_MCP.name()])
}

#[cfg(test)]
mod tests {
    use super::*;
    use ftai_ext::AgentRef;
    use ftai_plugin_mcp::app::{MCP_APP_MAX_RESOURCE_BYTES, validate_app_resource};

    fn dummy_exec(name: &str, arguments: Value) -> ToolExecution {
        ToolExecution {
            root_call_id: None,
            token: "tok-1".into(),
            call_id: "call-1".into(),
            name: name.into(),
            arguments: arguments.to_string(),
            agent: AgentRef {
                id: "s-1".into(),
                cwd: None,
            },
            model: None,
        }
    }

    #[test]
    fn embedded_widget_html_passes_mcp_app_resource_validation() {
        let validated = validate_app_resource(
            WIDGET_URI,
            &widget_resource_payload(),
            MCP_APP_MAX_RESOURCE_BYTES,
        )
        .expect("embedded widget.html must satisfy MCP App validation");
        assert_eq!(validated.uri, WIDGET_URI);
        assert_eq!(validated.prefers_border, Some(false));
        assert_eq!(
            validated.csp.resource_domains,
            [
                "https://cdn.jsdelivr.net",
                "https://cdnjs.cloudflare.com",
                "https://esm.sh"
            ]
        );
        assert_eq!(
            validated.csp.connect_domains,
            [
                "https://cdn.jsdelivr.net",
                "https://cdnjs.cloudflare.com",
                "https://esm.sh"
            ]
        );
    }

    #[tokio::test]
    async fn read_guide_deduplicates_modules_and_rejects_invalid_requests() {
        let executor = ReadGuideExecutor;
        let ok = executor
            .execute(
                dummy_exec(
                    READ_GUIDE_TOOL,
                    json!({ "modules": ["diagram", "chart", "diagram"] }),
                ),
                PathBuf::from("/"),
            )
            .await;
        assert!(!ok.is_error);
        let text = ok.text();
        assert!(text.contains("## Module: `diagram`"));
        assert!(text.contains("## Module: `chart`"));
        assert!(!text.contains("## Module: `mockup`"));
        assert_eq!(
            text.matches("# FtAi Inline Visualization Core Rules")
                .count(),
            1
        );
        assert!(text.contains("680–736px"));
        assert!(text.contains("1440px"));
        assert!(text.contains("window.sendPrompt"));
        assert!(!text.contains("loading_messages"));
        assert!(SECTION_TEXT.contains("ask_user_question"));
        assert!(!show_widget_schema().description.contains("send_file"));

        let empty = executor
            .execute(
                dummy_exec(READ_GUIDE_TOOL, json!({ "modules": [] })),
                PathBuf::from("/"),
            )
            .await;
        assert!(empty.is_error);

        let unknown = executor
            .execute(
                dummy_exec(READ_GUIDE_TOOL, json!({ "modules": ["elicitation"] })),
                PathBuf::from("/"),
            )
            .await;
        assert!(unknown.is_error);
    }

    #[tokio::test]
    async fn show_widget_returns_mcp_app_meta_and_enforces_256kb_budget() {
        let executor = ShowWidgetExecutor;
        let result = executor
            .execute(
                dummy_exec(
                    SHOW_WIDGET_TOOL,
                    json!({
                        "title": "arch_overview",
                        "loading_messages": ["正在绘制架构图"],
                        "widget_code": "<svg viewBox=\"0 0 400 200\"><rect width=\"100\" height=\"50\"/></svg>"
                    }),
                ),
                PathBuf::from("/"),
            )
            .await;
        assert!(!result.is_error);
        let meta = result.meta.expect("must attach McpAppResultMeta");
        assert_eq!(meta["server"], SERVER_NAME);
        assert_eq!(meta["tool"], SHOW_WIDGET_TOOL);
        assert_eq!(meta["resourceUri"], WIDGET_URI);
        assert!(meta.get("pack").is_none());

        let oversized = "a".repeat(MAX_WIDGET_CODE_BYTES + 1);
        let rejected = executor
            .execute(
                dummy_exec(
                    SHOW_WIDGET_TOOL,
                    json!({
                        "title": "too_big",
                        "loading_messages": ["加载中"],
                        "widget_code": oversized
                    }),
                ),
                PathBuf::from("/"),
            )
            .await;
        assert!(rejected.is_error);
        assert!(rejected.meta.is_none());
        assert!(rejected.text().contains("simplify"));
        assert!(rejected.text().contains("present"));
        assert_eq!(SECTION_ORDER, 3135);
    }
}
