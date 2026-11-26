//! 读一个 Skill 目录：SKILL.md 的 frontmatter 与正文，以及可选的 `agents/ftai.yaml`（照 0.12 的 parse.ts）。
//!
//! frontmatter 的调用字段（`disable-model-invocation`、`user-invocable`）照 0.12 的 `skill-filesystem`；下面几条照旧版
//! `core-skills/src/loader.rs`，因为 `$FTAI_HOME/skills` 新旧版共用，旧版能读的这里也要能读：
//! - `name` 没写时取目录名；名字、描述里的换行与连续空白折成一个空格；
//! - 第三方 Skill 常把带冒号的句子不加引号写进描述（`description: Use when: …`），YAML 报错时按行补上引号再读一次；
//! - `agents/ftai.yaml` 的显示名、短描述与 `policy.allow_implicit_invocation`，写错时忽略（不影响 Skill 本身）。
//!
//! 名字必须是 0.12 的小写 kebab-case（用户以 `/<name>` 调用），且不超过 64 个字符（旧版上限）。
//! YAML 报错的说明是这里的解析器给的，与 0.12 的 `yaml` 包措辞不同（只作技术说明原样显示）。

use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use serde_json::{Map, Value};

use crate::types::{Invocation, SkillIssueCode};

pub const SKILL_DOCUMENT: &str = "SKILL.md";
/// 名字与显示名的上限（同旧版）。
pub const MAX_NAME_LENGTH: usize = 64;
const MAX_SHORT_DESCRIPTION_LENGTH: usize = 1024;

/// 读不出 Skill：代码与列表里的问题同一套，`detail` 是技术说明。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SkillParseError {
    pub code: SkillIssueCode,
    pub detail: Option<String>,
}

impl SkillParseError {
    fn new(code: SkillIssueCode, detail: Option<String>) -> SkillParseError {
        SkillParseError { code, detail }
    }
}

impl std::fmt::Display for SkillParseError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match &self.detail {
            None => formatter.write_str(self.code.as_str()),
            Some(detail) => write!(formatter, "{}: {detail}", self.code.as_str()),
        }
    }
}

impl std::error::Error for SkillParseError {}

/// SKILL.md 本身的内容。
#[derive(Debug, Clone, PartialEq)]
pub struct SkillDocument {
    pub name: String,
    pub description: String,
    pub when_to_use: Option<String>,
    pub short_description: Option<String>,
    pub invocation: Invocation,
    pub metadata: Option<Map<String, Value>>,
    /// 去掉 frontmatter 的正文。
    pub content: String,
}

/// 一个读出来的 Skill。
#[derive(Debug, Clone, PartialEq)]
pub struct LoadedSkill {
    pub document: SkillDocument,
    /// SKILL.md 的真实路径。
    pub path: PathBuf,
    /// SKILL.md 所在的真实目录（脚本、参考资料相对它）。
    pub directory: PathBuf,
    pub display_name: Option<String>,
}

/// 0.12 的 Skill 名字：小写 kebab-case。
pub fn is_skill_name(name: &str) -> bool {
    !name.is_empty()
        && name.split('-').all(|part| {
            !part.is_empty()
                && part
                    .bytes()
                    .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
        })
}

/// 不存在：目录里没有 SKILL.md 就不是 Skill，不算问题。
pub fn is_absent(error: &std::io::Error) -> bool {
    matches!(error.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory)
}

/// 折掉换行与连续空白（同旧版 `sanitize_single_line`）。
pub fn single_line(value: &str) -> String {
    value.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// JS 字符串的长度（UTF-16 码元），0.12 的上限按它算。
fn js_length(value: &str) -> usize {
    value.encode_utf16().count()
}

/// 同 JS 的 `String(value)`，只用于把写错类型的名字原样写进问题。
fn js_string(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Array(items) => items.iter().map(js_string).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".into(),
        other => other.to_string(),
    }
}

