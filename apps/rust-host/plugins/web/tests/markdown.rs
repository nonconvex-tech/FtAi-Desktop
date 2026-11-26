//! 正文转给模型的文本（照 0.12 的 `tool-web` 的 fetch.ts；0.12 的用例不在仓库里，这里按它的源码补）：输出头与不可信说明、
//! 截断提示与上限、不可见元素、嵌套过深不转、纯文本原样。

use ftai_plugin_web::fetch::Fetched;
use ftai_plugin_web::markdown::{
    EXTERNAL_WEB_CONTENT_NOTICE, exceeds_conversion_depth, format_fetch_output, html_to_markdown,
};
use ftai_plugin_web::policy::{BodyKind, utf16_len, utf16_prefix};

fn fetched(kind: BodyKind, content: &str, truncated: bool) -> Fetched {
    Fetched {
        url: "https://example.com/a".into(),
        status_code: 200,
        kind,
        content: content.into(),
        truncated,
    }
}

const FOOTER: &str =
    "\n\n(Content truncated. Fetch a more specific URL or section for the full text.)";

#[test]
fn text_passes_through_under_the_header_and_notice() {
    let (text, truncated) =
        format_fetch_output(&fetched(BodyKind::Text, "plain body", false), 200_000);
    assert_eq!(
        text,
        format!(
            "Fetched https://example.com/a (HTTP 200)\n\n{EXTERNAL_WEB_CONTENT_NOTICE}\n\nplain body"
        )
    );
    assert!(!truncated);
}

#[test]
fn provider_truncation_adds_the_footer() {
    let (text, truncated) = format_fetch_output(&fetched(BodyKind::Text, "cut", true), 200_000);
    assert!(text.ends_with(&format!("cut{FOOTER}")));
    assert!(truncated);
    assert_eq!(utf16_len(FOOTER), 78);
}

#[test]
fn the_whole_output_is_capped_with_the_footer_kept() {
    let body = "x".repeat(500);
    let (text, truncated) = format_fetch_output(&fetched(BodyKind::Text, &body, false), 300);
    assert!(truncated);
    assert_eq!(utf16_len(&text), 300);
    assert!(text.ends_with(FOOTER));
    // 上限比提示还短时只截断
    let (tiny, _) = format_fetch_output(&fetched(BodyKind::Text, &body, false), 20);
    assert_eq!(tiny, "Fetched https://exam");
}

#[test]
fn utf16_prefixes_never_split_a_character() {
    assert_eq!(utf16_prefix("a😀b", 2), "a");
    assert_eq!(utf16_prefix("a😀b", 3), "a😀");
    assert_eq!(utf16_len("中文😀"), 4);
}

#[test]
fn html_becomes_markdown_without_invisible_content() {
    let html = r#"<html><head><title>T</title><style>.a{}</style><script>alert(1)</script></head><body>
<h1>Title</h1>
<p>Visible <strong>bold</strong> and <a href="https://example.com/x">a link</a>.</p>
<div hidden>hidden attr</div>
<div aria-hidden="TRUE">aria hidden</div>
<div style="color: red; display: none !important">display none</div>
<span style="visibility:collapse">collapsed</span>
<input type="hidden" value="secret">
<noscript>noscript</noscript><template><p>template</p></template><iframe src="x"></iframe>
<ul><li>one</li><li>two</li></ul>
<pre><code class="language-rust">fn main() {}</code></pre>
</body></html>"#;
    let markdown = html_to_markdown(html).unwrap();
    for gone in [
        "alert",
        "hidden attr",
        "aria hidden",
        "display none",
        "collapsed",
        "secret",
        "noscript",
        "template",
        ".a{}",
    ] {
        assert!(!markdown.contains(gone), "{gone} in:\n{markdown}");
    }
    for kept in [
        "# Title",
        "**bold**",
        "[a link](https://example.com/x)",
        "-   one",
        "```",
        "fn main() {}",
    ] {
        assert!(markdown.contains(kept), "{kept} missing from:\n{markdown}");
    }
}

