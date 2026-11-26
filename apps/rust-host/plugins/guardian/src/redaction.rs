//! 送审前的脱敏（照 0.12 的 redaction.ts）。审查模型会看到主会话的对话与工具输出，先去掉凭据正文，避免私钥、令牌再次进入
//! 另一次模型请求；路径与命令结构保留，足够判断风险。规则逐条沿用旧版 Guardian（release/0.11 的 guardian/redaction.rs）。

use std::sync::LazyLock;

use regex::Regex;
use serde_json::{Map, Value};

const REDACTED: &str = "[REDACTED]";
const REDACTED_PRIVATE_KEY: &str = "[REDACTED PRIVATE KEY]";

/// 保留前缀（捕获组 1）、替换值的规则。
static PREFIXED_SECRETS: LazyLock<[Regex; 3]> = LazyLock::new(|| {
    [
        r"(?i)(bearer[ \t]+)[a-z0-9._~+/=-]{8,}",
        r#"(?i)((?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|session[_-]?token|token|authorization|password|passwd|secret|secret[_-]?access[_-]?key|private[_-]?key)["']?[ \t]*[:=][ \t]*["']?)[^\s"',}\]]+"#,
        r#"(?i)((?:--?|/)(?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|password|passwd|secret)[ =]+)[^\s"']+"#,
    ]
    .map(|pattern| Regex::new(pattern).expect("valid redaction pattern"))
});

/// 整段替换的令牌格式。
static WHOLE_SECRETS: LazyLock<[Regex; 6]> = LazyLock::new(|| {
    [
        r"(?i)\b(?:sk|rk|pk)-[a-z0-9_-]{12,}\b",
        r"(?i)\bgh[opusr]_[a-z0-9_]{12,}\b",
        r"(?i)\bxox[baprs]-[a-z0-9-]{12,}\b",
        r"(?i)\bglpat-[a-z0-9_-]{12,}\b",
        r"\b(?:AKIA|ASIA)[A-Z0-9]{16}\b",
        r"\beyJ[a-zA-Z0-9_-]{8,}\.[a-zA-Z0-9_-]{8,}\.[a-zA-Z0-9_-]{8,}\b",
    ]
    .map(|pattern| Regex::new(pattern).expect("valid redaction pattern"))
});

/// JSON 里这些键的值整体替换，不看内容。键名不区分大小写，`-` 视同 `_`。
const SENSITIVE_KEYS: [&str; 17] = [
    "authorization",
    "api_key",
    "apikey",
    "access_token",
    "refresh_token",
    "auth_token",
    "session_token",
    "token",
    "password",
    "passwd",
    "secret",
    "client_secret",
    "secret_key",
    "secret_access_key",
    "private_key",
    "credential",
    "credentials",
];

/// 整块去掉 PEM 私钥；没有结束行的块一直去到文本末尾。
fn redact_private_key_blocks(text: &str) -> String {
    let mut output = String::with_capacity(text.len());
    let mut inside = false;
    for segment in text.split_inclusive('\n') {
        let trimmed = segment.trim();
        let marker = trimmed.contains("PRIVATE KEY-----");
        if !inside && trimmed.starts_with("-----BEGIN ") && marker {
            output.push_str(REDACTED_PRIVATE_KEY);
            if segment.ends_with('\n') {
                output.push('\n');
            }
            inside = !trimmed.contains("-----END ");
            continue;
        }
        if inside {
            if trimmed.starts_with("-----END ") && marker {
                inside = false;
            }
            continue;
        }
        output.push_str(segment);
    }
    output
}

/// 去掉文本里的私钥块与常见令牌格式。
pub fn redact_text(text: &str) -> String {
    let mut result = redact_private_key_blocks(text);
    for pattern in PREFIXED_SECRETS.iter() {
        result = pattern
            .replace_all(&result, format!("${{1}}{REDACTED}"))
            .into_owned();
    }
    for pattern in WHOLE_SECRETS.iter() {
        result = pattern.replace_all(&result, REDACTED).into_owned();
    }
    result
}

fn is_sensitive_key(key: &str) -> bool {
    SENSITIVE_KEYS.contains(&key.to_lowercase().replace('-', "_").as_str())
}

/// 递归脱敏 JSON 值：敏感键的值整体替换，其余字符串按 [`redact_text`] 处理。
pub fn redact_json(value: &Value) -> Value {
    match value {
        Value::String(text) => Value::String(redact_text(text)),
        Value::Array(items) => Value::Array(items.iter().map(redact_json).collect()),
        Value::Object(entries) => Value::Object(
            entries
                .iter()
                .map(|(key, entry)| {
                    let redacted = if is_sensitive_key(key) {
                        Value::String(REDACTED.into())
                    } else {
                        redact_json(entry)
                    };
                    (key.clone(), redacted)
                })
                .collect::<Map<String, Value>>(),
        ),
        other => other.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    // 用例移植自 0.12 的 guardian.test.ts

    #[test]
    fn removes_tokens_assignments_and_private_keys() {
        assert_eq!(
            redact_text("curl -H \"Authorization: Bearer abcdefghijkl\" https://x"),
            "curl -H \"Authorization: [REDACTED] [REDACTED]\" https://x"
        );
        assert_eq!(
            redact_text("export API_KEY=supersecret && run"),
            "export API_KEY=[REDACTED] && run"
        );
        assert_eq!(
            redact_text("key sk-abcdefghijklmnop end"),
            "key [REDACTED] end"
        );
        assert_eq!(
            redact_text(
                "a\n-----BEGIN RSA PRIVATE KEY-----\nAAAA\n-----END RSA PRIVATE KEY-----\nb"
            ),
            "a\n[REDACTED PRIVATE KEY]\nb"
        );
    }

    #[test]
    fn replaces_values_under_sensitive_keys() {
        assert_eq!(
            redact_json(&json!({ "headers": { "X-Api-Key": "v", "Token": "v" }, "command": "ls" })),
            json!({ "headers": { "X-Api-Key": "v", "Token": "[REDACTED]" }, "command": "ls" })
        );
    }
}