/// 首行 `---` 到下一行 `---` 之间的 YAML；两行比较时忽略首尾空白（同旧版）。
fn split_frontmatter(raw: &str) -> Option<(String, String)> {
    let lines: Vec<&str> = raw
        .split('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line))
        .collect();
    if lines.first()?.trim() != "---" {
        return None;
    }
    let closing = lines
        .iter()
        .enumerate()
        .skip(1)
        .find(|(_, line)| line.trim() == "---")?
        .0;
    Some((
        lines[1..closing].join("\n"),
        lines[closing + 1..].join("\n"),
    ))
}

/// YAML 的值换成 JSON：映射的键按 JS 的写法转成字符串，其余标量照原样。
fn yaml_to_json(value: serde_yaml_ng::Value) -> Value {
    use serde_yaml_ng::Value as Yaml;
    match value {
        Yaml::Null => Value::Null,
        Yaml::Bool(value) => Value::Bool(value),
        Yaml::Number(number) => serde_json::to_value(&number).unwrap_or(Value::Null),
        Yaml::String(text) => Value::String(text),
        Yaml::Sequence(items) => Value::Array(items.into_iter().map(yaml_to_json).collect()),
        Yaml::Mapping(mapping) => Value::Object(
            mapping
                .into_iter()
                .map(|(key, value)| (js_string(&yaml_to_json(key)), yaml_to_json(value)))
                .collect(),
        ),
        Yaml::Tagged(tagged) => yaml_to_json(tagged.value),
    }
}

/// 解析一段 YAML。
pub fn parse_yaml(text: &str) -> Result<Value, String> {
    serde_yaml_ng::from_str::<serde_yaml_ng::Value>(text)
        .map(yaml_to_json)
        .map_err(|error| error.to_string())
}

/// 给没加引号、又含 `: ` 的单行值补上单引号（翻译自旧版 `repair_frontmatter_scalar_fields`）。只动单行的标量：
/// 已加引号的、块标量（`|`、`>`）及其内容原样保留；行尾的 `# 注释` 留在引号外。以 `[`、`{`、`@`、`` ` `` 开头又不是
/// 合法 YAML 的值同样补引号（`argument-hint: <duration: e.g. 7d>` 这类写法）。
/// 返回改过的 YAML；没有可补的行时为 None，原来的报错照常给出。
pub fn repair_frontmatter_scalars(yaml: &str) -> Option<String> {
    let mut changed = false;
    let mut block_indent: Option<usize> = None;
    let mut lines: Vec<String> = Vec::new();
    for line in yaml.split('\n') {
        let indent = line.len() - line.trim_start_matches(' ').len();
        if let Some(block) = block_indent {
            if line.trim().is_empty() || indent > block {
                lines.push(line.to_owned());
                continue;
            }
            block_indent = None;
        }
        let Some(colon) = line.find(':') else {
            lines.push(line.to_owned());
            continue;
        };
        let (key, value) = (&line[..colon], &line[colon + 1..]);
        if key.trim().is_empty()
            || value
                .chars()
                .next()
                .is_some_and(|first| !first.is_whitespace())
        {
            lines.push(line.to_owned());
            continue;
        }
        let trimmed = value.trim_start();
        let leading = &value[..value.len() - trimmed.len()];
        // 注释从行首的 `#` 或空白之后的第一个 `#` 开始
        let hash = trimmed.char_indices().find_map(|(index, character)| {
            let starts = index == 0
                || trimmed[..index]
                    .chars()
                    .next_back()
                    .is_some_and(char::is_whitespace);
            (character == '#' && starts).then_some(index)
        });
        let (scalar, comment) = match hash {
            Some(hash) => {
                let end = trimmed[..hash].trim_end().len();
                (&trimmed[..end], &trimmed[end..])
            }
            None => (trimmed, ""),
        };
        let scalar = scalar.trim_end();
        let Some(first) = scalar.chars().next() else {
            lines.push(line.to_owned());
            continue;
        };
        if first == '\'' || first == '"' {
            lines.push(line.to_owned());
            continue;
        }
        if first == '|' || first == '>' {
            block_indent = Some(indent);
            lines.push(line.to_owned());
            continue;
        }
        let invalid_flow_like = "[{@`".contains(first) && parse_yaml(scalar).is_err();
        let has_colon_space = scalar.char_indices().any(|(index, character)| {
            character == ':'
                && scalar[index + 1..]
                    .chars()
                    .next()
                    .is_some_and(char::is_whitespace)
        });
        if !has_colon_space && !invalid_flow_like {
            lines.push(line.to_owned());
            continue;
        }
        lines.push(format!(
            "{key}:{leading}'{}'{comment}",
            scalar.replace('\'', "''")
        ));
        changed = true;
    }
    changed.then(|| lines.join("\n"))
}

fn parse_frontmatter_yaml(yaml: &str) -> Result<Value, SkillParseError> {
    match parse_yaml(yaml) {
        Ok(value) => Ok(value),
        Err(error) => {
            // 补过仍然不对：报原来的错，那才是用户写的
            if let Some(repaired) = repair_frontmatter_scalars(yaml)
                && let Ok(value) = parse_yaml(&repaired)
            {
                return Ok(value);
            }
            Err(SkillParseError::new(
                SkillIssueCode::FrontmatterInvalid,
                Some(error),
            ))
        }
    }
}

/// 调用字段的布尔值写法（同 0.12 的 `skill-filesystem`）。
fn frontmatter_boolean(
    data: &Map<String, Value>,
    key: &str,
) -> Result<Option<bool>, SkillParseError> {
    let Some(value) = data.get(key) else {
        return Ok(None);
    };
    let parsed = match value {
        Value::Bool(value) => Some(*value),
        Value::Number(number) if number.as_f64() == Some(1.0) => Some(true),
        Value::Number(number) if number.as_f64() == Some(0.0) => Some(false),
        Value::String(text) => match text.to_lowercase().as_str() {
            "1" | "true" | "yes" | "on" => Some(true),
            "0" | "false" | "no" | "off" => Some(false),
            _ => None,
        },
        _ => None,
    };
    parsed.map(Some).ok_or_else(|| {
        SkillParseError::new(
            SkillIssueCode::InvocationInvalid,
            Some(format!("frontmatter field \"{key}\" must be a boolean")),
        )
    })
}

/// 调用字段（同 0.12 的 `skill-filesystem`）：驼峰的旧写法不认，免得作者以为生效了。
fn parse_invocation(data: &Map<String, Value>) -> Result<Invocation, SkillParseError> {
    for (legacy, canonical) in [
        ("disableModelInvocation", "disable-model-invocation"),
        ("modelInvocable", "disable-model-invocation"),
        ("userInvocable", "user-invocable"),
    ] {
        if data.contains_key(legacy) {
            return Err(SkillParseError::new(
                SkillIssueCode::InvocationInvalid,
                Some(format!(
                    "frontmatter field \"{legacy}\" is unsupported; use \"{canonical}\""
                )),
            ));
        }
    }
    Ok(Invocation {
        model_invocable: frontmatter_boolean(data, "disable-model-invocation")? != Some(true),
        user_invocable: frontmatter_boolean(data, "user-invocable")? != Some(false),
    })
}

/// 解析 SKILL.md；`directory_name` 是 Skill 目录的名字，`name` 没写时用它。
pub fn parse_skill_document(
    raw: &str,
    directory_name: &str,
) -> Result<SkillDocument, SkillParseError> {
    let missing = || SkillParseError::new(SkillIssueCode::FrontmatterMissing, None);
    let (yaml, body) = split_frontmatter(raw).ok_or_else(missing)?;
    if yaml.trim().is_empty() {
        return Err(missing());
    }
    let Value::Object(data) = parse_frontmatter_yaml(&yaml)? else {
        return Err(SkillParseError::new(
            SkillIssueCode::FrontmatterInvalid,
            Some("frontmatter must be a YAML mapping".into()),
        ));
    };

    let raw_name = match data.get("name") {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(name)) => single_line(name),
        Some(other) => {
            return Err(SkillParseError::new(
                SkillIssueCode::NameInvalid,
                Some(js_string(other)),
            ));
        }
    };
    let name = if raw_name.is_empty() {
        single_line(directory_name)
    } else {
        raw_name
    };
    if !is_skill_name(&name) || name.len() > MAX_NAME_LENGTH {
        return Err(SkillParseError::new(
            SkillIssueCode::NameInvalid,
            Some(name),
        ));
    }

    let description = match data.get("description") {
        Some(Value::String(description)) => single_line(description),
        _ => String::new(),
    };
    if description.is_empty() {
        return Err(SkillParseError::new(
            SkillIssueCode::DescriptionMissing,
            None,
        ));
    }

    let metadata = data.get("metadata").and_then(Value::as_object).cloned();
    let short_description = metadata
        .as_ref()
        .and_then(|metadata| metadata.get("short-description"))
        .and_then(Value::as_str)
        .map(single_line)
        .filter(|text| !text.is_empty());
    Ok(SkillDocument {
        name,
        description,
        when_to_use: data
            .get("whenToUse")
            .and_then(Value::as_str)
            .map(single_line)
            .filter(|text| !text.is_empty()),
        short_description,
        invocation: parse_invocation(&data)?,
        metadata,
        content: body.trim().to_owned(),
    })
}

