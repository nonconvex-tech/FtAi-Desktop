//! 把工具的 JSON Schema 渲染成紧凑的 TypeScript 声明（借鉴 Codex `code-mode-protocol`）。
//!
//! 用于在系统提示词与 `ALL_TOOLS` 元数据里向模型提供精准的 `tools.<name>(args: ...)` 签名，
//! 严格限制 `$ref` 展开次数与总字节预算，防止复杂或自递归 schema 撑爆上下文。

use std::collections::{BTreeMap, BTreeSet};

use ftai_ext::ToolSchema;
use serde_json::Value;

/// 单个工具入参 TS 签名的默认字节预算。
pub const DEFAULT_INPUT_SCHEMA_MAX_BYTES: usize = 4_096;
/// 系统提示词中 `declare const tools` 聚合块的总字节预算。
pub const MAX_PROMPT_DECLARATIONS_BYTES: usize = 16_000;
/// 单个 `$ref` 路径允许的局部展开深度。
const MAX_LOCAL_REF_DEPTH: usize = 2;
/// 单个 schema 内允许的总 `$ref` 展开次数。
const MAX_TOTAL_LOCAL_REF_EXPANSIONS: usize = 24;
/// 渲染期间的中间工作量预算倍数。
const RENDER_WORK_MULTIPLIER: usize = 4;

/// 把任意工具名（含 `-` / `.` / `:` 等字符的 MCP 工具名）归一化成合法的 JS 标识符（与 Codex 规则一致）。
pub fn normalize_code_mode_identifier(tool_name: &str) -> String {
    let mut identifier = String::with_capacity(tool_name.len());
    for (index, ch) in tool_name.chars().enumerate() {
        let valid = if index == 0 {
            ch == '_' || ch == '$' || ch.is_ascii_alphabetic()
        } else {
            ch == '_' || ch == '$' || ch.is_ascii_alphanumeric()
        };
        if valid {
            identifier.push(ch);
        } else {
            identifier.push('_');
        }
    }
    if identifier.is_empty() {
        "_".to_owned()
    } else {
        identifier
    }
}

/// 把工具的 JSON Schema 渲染为单行或紧凑的 TypeScript 类型表达式；超出预算时回退为 `unknown`。
pub fn render_json_schema_to_typescript(schema: &Value, max_bytes: usize) -> String {
    let mut renderer = SchemaRenderer::new(schema, max_bytes);
    let rendered = renderer.render(schema);
    if renderer.budget_exhausted || rendered.len() > max_bytes {
        "unknown".to_owned()
    } else {
        rendered
    }
}

/// 渲染单个工具在 `tools` 对象上的 TypeScript 方法签名，例如：
/// `read(args: { file_path: string; limit?: number; offset?: number }): Promise<ToolCallResult>;`
pub fn render_tool_signature(schema: &ToolSchema) -> String {
    let ident = normalize_code_mode_identifier(&schema.name);
    let input_type =
        render_json_schema_to_typescript(&schema.parameters, DEFAULT_INPUT_SCHEMA_MAX_BYTES);
    let optional = schema_allows_empty_object(&schema.parameters);
    let arg_decl = if optional {
        format!("args?: {input_type}")
    } else {
        format!("args: {input_type}")
    };
    format!("{ident}({arg_decl}): Promise<ToolCallResult>;")
}

/// 把一组可见工具渲染成系统提示词里的 `declare const tools` 块；超预算的工具省略并提示查询 `ALL_TOOLS`。
pub fn render_tools_declaration_block(schemas: &[ToolSchema], max_bytes: usize) -> String {
    if schemas.is_empty() {
        return String::new();
    }
    let header = "```ts\ntype ToolCallResult = { ok: boolean; isError: boolean; text: string; json?: unknown; content: Array<{ type: \"text\"; text: string } | { type: \"image\"; attachment: { attachmentId: string; mediaType: string; width: number; height: number; bytes: number; name?: string } }>; error?: unknown; meta?: unknown };\ndeclare const tools: {\n";
    let footer = "};\n```";
    let omitted_note =
        "\n// Additional tools omitted for brevity; inspect `ALL_TOOLS` for full signatures.";

    let mut body = String::new();
    let mut omitted = 0usize;
    let budget = max_bytes.saturating_sub(header.len() + footer.len() + omitted_note.len());

    let mut seen_idents = BTreeSet::new();
    for schema in schemas {
        let ident = normalize_code_mode_identifier(&schema.name);
        if !seen_idents.insert(ident) {
            continue;
        }
        let line = format!("  {}\n", render_tool_signature(schema));
        if body.len() + line.len() > budget {
            omitted += 1;
            continue;
        }
        body.push_str(&line);
    }

    if body.is_empty() {
        return String::new();
    }

    let mut out =
        String::with_capacity(header.len() + body.len() + footer.len() + omitted_note.len());
    out.push_str(header);
    out.push_str(&body);
    out.push_str(footer);
    if omitted > 0 {
        out.push_str(omitted_note);
    }
    out
}

