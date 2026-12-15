//! web_fetch 的结果自己引导换路（advice.rs）：HTTP 错误按类别归到稳定的错误码；要靠 JavaScript 的页面
//! 从严判定（夹具：前端应用的空壳、Cloudflare 挑战页给提示，普通文章、JSON 不给）；换路的工具按注册表里 agent 看得到的算。

use std::path::PathBuf;
use std::sync::Arc;

use ftai_agent::registry::{Tool, ToolExecutor, ToolRegistry, ToolResult};
use ftai_ext::{ToolExecution, ToolFilter, ToolSchema};
use ftai_framework::App;
use ftai_plugin_web::advice::{
    Fallbacks, NOT_FOUND_CODE, REFUSED_CODE, REJECTED_CODE, SERVER_ERROR_CODE, http_failure,
    needs_javascript,
};
use ftai_plugin_web::fallbacks_of;
use ftai_plugin_web::fetch::Fetched;
use ftai_plugin_web::markdown::render_body;
use ftai_plugin_web::policy::BodyKind;
use futures::FutureExt;
use futures::future::BoxFuture;
use serde_json::json;

const ALL: Fallbacks = Fallbacks {
    browser: true,
    web_search: true,
};
const NONE: Fallbacks = Fallbacks {
    browser: false,
    web_search: false,
};

fn page(kind: BodyKind, content: &str) -> Fetched {
    Fetched {
        url: "https://example.com/earn".into(),
        status_code: 200,
        kind,
        content: content.into(),
        truncated: false,
    }
}

/// 按工具实际的做法判定：先转正文，再看转出来的正文。
fn judged(kind: BodyKind, content: &str) -> bool {
    let fetched = page(kind, content);
    let (body, _) = render_body(&fetched, 200_000);
    needs_javascript(&fetched, &body)
}

#[test]
fn script_rendered_pages_are_flagged_and_ordinary_content_is_not() {
    assert!(judged(
        BodyKind::Html,
        include_str!("fixtures/spa-shell.html")
    ));
    assert!(judged(
        BodyKind::Html,
        include_str!("fixtures/cloudflare-challenge.html")
    ));
    // 什么都没有的 HTML 也该换浏览器
    assert!(judged(BodyKind::Html, "<html><body></body></html>"));
    // 普通文章带统计脚本，正文足够
    assert!(!judged(
        BodyKind::Html,
        include_str!("fixtures/article.html")
    ));
    // JSON 与纯文本再短也不提示
    assert!(!judged(BodyKind::Text, r#"{"code":"000000","data":[]}"#));
    assert!(!judged(BodyKind::Text, ""));
    // 短而没有脚本的静态页不提示
    assert!(!judged(
        BodyKind::Html,
        "<html><body><p>Moved to a new home.</p></body></html>"
    ));
}

#[test]
fn http_errors_are_classified_with_stable_codes() {
    let code = |status| http_failure(status, "https://example.com/x", ALL).map(|(_, code)| code);
    assert_eq!(code(404), Some(NOT_FOUND_CODE));
    assert_eq!(code(410), Some(NOT_FOUND_CODE));
    assert_eq!(code(401), Some(REFUSED_CODE));
    assert_eq!(code(403), Some(REFUSED_CODE));
    assert_eq!(code(429), Some(REFUSED_CODE));
    assert_eq!(code(400), Some(REJECTED_CODE));
    assert_eq!(code(405), Some(REJECTED_CODE));
    assert_eq!(code(500), Some(SERVER_ERROR_CODE));
    assert_eq!(code(503), Some(SERVER_ERROR_CODE));
    for status in [200, 202, 204, 304] {
        assert_eq!(code(status), None, "{status}");
    }
}

struct Idle;

impl ToolExecutor for Idle {
    fn execute(&self, _exec: ToolExecution, _cwd: PathBuf) -> BoxFuture<'static, ToolResult> {
        async { ToolResult::ok("") }.boxed()
    }
}

fn named(name: &str) -> Tool {
    Tool {
        schema: ToolSchema {
            name: name.into(),
            description: String::new(),
            parameters: json!({ "type": "object" }),
        },
        executor: Arc::new(Idle),
        needs_approval: false,
    }
}

#[test]
fn fallbacks_follow_what_each_agent_sees() {
    let app = App::new();
    let ctx = app.context().clone();
    let registry = Arc::new(ToolRegistry::default());
    for name in ["web_fetch", "web_search", "browser_open", "browser_tabs"] {
        registry.register(&ctx, None, named(name)).unwrap();
    }
    // 子 agent 收起浏览器，另一个会话收起 web_search
    registry
        .restrict(
            &ctx,
            "child",
            ToolFilter {
                allow: None,
                deny: Some(vec!["browser_open".into(), "browser_tabs".into()]),
            },
        )
        .unwrap();
    registry
        .restrict(
            &ctx,
            "signed-out",
            ToolFilter {
                allow: None,
                deny: Some(vec!["web_search".into()]),
            },
        )
        .unwrap();
    let fallbacks = fallbacks_of(&registry);
    assert_eq!(fallbacks("main"), ALL);
    assert_eq!(
        fallbacks("child"),
        Fallbacks {
            browser: false,
            web_search: true,
        }
    );
    assert_eq!(
        fallbacks("signed-out"),
        Fallbacks {
            browser: true,
            web_search: false,
        }
    );
    // 注册表没了就当什么都没有
    drop(ctx);
    drop(app);
    drop(registry);
    assert_eq!(fallbacks("main"), NONE);
}

#[test]
fn fallbacks_of_counts_deferred_tools_and_respects_restrict() {
    let app = App::new();
    let ctx = app.context().clone();
    let registry = Arc::new(ToolRegistry::default());
    registry
        .register_deferred(&ctx, None, "browser", named("browser_open"))
        .unwrap();
    registry
        .register_deferred(&ctx, None, "web-search", named("web_search"))
        .unwrap();
    registry
        .restrict(
            &ctx,
            "child",
            ToolFilter {
                allow: None,
                deny: Some(vec!["browser_open".into()]),
            },
        )
        .unwrap();
    let fallbacks = fallbacks_of(&registry);
    assert_eq!(
        fallbacks("main"),
        Fallbacks {
            browser: true,
            web_search: true,
        }
    );
    assert_eq!(
        fallbacks("child"),
        Fallbacks {
            browser: false,
            web_search: true,
        }
    );
}