fn bounded_text(value: Option<&Value>, max: usize) -> Option<String> {
    let text = single_line(value?.as_str()?);
    (!text.is_empty() && js_length(&text) <= max).then_some(text)
}

/// `agents/ftai.yaml` 里用到的几项。
#[derive(Default)]
struct FtaiYaml {
    display_name: Option<String>,
    short_description: Option<String>,
    allow_implicit_invocation: Option<bool>,
}

/// 读 `agents/ftai.yaml`；文件没有、读不了或写错时为空（同旧版，不影响 Skill 本身）。
fn read_ftai_yaml(directory: &Path) -> FtaiYaml {
    let Ok(text) = std::fs::read_to_string(directory.join("agents").join("ftai.yaml")) else {
        return FtaiYaml::default();
    };
    let Ok(Value::Object(data)) = parse_yaml(&text) else {
        return FtaiYaml::default();
    };
    let section = |key: &str| data.get(key).and_then(Value::as_object);
    let ui = section("interface");
    FtaiYaml {
        display_name: bounded_text(ui.and_then(|ui| ui.get("display_name")), MAX_NAME_LENGTH),
        short_description: bounded_text(
            ui.and_then(|ui| ui.get("short_description")),
            MAX_SHORT_DESCRIPTION_LENGTH,
        ),
        allow_implicit_invocation: section("policy")
            .and_then(|policy| policy.get("allow_implicit_invocation"))
            .and_then(Value::as_bool),
    }
}

