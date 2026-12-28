//! 消息来源（`ctx.messageFeeds` 与内部的 `ctx.messageFeedRegistry`）的类型。宿主只认来源的 id 与能不能回看，其余说明原样交给收来源的
//! 插件，由它按不可信的内容整理（SDK 的 `MessageFeed`）。

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use ts_rs::TS;

/// 登记一个来源。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct MessageFeedDeclaration {
    pub id: String,
    /// 能给出从某个时间读起的游标。
    pub rewindable: bool,
    /// 名字、选项、工具与提示等说明。
    #[ts(type = "unknown")]
    pub info: Value,
}

/// 登记着的一个来源。同一个 id 撤销后再登记，`registration` 不同。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct MessageFeedEntry {
    pub registration: u64,
    #[serde(flatten)]
    pub feed: MessageFeedDeclaration,
}

/// 留给收来源的插件自己用的 id。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ReservedFeedIds {
    pub ids: Vec<String>,
    pub prefixes: Vec<String>,
}

/// 回到提供来源的插件的一次调用。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum MessageFeedCall {
    /// 读 `cursor` 之后的新事件。
    Poll {
        #[ts(type = "unknown")]
        cursor: Value,
        options: BTreeMap<String, Vec<String>>,
    },
    /// 从时间 `at`（毫秒）读起的游标。
    Since { at: f64 },
    /// 选项 `key` 的候选。
    Choices { key: String },
}
