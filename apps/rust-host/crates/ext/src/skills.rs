//! Skill（0.12 的 `skill`）：读目录、读正文与插件注册 Skill 的边界类型，字段同 0.12。

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use ts_rs::TS;

/// 调用策略：模型能不能用、用户能不能以 `/<name>` 调用。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct SkillInvocationPolicy {
    #[serde(rename = "modelInvocable")]
    pub model_invocable: bool,
    #[serde(rename = "userInvocable")]
    pub user_invocable: bool,
}

/// 正文里相对路径的基准。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum SkillResourceBase {
    Directory { path: String },
    Url { url: String },
    Opaque { description: String },
}

/// 生效的一个 Skill，不含正文。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SkillSummary {
    /// SKILL.md 的绝对路径；插件注册的没给时没有。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    pub name: String,
    pub description: String,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub when_to_use: Option<String>,
    pub invocation: SkillInvocationPolicy,
    /// 来源：目录里的是 `repo`、`user`、`pack`、`system`，插件注册的是它给的值。
    pub source: String,
    /// 正文归谁：目录里的是 `filesystem`，插件注册的是插件名。
    pub provider: String,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resource_base: Option<SkillResourceBase>,
}

/// 加载的 Skill：摘要的字段加正文。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SkillDefinition {
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    pub name: String,
    pub description: String,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub when_to_use: Option<String>,
    pub invocation: SkillInvocationPolicy,
    pub source: String,
    pub provider: String,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resource_base: Option<SkillResourceBase>,
    /// 去掉 frontmatter 的正文。
    pub content: String,
    #[ts(optional, type = "Record<string, unknown>")]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metadata: Option<Map<String, Value>>,
}

/// 一次读到的目录。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct SkillCatalogSnapshot {
    pub skills: Vec<SkillSummary>,
    /// 全部 Skill 目录都读到了。有读不了的条目或目录时为 false，读到的照样给出。
    pub complete: bool,
}

/// 插件注册一个 Skill。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SkillRegistration {
    /// 只作显示；正文取 `content`，不读这个文件。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    pub name: String,
    pub description: String,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub when_to_use: Option<String>,
    /// 不给时模型与用户都能用。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub invocation: Option<SkillInvocationPolicy>,
    pub source: String,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resource_base: Option<SkillResourceBase>,
    pub content: String,
    #[ts(optional, type = "Record<string, unknown>")]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metadata: Option<Map<String, Value>>,
}
