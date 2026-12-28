//! 插件的 `ctx.web.fetch` 与 `web_fetch` 工具调同一个抓取：同一个地址看到同一份内容，失败的错误码相同；区别只在服务不排版，非 2xx 也是结果。

mod common;

use std::net::IpAddr;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use common::{Reply, Server};
use ftai_agent::registry::ToolResult;
use ftai_ext::{AgentRef, ApiError, Caller, ToolExecution, WebApi, WebFetchBody, WebFetchRequest};
use ftai_plugin_web::advice::Fallbacks;
use ftai_plugin_web::fetch::{HttpFetcher, Limits, ResolvePublic};
use ftai_plugin_web::{FetchTool, WebService, fetch_tool};
use futures::FutureExt;
use serde_json::json;

const CALLER: fn() -> Caller = || Caller {
    plugin: Some("probe".into()),
    first_party: false,
    app: None,
    capabilities: ftai_ext::Capabilities::ALL,
    process: 1,
};

fn fetcher() -> Arc<HttpFetcher> {
    // 假服务器在本机：解析照常放行，抓取的其余路径是真的
    let resolve: ResolvePublic =
        Arc::new(|_host: String| async { Ok(vec![IpAddr::from([127, 0, 0, 1])]) }.boxed());
    Arc::new(HttpFetcher {
        limits: Limits {
            max_response_bytes: 1_000_000,
            max_body_chars: 100_000,
            timeout: Duration::from_secs(5),
            max_redirects: 3,
            user_agent: "test".into(),
        },
        route: Arc::new(|_| None),
        resolve,
    })
}

async fn tool_says(fetcher: Arc<HttpFetcher>, url: &str) -> ToolResult {
    let tool = fetch_tool(FetchTool {
        fetcher,
        timeout: Duration::from_secs(5),
        max_output_chars: 100_000,
        fallbacks: Arc::new(|_| Fallbacks {
            browser: true,
            web_search: true,
        }),
    });
    let exec = ToolExecution {
        root_call_id: None,
        token: "token".into(),
        call_id: "call".into(),
        name: "web_fetch".into(),
        arguments: json!({ "url": url }).to_string(),
        agent: AgentRef {
            id: "s1".into(),
            cwd: None,
        },
        model: None,
    };
    tool.executor.execute(exec, PathBuf::from(".")).await
}

fn output(result: &ToolResult) -> String {
    serde_json::to_string(&result.content).unwrap()
}

#[tokio::test]
async fn the_service_and_the_tool_see_the_same_page() {
    let server = Server::start(|request: &common::Request| match request.target.as_str() {
        "/page" => Reply::text("text/plain; charset=utf-8", "the same body"),
        "/page.html" => Reply::text("text/html", "<p>html body</p>"),
        "/gone" => Reply::new(404)
            .header("content-type", "text/plain")
            .body(b"not here"),
        _ => Reply::new(500),
    })
    .await;
    let fetcher = fetcher();
    let service = WebService(fetcher.clone());
    let fetch = |path: &str| {
        service.fetch(
            &CALLER(),
            WebFetchRequest {
                url: format!("{}{path}", server.url),
            },
        )
    };

    let page = fetch("/page").await.unwrap();
    assert_eq!(page.status_code, 200);
    assert!(!page.truncated);
    assert_eq!(
        page.body,
        WebFetchBody::Text {
            content: "the same body".into()
        }
    );
    let told = tool_says(fetcher.clone(), &page.url).await;
    assert!(!told.is_error);
    assert!(output(&told).contains("the same body"));

    // HTML 不排版：工具转成 Markdown，服务给原文
    let html = fetch("/page.html").await.unwrap();
    assert_eq!(
        html.body,
        WebFetchBody::Html {
            content: "<p>html body</p>".into()
        }
    );
    let told = tool_says(fetcher.clone(), &html.url).await;
    assert!(output(&told).contains("html body") && !output(&told).contains("<p>"));

    // 非 2xx：服务给结果（同 0.12），工具记成失败
    let gone = fetch("/gone").await.unwrap();
    assert_eq!(gone.status_code, 404);
    assert_eq!(
        gone.body,
        WebFetchBody::Text {
            content: "not here".into()
        }
    );
    assert!(tool_says(fetcher.clone(), &gone.url).await.is_error);

    // 失败：同一个错误码
    let invalid = service
        .fetch(
            &CALLER(),
            WebFetchRequest {
                url: "ftp://example.com/x".into(),
            },
        )
        .await
        .unwrap_err()
        .downcast::<ApiError>()
        .unwrap();
    let told = tool_says(fetcher, "ftp://example.com/x").await;
    assert_eq!(
        told.error.as_ref().map(|info| info.code.as_str()),
        Some(invalid.code)
    );
}