#[test]
fn tables_follow_gfm_with_0_12_cells() {
    let simple = html_to_markdown(
        "<table><thead><tr><th>A</th><th align=\"right\">B</th></tr></thead><tbody><tr><td>1</td><td>x|y</td></tr></tbody></table>",
    )
    .unwrap();
    assert_eq!(simple, "| A   | B   |\n| --- | ---: |\n| 1   | x\\|y |");
    // 没有表头行时补一行空表头；标题放在表格前面
    let headless = html_to_markdown(
        "<table><caption>Cap</caption><tr><td>1</td><td>2</td></tr><tr><td>3</td><td>4</td></tr></table>",
    )
    .unwrap();
    assert_eq!(
        headless,
        "Cap\n\n|     |     |\n| --- | --- |\n| 1   | 2   |\n| 3   | 4   |"
    );
    // 含列表的表格原样保留成 HTML
    let kept = html_to_markdown("<table><tr><td><ul><li>a</li></ul></td></tr></table>").unwrap();
    assert!(
        kept.starts_with("<div class=\"joplin-table-wrapper\"><table>"),
        "{kept}"
    );
    // 只有一个单元格的只留行
    let single = html_to_markdown("<table><tr><td>only</td></tr></table>").unwrap();
    assert_eq!(single, "| only |");
}

#[test]
fn inline_rules_follow_turndown_and_gfm() {
    assert_eq!(
        html_to_markdown("<p><em>a</em> <i> b </i> <del>c</del> <s>d</s></p>").unwrap(),
        "_a_ _b_ ~~c~~ ~~d~~"
    );
    assert_eq!(
        html_to_markdown("<p><a href=\"\">plain</a> <a href=\"/x\">link</a></p>").unwrap(),
        "plain [link](/x)"
    );
    assert_eq!(
        html_to_markdown(
            "<ul><li><input type=\"checkbox\" checked>done</li><li><input type=\"checkbox\">todo</li><li></li></ul>"
        )
        .unwrap(),
        "-   [x] done\n-   [ ] todo"
    );
    assert_eq!(
        html_to_markdown(
            "<div class=\"highlight highlight-source-rust\"><pre>fn a() {}</pre></div>"
        )
        .unwrap(),
        "```rust\nfn a() {}\n```"
    );
}

#[test]
fn deeply_nested_html_is_omitted_instead_of_converted() {
    let deep = "<div>".repeat(513);
    assert!(exceeds_conversion_depth(&deep));
    assert!(!exceeds_conversion_depth(&"<div>".repeat(512)));
    // 闭合了的、空元素与 script 里的不算
    assert!(!exceeds_conversion_depth(&"<div></div>".repeat(1000)));
    assert!(!exceeds_conversion_depth(&"<br><img src=x>".repeat(1000)));
    // 注释里只是不认结束标签，开始标签照样计数：残缺的输入宁可多算（同 0.12）
    assert!(exceeds_conversion_depth(&format!(
        "<!--{}-->",
        "<div>".repeat(1000)
    )));
    assert!(!exceeds_conversion_depth(&format!(
        "<script>{}</script>",
        "<div>".repeat(1000)
    )));
    let (text, _) = format_fetch_output(&fetched(BodyKind::Html, &deep, false), 200_000);
    assert!(text.ends_with("[HTML content omitted: unable to convert safely.]"));
}

/// 与 0.12 的 turndown 比对用：`FTAI_WEB_SAMPLES=<目录> cargo test -p ftai-plugin-web --test markdown -- --ignored`，
/// 把目录里每个 `*.html` 转成 `*.rs.md`（同 0.12 的处理：先截到 10 万字符，再按 20 万字符的上限排版）。
#[test]
#[ignore]
fn convert_samples() {
    let dir = std::path::PathBuf::from(std::env::var("FTAI_WEB_SAMPLES").unwrap());
    for entry in std::fs::read_dir(&dir).unwrap() {
        let path = entry.unwrap().path();
        if path.extension().is_none_or(|extension| extension != "html") {
            continue;
        }
        let html = std::fs::read_to_string(&path).unwrap();
        let content = utf16_prefix(&html, 100_000);
        let sample = Fetched {
            url: "https://sample.test/".into(),
            status_code: 200,
            kind: BodyKind::Html,
            content: content.into(),
            truncated: content.len() != html.len(),
        };
        let (text, _) = format_fetch_output(&sample, 200_000);
        std::fs::write(path.with_extension("rs.md"), text).unwrap();
    }
}
