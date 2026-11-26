//! `ctx.fs` 与 `ctx.attachments` 的边界类型（0.12 的 `fs`、`attachment` 里的同名类型），以及 `fs/write-intent`、`fs/edit-intent`
//! 跨进程时怎么收紧。字节按 base64 传，SDK 把它们换成 `Uint8Array`。

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::{
    FailClosed, FileRef, FsError, FsErrorCode, FsFileType, FsTarget, ImageMediaType, ImageRef,
};

/// 路径本身的类型（0.12 的 `FsPathInfo.type`）：比目标的类型多一种符号链接。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum FsPathType {
    File,
    Directory,
    Symlink,
    Other,
}

/// 路径本身的元数据（0.12 的 `FsPathInfo`），不跟随最后一段的符号链接，不含内容。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct FsPathInfo {
    pub version: String,
    #[serde(rename = "type")]
    pub kind: FsPathType,
    pub size: u64,
}

/// 目录的一个直接子项（0.12 的 `FsDirEntry`）：只有元数据，不读内容。读不到元数据（如断掉的符号链接）时类型是 `other`、
/// 没有版本；只有普通文件带大小。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct FsDirEntry {
    pub name: String,
    #[serde(rename = "type")]
    pub kind: FsFileType,
    pub target: FsTarget,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
}

/// 分块读文本的一块：`nextOffset` 是下一块的字节偏移，文件读完时没有。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct FsTextChunk {
    pub text: String,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_offset: Option<u64>,
}

/// 按字面替换的编辑（0.12 的 `FsEditRequest`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct FsEditRequest {
    pub old_string: String,
    pub new_string: String,
    pub replace_all: bool,
}

/// 编辑的结果（0.12 的 `FsEditOutcome`），前后的文本都按 LF。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct FsEditOutcome {
    pub version: String,
    pub before: String,
    pub after: String,
}

/// `fsWatch.watch` 逐条给出的状态：先是一条 `ready`（监听已经就位），之后每批变化一条 `changed`。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum FsWatchFrame {
    Ready,
    Changed,
}

/// `attachments.saveFile` 的一个文件（0.12 的 `EncodedFileAttachment`）：只认规范的 base64，空文件可以。`name` 不当路径解释。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct FileUpload {
    pub data: String,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

/// `attachments.uploadFile` 逐条给出的状态：先给上传的编号，存好之后给引用。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum FileUploadFrame {
    Started { upload: String },
    Saved { file: FileRef },
}

/// 图片准入的上限（0.12 的 `ImageAttachmentLimits`），宿主里是常量。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ImageAttachmentLimits {
    pub max_image_bytes: u64,
    pub max_images_per_message: u32,
    pub max_message_image_bytes: u64,
    pub max_image_pixels: u64,
    pub max_image_dimension: u32,
    pub media_types: [ImageMediaType; 4],
}

/// 一张图片这次请求的目标（0.12 的 `ImageRequestTarget`）：目标比原图大时保持原图，字节目标达不到时取质量阶梯里最小的。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ImageRequestTarget {
    pub width: u32,
    pub height: u32,
    pub max_bytes: u64,
}

/// 图片的请求版本（0.12 的 `RequestImageAttachment`），字节按 base64。总是 8 位 sRGB，SDK 补上 `depth`、`space`。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RequestImageVersion {
    /// 缓存的键，覆盖这次变换的全部输入。
    pub variant_id: String,
    pub attachment: ImageRef,
    pub data: String,
    pub media_type: ImageMediaType,
    pub bytes: u64,
    pub width: u32,
    pub height: u32,
    pub has_alpha: bool,
}

/// 跨进程的两个条件都要满足：有一边报错就报错；一边没有条件时用另一边的；都带条件而条件不同时没有文件能同时满足，这次改动
/// 只能失败。插件因此不能用别的条件换掉观察策略的，只能在它上面加。
fn tighten<T: PartialEq>(
    plugin: Result<Option<T>, FsError>,
    downstream: Result<Option<T>, FsError>,
) -> Result<Option<T>, FsError> {
    match (plugin?, downstream?) {
        (None, other) | (other, None) => Ok(other),
        (Some(mine), Some(theirs)) if mine == theirs => Ok(Some(mine)),
        _ => Err(FsError::new(
            FsErrorCode::StaleVersion,
            "the conditions on this file change conflict — read the file again, then retry",
        )),
    }
}

