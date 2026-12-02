//! 正文转给模型的文本（照 0.12 的 `tool-web` 的 fetch.ts；0.12 的用例不在仓库里，这里按它的源码补）：按 UTF-16 截断不切字符、
//! HTML 转 Markdown 时去掉不可见元素。

use ftai_plugin_web::markdown::html_to_markdown;
use ftai_plugin_web::policy::{utf16_len, utf16_prefix};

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
