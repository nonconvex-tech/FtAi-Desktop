//! remote `ftaiSkills` 边界上的类型（照 0.12 的 types.ts），只能是 JSON；键名是驼峰。界面的类型由它们生成（tests/typescript.rs）。

use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// 来源（同旧版的作用域）：项目里的、用户的、能力包里的、应用内置的，以及插件注册的。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum SkillScope {
    Repo,
    User,
    Pack,
    System,
    Plugin,
}

impl SkillScope {
    pub fn as_str(self) -> &'static str {
        match self {
            SkillScope::Repo => "repo",
            SkillScope::User => "user",
            SkillScope::Pack => "pack",
            SkillScope::System => "system",
            SkillScope::Plugin => "plugin",
        }
    }
}

/// 安装来源：本地目录、git 仓库、zip 链接、单个 SKILL.md 链接（deep link 用）。
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, TS)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum SkillInstallSource {
    Local {
        path: String,
    },
    Git {
        url: String,
        #[serde(default, rename = "ref")]
        #[ts(optional)]
        reference: Option<String>,
    },
    Url {
        url: String,
    },
    Document {
        url: String,
        name: String,
    },
}

impl SkillInstallSource {
    pub fn source_type(&self) -> SkillInstallSourceType {
        match self {
            SkillInstallSource::Local { .. } => SkillInstallSourceType::Local,
            SkillInstallSource::Git { .. } => SkillInstallSourceType::Git,
            SkillInstallSource::Url { .. } => SkillInstallSourceType::Url,
            SkillInstallSource::Document { .. } => SkillInstallSourceType::Document,
        }
    }
}

/// 安装来源的类型。读 `.ftai-install.json` 时不认识的值整条作废（同旧版）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum SkillInstallSourceType {
    Local,
    Git,
    Url,
    Document,
}

impl SkillInstallSourceType {
    pub fn as_str(self) -> &'static str {
        match self {
            SkillInstallSourceType::Local => "local",
            SkillInstallSourceType::Git => "git",
            SkillInstallSourceType::Url => "url",
            SkillInstallSourceType::Document => "document",
        }
    }
}

/// 从界面装上的 Skill 记下的来源（`.ftai-install.json`，新旧版共用）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SkillInstallOrigin {
    pub source_type: SkillInstallSourceType,
    /// 本地路径、`<git 地址>#<ref>` 或跳转后的最终地址。
    pub source: String,
}

/// 调用策略（0.12 的 SkillInvocationPolicy）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct Invocation {
    /// 模型能自己用（frontmatter `disable-model-invocation`、`agents/ftai.yaml` 的 `allow_implicit_invocation`）。
    pub model_invocable: bool,
    /// 用户能以 `/<name>` 调用（frontmatter `user-invocable`）。
    pub user_invocable: bool,
}

/// 管理页列出的一个 Skill。
#[derive(Debug, Clone, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SkillEntry {
    /// 开关用的键：SKILL.md 的真实路径；内置的是 `builtin:<名字>`，能力包里的是 `pack:<能力包 id>/<相对能力包根的路径>`，
    /// 插件注册的是 `plugin:<插件名>/<名字>`。
    pub id: String,
    pub name: String,
    pub description: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub display_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub short_description: Option<String>,
    /// SKILL.md 的真实路径；插件注册的是它给的路径，没给时同 `id`。
    pub path: String,
    pub scope: SkillScope,
    /// 插件注册的 Skill 的正文（没有文件可读）；目录里的 Skill 从 `path` 读。
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub content: Option<String>,
    /// 能力包里的：所属能力包的 id。能力包关着时这个 Skill 不生效，不论自己的开关。
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub pack: Option<String>,
    pub enabled: bool,
    /// 开着却没生效：被这个更优先的同名 Skill（SKILL.md 路径）盖住。
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub shadowed_by: Option<String>,
    pub model_invocable: bool,
    pub user_invocable: bool,
    /// 在用户目录里直属，能从界面卸载。
    pub uninstallable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub installed_from: Option<SkillInstallOrigin>,
}

/// 输入框斜杠菜单里用户能调用的一个 Skill，由本插件的 `invocable` 列出。
#[derive(Debug, Clone, PartialEq, Serialize, TS)]
pub struct InvocableSkill {
    pub name: String,
    pub description: String,
    /// SKILL.md 的真实路径；插件注册的同 `SkillEntry.path`。
    pub path: String,
    /// 来源：`repo`、`user`、`pack`、`system`、`plugin`。
    pub source: SkillScope,
}

/// 读不出 Skill 的原因（同 0.12 的 SkillIssueCode）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "kebab-case")]
pub enum SkillIssueCode {
    Unreadable,
    FrontmatterMissing,
    FrontmatterInvalid,
    DescriptionMissing,
    NameInvalid,
    InvocationInvalid,
}

impl SkillIssueCode {
    pub fn as_str(self) -> &'static str {
        match self {
            SkillIssueCode::Unreadable => "unreadable",
            SkillIssueCode::FrontmatterMissing => "frontmatter-missing",
            SkillIssueCode::FrontmatterInvalid => "frontmatter-invalid",
            SkillIssueCode::DescriptionMissing => "description-missing",
            SkillIssueCode::NameInvalid => "name-invalid",
            SkillIssueCode::InvocationInvalid => "invocation-invalid",
        }
    }
}

/// 一个读不出来的条目。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
pub struct SkillIssue {
    /// 出问题的 SKILL.md、目录或 `skills.json`。
    pub path: String,
    pub code: SkillIssueCode,
    /// 技术说明（YAML 报错、系统错误、写错的名字），原样显示。
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub detail: Option<String>,
}

/// `ftaiSkills.watch` 的推送：Skill 有了变化（连上时先推一次），界面重新读列表。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum SkillEvent {
    Changed,
}

/// 管理页的列表：全部 Skill（含关掉的、被盖住的）与读不出来的条目。
#[derive(Debug, Clone, PartialEq, Serialize, TS)]
pub struct SkillList {
    pub skills: Vec<SkillEntry>,
    pub issues: Vec<SkillIssue>,
}
