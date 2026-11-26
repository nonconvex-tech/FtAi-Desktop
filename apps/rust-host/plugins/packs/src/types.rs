//! remote `ftaiPacks` 边界上的类型（照 0.12 的 types.ts），只能是 JSON；键名是驼峰。界面的类型由它们生成（tests/typescript.rs）。

use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use ts_rs::TS;

/// 安装来源：本地目录（就是能力包的根目录）、git 仓库（可指定仓库里的子目录）、zip 链接。
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, TS)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum PackInstallSource {
    Local {
        path: String,
    },
    Git {
        url: String,
        #[serde(default, rename = "ref")]
        #[ts(optional)]
        reference: Option<String>,
        #[serde(default)]
        #[ts(optional)]
        subpath: Option<String>,
    },
    Url {
        url: String,
    },
}

impl PackInstallSource {
    pub fn source_type(&self) -> &'static str {
        match self {
            PackInstallSource::Local { .. } => "local",
            PackInstallSource::Git { .. } => "git",
            PackInstallSource::Url { .. } => "url",
        }
    }
}

/// 与已装的能力包同名时怎么办：另装一份（新的命名空间），或更新指定的那一个。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum ConflictAction {
    InstallCopy,
    UpdateExisting,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PackInstallOptions {
    #[serde(default)]
    #[ts(optional)]
    pub conflict_action: Option<ConflictAction>,
    /// `updateExisting` 时要更新的能力包 id。
    #[serde(default)]
    #[ts(optional)]
    pub target: Option<String>,
}

/// 安装来源的记录（`.ftai-install-source.json`，新旧版共用）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PackInstallOrigin {
    /// `local`、`git`、`url`；旧版自己装的内置能力包是 `builtin`。
    pub source_type: String,
    /// 本地路径、`<地址>[#<ref>][//<子目录>]` 或跳转后的最终地址。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub source: Option<String>,
}

/// 能力包声明的 App（`.app.json`，只列出：桌面端不调用）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
pub struct PackApp {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub id: Option<String>,
}

/// 能力包声明的一个钩子事件（只列出：桌面端从未执行能力包的钩子）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
pub struct PackHook {
    pub event: String,
    pub matchers: Vec<String>,
    pub types: Vec<String>,
    pub commands: Vec<String>,
}

/// 一种语言的显示名、简介与标签（清单顶层的 `locales`，官方能力包的写法）。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PackLocale {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub display_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub tags: Option<Vec<String>>,
}

/// 清单的问题：读不出来，或清单里的名字与安装目录不符。能列出、能卸载，不登记任何内容。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "code", rename_all = "kebab-case")]
pub enum PackError {
    ManifestInvalid,
    NameMismatch {
        #[serde(rename = "manifestName")]
        manifest_name: String,
    },
}

/// 一个已装的能力包（当前生效的版本）。
#[derive(Debug, Clone, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PackEntry {
    /// `<名字>@<命名空间>`。
    pub id: String,
    pub name: String,
    /// 应用自带的是 `builtin`，从界面装的是 `manual-<随机>`。
    pub namespace: String,
    pub version: String,
    /// 清单 `interface.displayName`，其次是顶层的 `displayName`，都没有时是名字。
    pub display_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub developer_name: Option<String>,
    /// 语言 → 显示名、简介与标签（清单顶层的 `locales`），按清单里的顺序。
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(as = "Option<std::collections::HashMap<String, PackLocale>>", optional)]
    pub locales: Option<IndexMap<String, PackLocale>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub icon: Option<String>,
    /// 应用自带的：随应用更新，能关、不能卸载。
    pub builtin: bool,
    pub enabled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub error: Option<PackError>,
    /// 能力包的根目录（当前版本）。
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub installed_from: Option<PackInstallOrigin>,
    pub apps: Vec<PackApp>,
    pub hooks: Vec<PackHook>,
}

/// 同名冲突里的一个已装的能力包。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PackConflictCandidate {
    pub id: String,
    pub name: String,
    pub display_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub installed_from: Option<PackInstallOrigin>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
pub struct PackConflict {
    pub candidates: Vec<PackConflictCandidate>,
}

/// 安装的结果：装好了，或与已装的同名、等用户选「另装一份」还是「更新」（什么都没装）。
#[derive(Debug, Clone, PartialEq, Serialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum PackInstallResult {
    Pack(Box<PackEntry>),
    Conflict(PackConflict),
}

/// `ftaiPacks.watch` 的推送：能力包装卸、升级或开关变了（连上时先推一次），界面重新读列表。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum PackEvent {
    Changed,
}

/// 官方能力包市场：索引，以及它的地址（索引直接内联在服务端的配置里时没有）。
#[derive(Debug, Clone, PartialEq, Serialize, TS)]
pub struct PackOfficialMarket {
    pub index: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub url: Option<String>,
}
