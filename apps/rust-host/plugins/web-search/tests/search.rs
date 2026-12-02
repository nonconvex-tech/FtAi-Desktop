//! 搜索：provider 的结果映射、条数上限与截断（由 0.12 的 `provider.test.ts` 翻译）。

use std::sync::{Arc, Mutex};

use ftai_plugin_ftai_account::ftai_api::WebSearchHit;
use ftai_plugin_web_search::search::{
    MAX_SNIPPET_CHARS, SearchOnce, WebSource, search, to_sources,
};
use ftai_remote::RemoteError;
use futures::FutureExt;

fn hit(title: &str, site_name: &str, url: &str, content: &str) -> WebSearchHit {
    WebSearchHit {
        title: title.into(),
        site_name: site_name.into(),
        url: url.into(),
        content: content.into(),
    }
}

fn source(url: &str, title: Option<&str>, snippet: Option<&str>) -> WebSource {
    WebSource {
        url: url.into(),
        title: title.map(str::to_owned),
        snippet: snippet.map(str::to_owned),
        published_at: None,
    }
}

/// 记下每次查询与条数，按 `answer` 作答。
fn recording(
    answer: impl Fn(&str) -> Result<Vec<WebSearchHit>, RemoteError> + Send + Sync + 'static,
) -> (SearchOnce, Arc<Mutex<Vec<(String, Option<u32>)>>>) {
    let calls: Arc<Mutex<Vec<(String, Option<u32>)>>> = Arc::default();
    let seen = calls.clone();
    let answer = Arc::new(answer);
    let search_once: SearchOnce = Arc::new(move |query: String, limit| {
        seen.lock().unwrap().push((query.clone(), limit));
        let answer = answer.clone();
        async move { answer(&query) }.boxed()
    });
    (search_once, calls)
}

// ── provider ─────────────────────────────────────────────────────────────────

#[test]
fn sources_take_title_and_snippet_fall_back_to_the_site_name_and_skip_missing_urls() {
    let long = "字".repeat(MAX_SNIPPET_CHARS + 20);
    assert_eq!(
        to_sources(&[
            hit(" 标题 ", "", "https://a.example", " 摘要 "),
            hit("", "站点", "https://b.example", ""),
            hit("", "", " ", ""),
            hit("", "", "https://c.example", &long),
        ]),
        [
            source("https://a.example", Some("标题"), Some("摘要")),
            source("https://b.example", Some("站点"), None),
            source(
                "https://c.example",
                None,
                Some(&format!("{}…", "字".repeat(MAX_SNIPPET_CHARS)))
            ),
        ]
    );
}

#[tokio::test]
async fn limits_are_clamped_to_1_through_10_and_omitted_when_not_given() {
    let (search_once, calls) = recording(|_| Ok(vec![hit("A", "", "https://a.example", "")]));
    search(&search_once, " q ", Some(50)).await.unwrap();
    search(&search_once, "q", Some(0)).await.unwrap();
    search(&search_once, "q", None).await.unwrap();
    assert_eq!(
        *calls.lock().unwrap(),
        [
            ("q".into(), Some(10)),
            ("q".into(), Some(1)),
            ("q".into(), None)
        ]
    );
    assert_eq!(
        search(&search_once, " ", None).await.unwrap_err().code,
        "WEB_PROVIDER_ERROR"
    );
}

#[tokio::test]
async fn the_service_cap_truncates_over_returned_sources() {
    let (search_once, _) = recording(|_| {
        Ok((0..5)
            .map(|index| hit("", "", &format!("https://{index}.example"), ""))
            .collect())
    });
    let result = search(&search_once, "q", Some(3)).await.unwrap();
    assert_eq!((result.sources.len(), result.truncated), (3, true));
}