/// 读一个 Skill 目录（可以是链接）：目录里没有 SKILL.md 时为 None（不是 Skill）；读不了或内容有问题时报错。
pub fn load_skill(directory: &Path) -> Result<Option<LoadedSkill>, SkillParseError> {
    let read = std::fs::canonicalize(directory.join(SKILL_DOCUMENT))
        .and_then(|path| std::fs::read(&path).map(|bytes| (path, bytes)));
    let (path, bytes) = match read {
        Ok(read) => read,
        Err(error) if is_absent(&error) => return Ok(None),
        Err(error) => {
            return Err(SkillParseError::new(
                SkillIssueCode::Unreadable,
                Some(error.to_string()),
            ));
        }
    };
    let directory_name = directory
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    let mut document = parse_skill_document(&String::from_utf8_lossy(&bytes), &directory_name)?;
    let real = path.parent().map(Path::to_path_buf).unwrap_or_default();
    let ftai = read_ftai_yaml(&real);
    // 旧版 `allow_implicit_invocation: false`：模型不自己用，用户仍能显式调用
    if ftai.allow_implicit_invocation == Some(false) {
        document.invocation.model_invocable = false;
    }
    if ftai.short_description.is_some() {
        document.short_description = ftai.short_description;
    }
    Ok(Some(LoadedSkill {
        document,
        path,
        directory: real,
        display_name: ftai.display_name,
    }))
}
