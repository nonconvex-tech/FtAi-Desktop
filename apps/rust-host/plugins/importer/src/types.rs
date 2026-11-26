//! 导入器对界面公开的类型（宿主协议 `ftaiImport.*`），字段与 JSON 形状同 0.12 的 `@ftai/plugin-importer/types`。界面的类型
//! 由它们生成（tests/typescript.rs）；`IndexMap` 只为保持顺序，在 TS 里与普通对象相同。

use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use ts_rs::TS;

/// 这一轮导入的进度：`idle` 宿主刚起还没开始，`running` 正在跑，`finished` 这一轮跑完（其中可能有失败项），
/// `stopped` 中途停下（插件停用、宿主退出或台账写不进去），下次启动接着跑。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum ImportState {
    Idle,
    Running,
    Finished,
    Stopped,
}

/// 导入失败的原因：稳定的错误码由界面翻译，`message` 只进日志与报告的详情。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ImportFailure {
    pub code: String,
    pub message: String,
}

/// 一类数据（凭据、配置、项目、会话……）的进度。计数含以前几轮已经完成的项。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ImportStepProgress {
    pub kind: String,
    /// 这一轮在旧数据里找到的项数。
    pub total: u64,
    pub done: u64,
    /// 其中这一轮新导入的项数：界面据此判断这一轮是不是真的导入了东西。
    pub imported: u64,
    /// 按规则不导入的项（如远程项目里的会话）。
    pub skipped: u64,
    pub failed: u64,
    /// 这一类的旧数据整体读不了（文件损坏等），这时计数都为 0。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub error: Option<ImportFailure>,
}

impl ImportStepProgress {
    pub fn new(kind: &str) -> ImportStepProgress {
        ImportStepProgress {
            kind: kind.to_owned(),
            total: 0,
            done: 0,
            imported: 0,
            skipped: 0,
            failed: 0,
            error: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ImportStatus {
    pub state: ImportState,
    /// 按执行顺序，只含已经开始的类别。
    pub steps: Vec<ImportStepProgress>,
}

impl ImportStatus {
    pub fn idle() -> ImportStatus {
        ImportStatus {
            state: ImportState::Idle,
            steps: Vec::new(),
        }
    }
}

/// 单元的结果。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum UnitStatus {
    Done,
    Skipped,
    Failed,
}

/// 导入报告里的一项：没导入的（跳过、失败），或导入了但带说明的。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ImportReportItem {
    pub kind: String,
    /// 旧数据里认出这一项的键（如旧会话 id）。
    pub key: String,
    /// 给人看的名字（会话标题、项目名等）；键本身就能看懂的没有。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub label: Option<String>,
    pub status: UnitStatus,
    /// `skipped` 的原因码。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub reason: Option<String>,
    /// `failed` 的原因。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub error: Option<ImportFailure>,
    /// `done` 的项里没能照原样带过来的部分（原因码），如手机端建的会话的来源。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub notes: Option<Vec<String>>,
}

/// 这一轮的导入报告：跑的过程中逐项累积，下一轮开始时重来。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ImportReport {
    pub status: ImportStatus,
    /// 按执行顺序。
    pub items: Vec<ImportReportItem>,
    /// 已导入的会话里只作为旧内容记录留下（新界面不显示）的条数，按种类。
    #[ts(as = "std::collections::HashMap<String, u64>")]
    pub legacy: IndexMap<String, u64>,
}

/// 一个导入会话在旧版里的本机状态，字段同界面的 `SessionLocalState`，只有有内容的字段。草稿里的附件、引用等原样交给界面。
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ImportedLocalState {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub draft: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub draft_goal: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub draft_attachments: Option<Vec<Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub draft_references: Option<Vec<Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub draft_review_comments: Option<Vec<Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub draft_skills: Option<Vec<Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub prompt_history: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub unread_after_stream: Option<bool>,
}

/// 已导入的会话与项目在旧版里存在界面一侧的状态，由界面并入自己的偏好。
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ImportedLocalStates {
    /// 新会话 id → 本机状态；没有内容的会话不列出。
    #[ts(as = "std::collections::HashMap<String, ImportedLocalState>")]
    pub sessions: IndexMap<String, ImportedLocalState>,
    /// 旧版置顶的项目导入后的工作区 id，按旧侧栏的顺序。
    pub pinned_project_ids: Vec<String>,
}