fn schema_allows_empty_object(schema: &Value) -> bool {
    let Some(obj) = schema.as_object() else {
        return true;
    };
    match obj.get("required").and_then(Value::as_array) {
        Some(required) => required.is_empty(),
        None => true,
    }
}

struct SchemaRenderer<'a> {
    root: &'a Value,
    active_refs: BTreeMap<String, usize>,
    remaining_ref_expansions: usize,
    remaining_work_bytes: usize,
    budget_exhausted: bool,
}

impl<'a> SchemaRenderer<'a> {
    fn new(root: &'a Value, max_bytes: usize) -> Self {
        Self {
            root,
            active_refs: BTreeMap::new(),
            remaining_ref_expansions: MAX_TOTAL_LOCAL_REF_EXPANSIONS,
            remaining_work_bytes: max_bytes.saturating_mul(RENDER_WORK_MULTIPLIER).max(256),
            budget_exhausted: false,
        }
    }

    fn charge(&mut self, bytes: usize) -> bool {
        if self.budget_exhausted || bytes > self.remaining_work_bytes {
            self.budget_exhausted = true;
            return false;
        }
        self.remaining_work_bytes -= bytes;
        true
    }

    fn render(&mut self, schema: &Value) -> String {
        if self.budget_exhausted {
            return "unknown".to_owned();
        }
        match schema {
            Value::Bool(true) => "unknown".to_owned(),
            Value::Bool(false) => "never".to_owned(),
            Value::Object(map) => self.render_object(map),
            _ => "unknown".to_owned(),
        }
    }

    fn render_object(&mut self, map: &serde_json::Map<String, Value>) -> String {
        if let Some(ref_str) = map.get("$ref").and_then(Value::as_str) {
            return self.render_ref(ref_str);
        }

        if let Some(const_val) = map.get("const") {
            let lit = render_literal(const_val);
            let _ = self.charge(lit.len());
            return lit;
        }

        if let Some(enum_vals) = map.get("enum").and_then(Value::as_array)
            && !enum_vals.is_empty()
        {
            let mut parts = Vec::with_capacity(enum_vals.len());
            for item in enum_vals {
                let lit = render_literal(item);
                if !self.charge(lit.len() + 3) {
                    return "unknown".to_owned();
                }
                parts.push(lit);
            }
            return parts.join(" | ");
        }

        if let Some(variants) = map
            .get("anyOf")
            .or_else(|| map.get("oneOf"))
            .and_then(Value::as_array)
            && !variants.is_empty()
        {
            return self.render_union(variants);
        }

        if let Some(branches) = map.get("allOf").and_then(Value::as_array)
            && !branches.is_empty()
        {
            let mut parts = Vec::with_capacity(branches.len());
            for branch in branches {
                let rendered = self.render(branch);
                if self.budget_exhausted {
                    return "unknown".to_owned();
                }
                if rendered != "unknown" {
                    let wrapped = if rendered.contains(" | ") {
                        format!("({rendered})")
                    } else {
                        rendered
                    };
                    if !self.charge(wrapped.len() + 3) {
                        return "unknown".to_owned();
                    }
                    parts.push(wrapped);
                }
            }
            return if parts.is_empty() {
                "unknown".to_owned()
            } else {
                parts.join(" & ")
            };
        }

        if let Some(type_val) = map.get("type") {
            match type_val {
                Value::String(ty) => return self.render_typed(ty.as_str(), map),
                Value::Array(types) if !types.is_empty() => {
                    let mut parts = Vec::with_capacity(types.len());
                    for ty in types {
                        if let Some(name) = ty.as_str() {
                            let part = self.render_typed(name, map);
                            if !self.charge(part.len() + 3) {
                                return "unknown".to_owned();
                            }
                            if !parts.contains(&part) {
                                parts.push(part);
                            }
                        }
                    }
                    return if parts.is_empty() {
                        "unknown".to_owned()
                    } else {
                        parts.join(" | ")
                    };
                }
                _ => {}
            }
        }

        if map.contains_key("properties") || map.contains_key("additionalProperties") {
            return self.render_object_type(map);
        }
        if map.contains_key("items") {
            return self.render_array_type(map);
        }
        "unknown".to_owned()
    }

