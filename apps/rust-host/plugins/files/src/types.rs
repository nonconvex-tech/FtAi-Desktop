//! 宿主协议边界上的类型，形状与 0.12 的 `@ftai/plugin-files/types` 相同（字段 camelCase）。界面的类型由它们生成
//! （tests/typescript.rs）。

use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// 目录里的一项。类型跟随符号链接取，读不到元数据的项（如断开的链接）不列出。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DirectoryEntry {
    pub name: String,
    pub is_directory: bool,
    pub is_file: bool,
}

/// 文件元数据。除 `isSymlink` 外都跟随符号链接取；时间是 Unix 毫秒，取不到时为 0。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct FileMetadata {
    pub is_directory: bool,
    pub is_file: bool,
    pub is_symlink: bool,
    pub size: u64,
    pub created_at_ms: u64,
    pub modified_at_ms: u64,
}

/// 文件内容：宿主协议只有 JSON 文本帧，字节以 base64 放在 `data` 里（0.12 是 Typert 的二进制附件）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct FileContent {
    pub data: String,
}

/// 新建空白项目所用的目录：trim 后的名字与绝对路径。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ProjectDirectory {
    pub name: String,
    pub path: String,
}

/// 一个监听目标：绝对路径；目录默认只监听直接子项，`recursive` 时监听整棵子树。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct WatchTarget {
    pub path: String,
    #[serde(default)]
    #[ts(as = "Option<bool>", optional)]
    pub recursive: bool,
}

/// 监听流的一帧。全部目标就位后先推一次 `ready`，之后每批变化推一次 `changed`（200ms 内的变化合并为一批）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum WatchFrame {
    Ready,
    Changed { paths: Vec<String> },
}

/// 模糊搜索的一条结果。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    /// 命中所在的搜索根，原样回传。
    pub root: String,
    /// 相对搜索根的路径，`/` 分隔。
    pub path: String,
    pub file_name: String,
    pub is_directory: bool,
    pub score: u32,
    /// `path` 里命中的字符位置（JavaScript 字符串下标，升序），用于高亮。
    pub indices: Vec<u32>,
}
