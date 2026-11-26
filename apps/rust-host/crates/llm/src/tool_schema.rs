//! 发给模型的工具参数 schema。工具来自内置、TS 插件与用户的 MCP 服务器，写法各异；各家服务端只收顶层是 object 的
//! schema（Anthropic 明确拒收顶层的 oneOf、anyOf、allOf），有的还不收 `$schema` 一类的顶层键。规整只在构造
//! [`crate::ToolSpec`] 时做一次，三种协议发同一份，不各自裁剪。
//!
//! 只动顶层：类型定为 object，顶层的组合并成一个对象，只留各家都收的键；嵌套的部分原样保留。已经合规的 schema 原样
//! 不变（键序也不变），所以内置工具发出去的就是它注册的样子。执行工具时的参数校验仍按工具注册的原 schema。

use serde_json::{Map, Value, json};

/// 顶层保留的键（除 `type`）。`$defs`、`definitions` 是嵌套的 `$ref` 要用的。
const KEPT: [&str; 6] = [
    "description",
    "properties",
    "required",
    "additionalProperties",
    "$defs",
    "definitions",
];

pub(crate) fn normalize(schema: &Value) -> Value {
    let empty = Map::new();
    let schema = schema.as_object().unwrap_or(&empty);
    let mut out = Map::new();
    if !schema.contains_key("type") {
        out.insert("type".into(), "object".into());
    }
    for (key, value) in schema {
        if key == "type" {
            out.insert("type".into(), "object".into());
        } else if KEPT.contains(&key.as_str()) {
            out.insert(key.clone(), value.clone());
        }
    }
    // 顶层的组合并成一个对象：属性取各分支的并集（同名以先出现的为准）；必填在 allOf 里取各分支的全部，在 oneOf、anyOf
    // 里只取每个分支都要求的，否则任何一种写法都会缺字段
    for (key, every) in [("allOf", true), ("oneOf", false), ("anyOf", false)] {
        let branches: Vec<&Map<String, Value>> = schema
            .get(key)
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(Value::as_object)
            .collect();
        if branches.is_empty() {
            continue;
        }
        let properties = out
            .entry("properties")
            .or_insert_with(|| json!({}))
            .as_object_mut();
        if let Some(properties) = properties {
            for branch in &branches {
                for (name, property) in branch
                    .get("properties")
                    .and_then(Value::as_object)
                    .into_iter()
                    .flatten()
                {
                    properties
                        .entry(name.clone())
                        .or_insert_with(|| property.clone());
                }
            }
        }
        let required_of = |branch: &Map<String, Value>| -> Vec<String> {
            branch
                .get("required")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        };
        let mut required = required_of(branches[0]);
        for branch in &branches[1..] {
            let other = required_of(branch);
            if every {
                for name in other {
                    if !required.contains(&name) {
                        required.push(name);
                    }
                }
            } else {
                required.retain(|name| other.contains(name));
            }
        }
        if !required.is_empty() {
            let existing = out.entry("required").or_insert_with(|| json!([]));
            if let Some(existing) = existing.as_array_mut() {
                for name in required {
                    if !existing.iter().any(|item| item == &name) {
                        existing.push(name.into());
                    }
                }
            }
        }
    }
    if !out.contains_key("properties") {
        out.insert("properties".into(), json!({}));
    }
    Value::Object(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn conforming_schemas_are_unchanged() {
        let schema = json!({
            "type": "object",
            "additionalProperties": false,
            "properties": { "at": { "oneOf": [{ "type": "string" }, { "type": "object" }] } },
            "required": ["at"],
        });
        let normalized = normalize(&schema);
        assert_eq!(normalized, schema);
        // 键序也不变
        assert_eq!(normalized.to_string(), schema.to_string());
    }

    #[test]
    fn top_level_combinators_become_one_object() {
        let schema = json!({
            "$schema": "http://json-schema.org/draft-07/schema#",
            "title": "search",
            "anyOf": [
                { "type": "object", "properties": { "query": { "type": "string" }, "limit": { "type": "number" } }, "required": ["query", "limit"] },
                { "type": "object", "properties": { "url": { "type": "string" }, "limit": { "type": "integer" } }, "required": ["url", "limit"] },
            ],
        });
        assert_eq!(
            normalize(&schema),
            json!({
                "type": "object",
                "properties": { "query": { "type": "string" }, "limit": { "type": "number" }, "url": { "type": "string" } },
                "required": ["limit"],
            })
        );
        let all = json!({
            "type": "object",
            "properties": { "id": { "type": "string" } },
            "allOf": [
                { "properties": { "a": { "type": "string" } }, "required": ["a"] },
                { "properties": { "b": { "type": "string" } }, "required": ["b"] },
            ],
        });
        assert_eq!(
            normalize(&all),
            json!({
                "type": "object",
                "properties": { "id": { "type": "string" }, "a": { "type": "string" }, "b": { "type": "string" } },
                "required": ["a", "b"],
            })
        );
    }

    #[test]
    fn missing_or_other_types_become_an_empty_object() {
        assert_eq!(
            normalize(&json!({})),
            json!({ "type": "object", "properties": {} })
        );
        assert_eq!(
            normalize(&Value::Null),
            json!({ "type": "object", "properties": {} })
        );
        assert_eq!(
            normalize(&json!({ "type": "string" })),
            json!({ "type": "object", "properties": {} })
        );
    }
}