/// `fs/write-intent` 与 `fs/edit-intent` 的结论由松到严：无条件、带条件、报错。带 `failClosed` 的 TS 监听者超时、抛错或插件进程不在时这次改动失败，
/// 错误码是 `FS_IO_ERROR`：监听者抛 `FsError` 时 SDK 把它当结论带回，走不到这里。
impl<T: PartialEq> FailClosed for Result<Option<T>, FsError> {
    fn fail_closed(reason: &str) -> Self {
        Err(FsError::new(
            FsErrorCode::IoError,
            format!("the check before this file change failed: {reason}"),
        ))
    }

    fn needs_downstream(&self) -> bool {
        self.is_ok()
    }

    fn tightened(self, downstream: Self) -> Self {
        tighten(self, downstream)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::FsWriteIntent;

    type Intent = Result<Option<FsWriteIntent>, FsError>;

    fn version(version: &str) -> FsWriteIntent {
        FsWriteIntent::ReplaceIfVersion {
            version: version.to_owned(),
        }
    }

    fn denied() -> FsError {
        FsError::new(FsErrorCode::NotObserved, "read it first")
    }

    #[test]
    fn plugins_only_tighten_the_write_condition() {
        // 插件不给条件：用观察策略的，放宽不了
        assert_eq!(
            Intent::Ok(None).tightened(Ok(Some(FsWriteIntent::CreateIfAbsent))),
            Ok(Some(FsWriteIntent::CreateIfAbsent))
        );
        // 下游无条件：用插件加的
        assert_eq!(
            Intent::Ok(Some(version("v1"))).tightened(Ok(None)),
            Ok(Some(version("v1")))
        );
        assert_eq!(
            Intent::Ok(Some(version("v1"))).tightened(Ok(Some(version("v1")))),
            Ok(Some(version("v1")))
        );
        // 下游报错：报错，插件的条件替不了
        assert_eq!(
            Intent::Ok(Some(version("v1"))).tightened(Err(denied())),
            Err(denied())
        );
        // 两个条件不同：用插件的版本换掉「没读过只许新建」不行，换掉读到的版本也不行
        for (plugin, downstream) in [
            (version("v1"), FsWriteIntent::CreateIfAbsent),
            (FsWriteIntent::CreateIfAbsent, version("v1")),
            (version("v1"), version("v2")),
        ] {
            let conflict = Intent::Ok(Some(plugin))
                .tightened(Ok(Some(downstream)))
                .unwrap_err();
            assert_eq!(conflict.code, FsErrorCode::StaleVersion);
        }
    }

    #[test]
    fn only_a_decision_short_of_an_error_needs_the_downstream() {
        assert!(Intent::Ok(None).needs_downstream());
        assert!(Intent::Ok(Some(FsWriteIntent::CreateIfAbsent)).needs_downstream());
        assert!(!Intent::Err(denied()).needs_downstream());
        assert_eq!(
            Intent::fail_closed("plugin hook timed out")
                .unwrap_err()
                .code,
            FsErrorCode::IoError
        );
    }

    #[test]
    fn decisions_cross_the_process_boundary_with_their_codes() {
        let value = serde_json::to_value(Intent::Err(denied())).unwrap();
        assert_eq!(value["Err"]["code"], "FS_NOT_OBSERVED");
        assert_eq!(
            serde_json::from_value::<Intent>(value).unwrap(),
            Err(denied())
        );
        let value = serde_json::to_value(Intent::Ok(None)).unwrap();
        assert_eq!(serde_json::from_value::<Intent>(value).unwrap(), Ok(None));
        // 表里没有的错误码读不出来，跨进程时按 fail-closed
        assert!(
            serde_json::from_value::<Intent>(
                serde_json::json!({ "Err": { "code": "FS_OTHER", "message": "x" } })
            )
            .is_err()
        );
    }
}
