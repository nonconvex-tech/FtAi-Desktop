//! 插件的 `ctx.web.search` 与 `web_search` 工具调同一个搜索：同一个查询看到同样的来源，失败的错误码相同。

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use ftai_ext::{
    AgentRef, ApiError, Caller, ToolExecution, WebSearchApi, WebSearchRequest, WebSearchSource,
};
use ftai_plugin_ftai_account::ftai_api::WebSearchHit;
use ftai_plugin_web_search::search::SearchOnce;
use ftai_plugin_web_search::{SearchService, SearchTool, search_tool};
use ftai_remote::RemoteError;
use futures::FutureExt;
use serde_json::json;

fn caller() -> Caller {
    Caller {
        plugin: Some("probe".into()),
        first_party: false,
        app: None,
        capabilities: ftai_ext::Capabilities::ALL,
        process: 1,
    }
}

fn hit(index: usize) -> WebSearchHit {
    WebSearchHit {
        url: format!("https://example.com/{index}"),
        title: format!("Title {index}"),
        site_name: "Example".into(),
        content: format!("Snippet {index}"),
    }
}

/// 假的账号：记下条数上限，给 12 条（服务端偶尔多给）。
fn serving() -> SearchOnce {
    Arc::new(|_query: String, _limit: Option<u32>| {
        async { Ok((0..12).map(hit).collect::<Vec<_>>()) }.boxed()
    })
}

fn refused(code: &'static str) -> SearchOnce {
    Arc::new(move |_query: String, _limit: Option<u32>| {
        async move { Err(RemoteError::new(code, "nope")) }.boxed()
    })
}

async fn tool_says(search_once: SearchOnce, query: &str) -> ftai_agent::registry::ToolResult {
    let tool = search_tool(SearchTool {
        search_once,
        max_results: 3,
        max_queries: 4,
        timeout: Duration::from_secs(5),
    });
    let exec = ToolExecution {
        root_call_id: None,
        token: "token".into(),
        call_id: "call".into(),
        name: "web_search".into(),
        arguments: json!({ "queries": [query] }).to_string(),
        agent: AgentRef {
            id: "s1".into(),
            cwd: None,
        },
        model: None,
    };
    tool.executor.execute(exec, PathBuf::from(".")).await
}

fn code_of(error: anyhow::Error) -> &'static str {
    error.downcast::<ApiError>().unwrap().code
}

#[tokio::test]
async fn the_service_and_the_tool_find_the_same_sources() {
    let once = serving();
    let service = SearchService(once.clone());
    let result = service
        .search(
            &caller(),
            WebSearchRequest {
                query: "rust".into(),
                max_results: Some(3),
            },
        )
        .await
        .unwrap();
    assert!(result.truncated);
    assert_eq!(
        result.sources,
        (0..3)
            .map(|index| WebSearchSource {
                url: format!("https://example.com/{index}"),
                title: Some(format!("Title {index}")),
                snippet: Some(format!("Snippet {index}")),
                published_at: None,
            })
            .collect::<Vec<_>>()
    );
    let told = tool_says(once, "rust").await;
    let text = serde_json::to_string(&told.content).unwrap();
    for source in &result.sources {
        assert!(text.contains(&source.url), "{text}");
    }
    assert!(!text.contains("https://example.com/3"), "{text}");
}

#[tokio::test]
async fn failures_keep_the_tools_codes() {
    // 没有登录：稳定的错误码，工具说的是同一个
    let signed_out = refused("ftai-account/signed-out");
    let request = || WebSearchRequest {
        query: "rust".into(),
        max_results: None,
    };
    let code = code_of(
        SearchService(signed_out.clone())
            .search(&caller(), request())
            .await
            .unwrap_err(),
    );
    assert_eq!(code, "WEB_PROVIDER_CREDENTIAL_MISSING");
    let told = tool_says(signed_out, "rust").await;
    assert_eq!(
        told.error.as_ref().map(|info| info.code.as_str()),
        Some(code)
    );

    let down = refused("ftai-account/unavailable");
    assert_eq!(
        code_of(
            SearchService(down)
                .search(&caller(), request())
                .await
                .unwrap_err()
        ),
        "WEB_PROVIDER_ERROR"
    );

    let empty = WebSearchRequest {
        query: "  ".into(),
        max_results: None,
    };
    assert_eq!(
        code_of(
            SearchService(serving())
                .search(&caller(), empty)
                .await
                .unwrap_err()
        ),
        "WEB_PROVIDER_ERROR"
    );
}