    fn render_ref(&mut self, ref_str: &str) -> String {
        let Some(pointer) = ref_str.strip_prefix('#') else {
            return "unknown".to_owned();
        };
        let depth = self.active_refs.get(ref_str).copied().unwrap_or(0);
        if depth >= MAX_LOCAL_REF_DEPTH || self.remaining_ref_expansions == 0 {
            return "unknown".to_owned();
        }
        let target = if pointer.is_empty() {
            Some(self.root)
        } else {
            self.root.pointer(pointer)
        };
        let Some(target) = target else {
            return "unknown".to_owned();
        };
        self.remaining_ref_expansions -= 1;
        self.active_refs.insert(ref_str.to_owned(), depth + 1);
        let rendered = self.render(target);
        if depth == 0 {
            self.active_refs.remove(ref_str);
        } else {
            self.active_refs.insert(ref_str.to_owned(), depth);
        }
        rendered
    }

    fn render_union(&mut self, variants: &[Value]) -> String {
        let mut parts = Vec::with_capacity(variants.len());
        for variant in variants {
            let rendered = self.render(variant);
            if self.budget_exhausted {
                return "unknown".to_owned();
            }
            if !self.charge(rendered.len() + 3) {
                return "unknown".to_owned();
            }
            if !parts.contains(&rendered) {
                parts.push(rendered);
            }
        }
        if parts.is_empty() {
            "unknown".to_owned()
        } else {
            parts.join(" | ")
        }
    }

    fn render_typed(&mut self, ty: &str, map: &serde_json::Map<String, Value>) -> String {
        match ty {
            "string" => "string".to_owned(),
            "number" | "integer" => "number".to_owned(),
            "boolean" => "boolean".to_owned(),
            "null" => "null".to_owned(),
            "array" => self.render_array_type(map),
            "object" => self.render_object_type(map),
            _ => "unknown".to_owned(),
        }
    }

    fn render_array_type(&mut self, map: &serde_json::Map<String, Value>) -> String {
        let item_type = match map.get("items") {
            Some(items) => self.render(items),
            None => "unknown".to_owned(),
        };
        if self.budget_exhausted {
            return "unknown".to_owned();
        }
        let out = if item_type.contains(" | ") || item_type.contains(" & ") {
            format!("Array<{item_type}>")
        } else {
            format!("{item_type}[]")
        };
        if !self.charge(out.len()) {
            return "unknown".to_owned();
        }
        out
    }

    fn render_object_type(&mut self, map: &serde_json::Map<String, Value>) -> String {
        let required: BTreeSet<&str> = map
            .get("required")
            .and_then(Value::as_array)
            .map(|items| items.iter().filter_map(Value::as_str).collect())
            .unwrap_or_default();

        let props = map.get("properties").and_then(Value::as_object);
        let mut fields = Vec::new();
        if let Some(props) = props {
            let mut sorted: Vec<(&String, &Value)> = props.iter().collect();
            sorted.sort_by(|a, b| a.0.cmp(b.0));
            for (name, prop_schema) in sorted {
                let prop_type = self.render(prop_schema);
                if self.budget_exhausted {
                    return "unknown".to_owned();
                }
                let opt = if required.contains(name.as_str()) {
                    ""
                } else {
                    "?"
                };
                let key = format_property_name(name);
                let field = format!("{key}{opt}: {prop_type}");
                if !self.charge(field.len() + 2) {
                    return "unknown".to_owned();
                }
                fields.push(field);
            }
        }

        if let Some(addl) = map.get("additionalProperties") {
            match addl {
                Value::Bool(true) if fields.is_empty() => {
                    return "Record<string, unknown>".to_owned();
                }
                Value::Bool(true) => {
                    let index_sig = "[key: string]: unknown";
                    if !self.charge(index_sig.len() + 2) {
                        return "unknown".to_owned();
                    }
                    fields.push(index_sig.to_owned());
                }
                Value::Object(_) => {
                    let val_type = self.render(addl);
                    if self.budget_exhausted {
                        return "unknown".to_owned();
                    }
                    if fields.is_empty() {
                        let rec = format!("Record<string, {val_type}>");
                        let _ = self.charge(rec.len());
                        return rec;
                    }
                    let index_sig = format!("[key: string]: {val_type}");
                    if !self.charge(index_sig.len() + 2) {
                        return "unknown".to_owned();
                    }
                    fields.push(index_sig);
                }
                _ => {}
            }
        }

        if fields.is_empty() {
            return "Record<string, unknown>".to_owned();
        }
        let out = format!("{{ {} }}", fields.join("; "));
        if !self.charge(4) {
            return "unknown".to_owned();
        }
        out
    }
}

