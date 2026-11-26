//! 工具参数的解析与校验，同 0.12：参数原文按 `agent-loop` 的 parseArguments 解析（空串是 `{}`，不是合法 JSON 时
//! 原样当字符串，于是报「必须是对象」），再按工具声明的参数 schema 逐条列出违规（`tools` 的 validateJsonSchemaValue，
//! defineTool 在执行前调用）。违规的顺序与措辞照搬，模型在失败结果里看到的文本因此一致。
//!
//! 只认 0.12 支持的 schema 子集：type、oneOf、properties、required、additionalProperties、items、enum、const。

use serde_json::Value;

/// JS 的空白（`String.prototype.trim` 去掉的、正则 `\s` 匹配的）：比 Rust 的多 BOM（U+FEFF），少 U+0085。
pub(crate) fn is_js_whitespace(c: char) -> bool {
    (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}'
}

/// JS 的 `String.prototype.trim`（0.12 规整模型给的文本用它）。
pub(crate) fn js_trim(text: &str) -> &str {
    text.trim_matches(is_js_whitespace)
}

/// 模型给的参数原文。
pub fn parse(raw: &str) -> Value {
    if raw.is_empty() {
        return Value::Object(Default::default());
    }
    serde_json::from_str(raw).unwrap_or_else(|_| Value::String(raw.to_owned()))
}

/// 参数相对 schema 的违规，按 0.12 的遍历顺序；空表示合法。
pub fn violations(schema: &Value, value: &Value) -> Vec<String> {
    let mut out = Vec::new();
    check(schema, value, "", &mut out);
    out
}

/// 违规里显示的路径：根是 `arguments`。
fn shown(path: &str) -> &str {
    if path.is_empty() { "arguments" } else { path }
}

fn property_path(path: &str, key: &str) -> String {
    if path.is_empty() {
        key.to_owned()
    } else {
        format!("{path}.{key}")
    }
}

/// JS 的严格相等：数值按数值比（`1` 与 `1.0` 相等），其余按 JSON 值比。
fn same(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(a), Value::Number(b)) => a.as_f64() == b.as_f64(),
        _ => a == b,
    }
}

fn check_scalar(node: &Value, value: &Value, path: &str, out: &mut Vec<String>) {
    if let Some(allowed) = node.get("enum").and_then(Value::as_array) {
        if !allowed.iter().any(|item| same(item, value)) {
            out.push(format!(
                "\"{}\" must be one of {}",
                shown(path),
                Value::Array(allowed.clone())
            ));
            return;
        }
    }
    if let Some(constant) = node.get("const") {
        if !same(constant, value) {
            out.push(format!("\"{}\" must be {constant}", shown(path)));
        }
    }
}

fn is_integer(value: &Value) -> bool {
    match value {
        Value::Number(number) => {
            number.is_i64() || number.is_u64() || number.as_f64().is_some_and(|n| n.fract() == 0.0)
        }
        _ => false,
    }
}

fn check(node: &Value, value: &Value, path: &str, out: &mut Vec<String>) {
    if let Some(branches) = node.get("oneOf").and_then(Value::as_array) {
        let matched = branches
            .iter()
            .filter(|branch| {
                let mut violations = Vec::new();
                check(branch, value, path, &mut violations);
                violations.is_empty()
            })
            .count();
        if matched != 1 {
            out.push(format!(
                "\"{}\" must match exactly one oneOf branch (matched {matched})",
                shown(path)
            ));
        }
        return;
    }
    let Some(kind) = node.get("type").and_then(Value::as_str) else {
        return;
    };
    let mistyped = |what: &str| format!("\"{}\" must be {what}", shown(path));
    match kind {
        "object" => {
            let Some(object) = value.as_object() else {
                return out.push(mistyped("an object"));
            };
            let empty = serde_json::Map::new();
            let properties = node
                .get("properties")
                .and_then(Value::as_object)
                .unwrap_or(&empty);
            for key in node
                .get("required")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
            {
                if !object.contains_key(key) {
                    out.push(format!(
                        "missing required property \"{}\"",
                        property_path(path, key)
                    ));
                }
            }
            for (key, child) in properties {
                if let Some(entry) = object.get(key) {
                    check(child, entry, &property_path(path, key), out);
                }
            }
            if node.get("additionalProperties") == Some(&Value::Bool(false)) {
                for key in object.keys().filter(|key| !properties.contains_key(*key)) {
                    out.push(format!(
                        "\"{}\" is not a declared property (additionalProperties: false)",
                        property_path(path, key)
                    ));
                }
            }
        }
        "array" => {
            let Some(items) = value.as_array() else {
                return out.push(mistyped("an array"));
            };
            if let Some(schema) = node.get("items") {
                for (index, item) in items.iter().enumerate() {
                    check(schema, item, &format!("{path}[{index}]"), out);
                }
            }
        }
        "string" if !value.is_string() => out.push(mistyped("a string")),
        "number" if !value.is_number() => out.push(mistyped("a number")),
        "integer" if !is_integer(value) => out.push(mistyped("an integer")),
        "boolean" if !value.is_boolean() => out.push(mistyped("a boolean")),
        "null" if !value.is_null() => out.push(mistyped("null")),
        _ => check_scalar(node, value, path, out),
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    /// 期望值由 0.12 的 `tools` 的 validateArgs 对同一 schema 与参数算出。
    #[test]
    fn violations_follow_0_12_order_and_wording() {
        let schema = json!({
            "type": "object",
            "properties": {
                "questions": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "additionalProperties": true,
                        "properties": {
                            "id": { "type": "string" },
                            "question": { "type": "string" },
                            "options": {
                                "type": "array",
                                "items": {
                                    "type": "object",
                                    "properties": { "label": { "type": "string" } },
                                    "required": ["label"]
                                }
                            },
                            "multi_select": { "type": "boolean" }
                        },
                        "required": ["id", "question"]
                    }
                },
                "mode": { "type": "string", "enum": ["a", "b"] },
                "count": { "type": "integer" }
            },
            "required": ["questions"],
            "additionalProperties": false
        });
        assert_eq!(
            violations(&schema, &parse("")),
            ["missing required property \"questions\""]
        );
        assert_eq!(
            violations(&schema, &parse("not json")),
            ["\"arguments\" must be an object"]
        );
        assert_eq!(
            violations(
                &schema,
                &json!({
                    "extra": 1,
                    "questions": [
                        { "id": 1, "options": [{}], "multi_select": "yes" },
                        "q"
                    ],
                    "mode": "c",
                    "count": 2.5
                })
            ),
            [
                "missing required property \"questions[0].question\"",
                "\"questions[0].id\" must be a string",
                "missing required property \"questions[0].options[0].label\"",
                "\"questions[0].multi_select\" must be a boolean",
                "\"questions[1]\" must be an object",
                "\"mode\" must be one of [\"a\",\"b\"]",
                "\"count\" must be an integer",
                "\"extra\" is not a declared property (additionalProperties: false)",
            ]
        );
        assert!(violations(&schema, &json!({ "questions": [], "count": 3.0 })).is_empty());
    }
}
