//! 写进记忆前尽力去掉密钥，四条规则照旧版 `ftai_secrets::redact_secrets`（0.12 的 redact.ts 同）。记忆会在以后的每个对话里
//! 交给模型，也可能被同步或分享，不能留下令牌原文。只是兜底：提示词里同样要求模型不要保存机密。
//!
//! 单词边界按 ASCII 算（同 JS 正则的 `\b`），其余字符类同 JS 的 Unicode 语义。

use std::sync::LazyLock;

use regex::Regex;

const REDACTED: &str = "[REDACTED_SECRET]";

static RULES: LazyLock<[(Regex, String); 4]> = LazyLock::new(|| {
    let rule = |pattern: &str, replacement: String| (Regex::new(pattern).unwrap(), replacement);
    [
        rule(r"sk-[A-Za-z0-9]{20,}", REDACTED.to_owned()),
        rule(r"(?-u:\b)AKIA[0-9A-Z]{16}(?-u:\b)", REDACTED.to_owned()),
        rule(
            r"(?i)(?-u:\b)Bearer\s+[A-Za-z0-9._-]{16,}(?-u:\b)",
            format!("Bearer {REDACTED}"),
        ),
        rule(
            r#"(?i)(?-u:\b)(api[_-]?key|token|secret|password)(?-u:\b)(\s*[:=]\s*)(["']?)[^\s"']{8,}"#,
            format!("${{1}}${{2}}${{3}}{REDACTED}"),
        ),
    ]
});

/// 去掉文本里像密钥的部分，返回去掉之后的文本与有没有改动。
pub fn redact_secrets(input: &str) -> (String, bool) {
    let mut text = input.to_owned();
    for (pattern, replacement) in RULES.iter() {
        text = pattern
            .replace_all(&text, replacement.as_str())
            .into_owned();
    }
    let redacted = text != input;
    (text, redacted)
}