fn format_property_name(name: &str) -> String {
    let is_ident = !name.is_empty()
        && name.chars().enumerate().all(|(idx, ch)| {
            if idx == 0 {
                ch == '_' || ch == '$' || ch.is_ascii_alphabetic()
            } else {
                ch == '_' || ch == '$' || ch.is_ascii_alphanumeric()
            }
        });
    if is_ident {
        name.to_owned()
    } else {
        serde_json::to_string(name).unwrap_or_else(|_| format!("\"{name}\""))
    }
}

fn render_literal(value: &Value) -> String {
    match value {
        Value::Null => "null".to_owned(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        Value::String(_) => serde_json::to_string(value).unwrap_or_else(|_| "string".to_owned()),
        Value::Array(_) => "unknown[]".to_owned(),
        Value::Object(_) => "Record<string, unknown>".to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn normalizes_tool_identifiers() {
        assert_eq!(normalize_code_mode_identifier("read"), "read");
        assert_eq!(
            normalize_code_mode_identifier("mcp__fin-data__get.quote"),
            "mcp__fin_data__get_quote"
        );
        assert_eq!(normalize_code_mode_identifier("123tool"), "_23tool");
        assert_eq!(normalize_code_mode_identifier(""), "_");
    }

    #[test]
    fn renders_object_enum_array_and_union_schemas() {
        let schema = json!({
            "type": "object",
            "properties": {
                "file_path": { "type": "string" },
                "offset": { "type": "integer" },
                "mode": { "enum": ["fast", "full"] },
                "tags": { "type": "array", "items": { "type": "string" } },
                "extra": { "anyOf": [{ "type": "string" }, { "type": "null" }] }
            },
            "required": ["file_path"]
        });
        let rendered = render_json_schema_to_typescript(&schema, DEFAULT_INPUT_SCHEMA_MAX_BYTES);
        assert_eq!(
            rendered,
            "{ extra?: string | null; file_path: string; mode?: \"fast\" | \"full\"; offset?: number; tags?: string[] }"
        );
    }

    #[test]
    fn bounds_recursive_ref_and_oversized_schemas() {
        let recursive = json!({
            "$defs": {
                "Node": {
                    "type": "object",
                    "properties": {
                        "name": { "type": "string" },
                        "next": { "$ref": "#/$defs/Node" }
                    },
                    "required": ["name"]
                }
            },
            "$ref": "#/$defs/Node"
        });
        let rendered = render_json_schema_to_typescript(&recursive, DEFAULT_INPUT_SCHEMA_MAX_BYTES);
        assert!(rendered.contains("name: string"));
        assert!(rendered.contains("next?:"));
        assert!(rendered.contains("unknown"));

        // 预算过小时安全回退到 unknown
        let fallback = render_json_schema_to_typescript(&recursive, 8);
        assert_eq!(fallback, "unknown");
    }

    #[test]
    fn renders_declaration_block_with_budget() {
        let schemas = vec![
            ToolSchema {
                name: "read".into(),
                description: "Read file".into(),
                parameters: json!({
                    "type": "object",
                    "properties": { "file_path": { "type": "string" } },
                    "required": ["file_path"]
                }),
            },
            ToolSchema {
                name: "my-tool".into(),
                description: "Custom".into(),
                parameters: json!({ "type": "object", "properties": {} }),
            },
        ];
        let block = render_tools_declaration_block(&schemas, MAX_PROMPT_DECLARATIONS_BYTES);
        assert!(block.contains("read(args: { file_path: string }): Promise<ToolCallResult>;"));
        assert!(
            block.contains("my_tool(args?: Record<string, unknown>): Promise<ToolCallResult>;")
        );
    }
}
