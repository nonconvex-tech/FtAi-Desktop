//! 发送里的附件（0.12 会话服务 prompt 的准入）：文件先上传换收据，图片随发送一起给。
//!
//! 文件上传与收据（0.12 的 `client-file-upload` 的 FileUploads）：界面发送文件之前，宿主插件（sessions 的暂存附件）把文件分块
//! 存进附件存储、换成这个会话的收据；随后的发送里文件块带着收据，准入时换成附件引用写进 `user/message`（0.12 会话服务
//! prompt 的 resolvePromptFileReceipts）。
//!
//! - 收据只在内存里、挂在会话上，宿主重启后作废，同 0.12。
//! - 一张收据随一次发送交给会话后作废；发送被拒（收据不对、设置写不进去）时留着。0.12 把收据绑在请求 id 上，等
//!   `user/message` 落盘或这一条从队列删掉才作废，在那之前别的发送还能再引用它；界面每次发送都重新上传，看到的一样。
//!
//! 图片：发送带着 base64，整批准入、规范化、存下（见 crate::attachments 的 images），`user/message` 里是存下的引用。
//! 模型不收图时不拒收（0.12 会拒收）：图片照存，发请求时换成文字占位（见 crate::context），换到收图的模型后照常发出。

use std::fmt;
use std::path::Path;

use ftai_remote::RemoteError;
use futures::Stream;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::attachments::{
    ATTACHMENTS, AttachmentError, FileRef, ImageFailure, ImageInput, ImageRef, decode_image_base64,
};
use crate::engine::{Engine, LiveSession};
use crate::turn::PromptAttachment;

/// 上传好的一个文件：这个会话的收据与存下的引用。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StagedFile {
    pub receipt_id: String,
    pub file: FileRef,
}

/// 本机文件的原路径引用：直接指向用户本机磁盘文件，不拷贝进附件库。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalFileRef {
    pub path: String,
    pub name: String,
    pub bytes: u64,
}

/// 附件不对（0.12 的 `session/attachment-invalid`）：`reason` 是稳定的原因码（`FILE_NOT_STAGED` 与附件存储的错误码），
/// 放在 details 里给界面翻译。图片格式出错时附上显示名、声明格式和识别到的格式，旧客户端仍可只读 reason。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct AttachmentInvalid {
    pub reason: &'static str,
    #[serde(skip)]
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) image: Option<ImageFailure>,
}

impl fmt::Display for AttachmentInvalid {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for AttachmentInvalid {}

impl From<AttachmentError> for AttachmentInvalid {
    fn from(error: AttachmentError) -> AttachmentInvalid {
        AttachmentInvalid {
            reason: error.code.as_str(),
            message: error.to_string(),
            image: error.image,
        }
    }
}

impl From<AttachmentInvalid> for RemoteError {
    fn from(invalid: AttachmentInvalid) -> RemoteError {
        let details = json!(invalid);
        RemoteError::new("session/attachment-invalid", invalid.message).with_details(details)
    }
}

impl Engine {
    /// 校验会话存在且允许接收文件附件（子 agent 会话不收文件附件）。
    pub fn ensure_accepts_files(&self, session_id: &str) -> Result<(), RemoteError> {
        let session = self
            .session(session_id)?
            .ok_or_else(|| crate::remote::not_found(session_id))?;
        if session.state.lock().unwrap().header.origin.is_some() {
            return Err(RemoteError::new(
                "subagent/attachment-invalid",
                "subagent conversations do not accept file uploads",
            )
            .with_details(json!({ "reason": "SUBAGENT_FILE_UNSUPPORTED" })));
        }
        Ok(())
    }

    /// 分块存下一个文件并发这个会话的收据（0.12 的 uploadStream）：整个文件不进内存，同样的内容只存一份。
    ///
    /// 会话要已经有了（新对话先 `session.create`）；子 agent 的会话不收上传，同 0.12。失败时给界面的错误：
    /// 没有这个会话、`subagent/attachment-invalid`、存储失败时的 `session/attachment-invalid`（附件存储的错误码）。
    pub async fn upload_file<S, E>(
        &self,
        session_id: &str,
        chunks: S,
        name: Option<&str>,
    ) -> Result<StagedFile, RemoteError>
    where
        S: Stream<Item = Result<Vec<u8>, E>>,
        E: Into<anyhow::Error>,
    {
        self.ensure_accepts_files(session_id)?;
        let session = self
            .session(session_id)?
            .ok_or_else(|| crate::remote::not_found(session_id))?;
        let store = self
            .ctx
            .get(ATTACHMENTS)
            .ok_or_else(|| RemoteError::internal("the attachment store is not provided"))?;
        let file = store
            .save_file_stream(chunks, name)
            .await
            .map_err(AttachmentInvalid::from)?;
        let receipt_id = crate::turn::uuid();
        session
            .state
            .lock()
            .unwrap()
            .staged_files
            .insert(receipt_id.clone(), file.clone());
        Ok(StagedFile { receipt_id, file })
    }
}

impl LiveSession {
    /// 收据换成存下的文件，按给的顺序（同一张收据出现两次就是两个文件块）。有一张不是这个会话的就整个被拒。
    pub(crate) fn staged_files(
        &self,
        receipts: &[&str],
    ) -> Result<Vec<FileRef>, AttachmentInvalid> {
        let state = self.state.lock().unwrap();
        receipts
            .iter()
            .map(|receipt| {
                state
                    .staged_files
                    .get(*receipt)
                    .cloned()
                    .ok_or_else(|| AttachmentInvalid {
                        reason: "FILE_NOT_STAGED",
                        message: "File was not uploaded for this session.".into(),
                        image: None,
                    })
            })
            .collect()
    }

    /// 发送交给了会话：这些收据作废。
    pub(crate) fn retire_staged_files(&self, receipts: &[&str]) {
        let mut state = self.state.lock().unwrap();
        for receipt in receipts {
            state.staged_files.remove(*receipt);
        }
    }
}

/// 发送里的本地文件原路径引用：仅本机调用允许；逐一校验绝对路径与普通文件属性，不读内容也不拷贝。
pub(crate) async fn admit_local_files(
    attachments: &[PromptAttachment],
    allow_local_files: bool,
) -> Result<Vec<LocalFileRef>, AttachmentInvalid> {
    let mut resolved = Vec::new();
    for attachment in attachments {
        let PromptAttachment::LocalFile { path, name } = attachment else {
            continue;
        };
        if !allow_local_files {
            return Err(AttachmentInvalid {
                reason: "LOCAL_FILE_UNSUPPORTED",
                message:
                    "Local file path references are only accepted from the local desktop client."
                        .into(),
                image: None,
            });
        }
        let path_ref = Path::new(path);
        if path.is_empty() || !path_ref.is_absolute() {
            return Err(AttachmentInvalid {
                reason: "INVALID_ATTACHMENT_REF",
                message: format!("Local file path must be absolute: {path}"),
                image: None,
            });
        }
        let metadata = tokio::fs::metadata(path_ref)
            .await
            .map_err(|error| AttachmentInvalid {
                reason: "ATTACHMENT_NOT_FOUND",
                message: format!("Cannot read local file \"{path}\": {error}"),
                image: None,
            })?;
        if !metadata.is_file() {
            return Err(AttachmentInvalid {
                reason: "INVALID_ATTACHMENT_REF",
                message: format!("Local file path is not a regular file: {path}"),
                image: None,
            });
        }
        let display_name = name
            .as_deref()
            .filter(|value| !value.trim().is_empty())
            .map(str::to_owned)
            .or_else(|| {
                path_ref
                    .file_name()
                    .map(|segment| segment.to_string_lossy().into_owned())
            })
            .unwrap_or_default();
        resolved.push(LocalFileRef {
            path: path.clone(),
            name: display_name,
            bytes: metadata.len(),
        });
    }
    Ok(resolved)
}

/// 发送里的图片（0.12 的 admitPromptContent）：先全部解出 base64，再整批准入、规范化、存下，按发送里的顺序返回引用。
pub(crate) async fn admit_images(
    engine: &Engine,
    attachments: &[PromptAttachment],
) -> anyhow::Result<Vec<ImageRef>> {
    let mut inputs = Vec::new();
    for attachment in attachments {
        if let PromptAttachment::Image {
            media_type,
            data,
            name,
        } = attachment
        {
            inputs.push(ImageInput {
                data: decode_image_base64(data).map_err(AttachmentInvalid::from)?,
                media_type: media_type.clone(),
                name: name.clone(),
            });
        }
    }
    let store = engine
        .ctx
        .get(ATTACHMENTS)
        .ok_or_else(|| anyhow::anyhow!("the attachment store is not provided"))?;
    Ok(store
        .save_images(inputs)
        .await
        .map_err(AttachmentInvalid::from)?)
}

/// 会话里引用过的一张图片（0.12 会话服务 attachment 的 referencedImage）：只看第一方事件里声明的内容字段，找到第一个
/// id 相同的图片块。界面读历史图片前先证明这个会话引用了它，不能拿会话去读别的会话的图片。
pub(crate) fn referenced_image(events: &[Value], attachment_id: &str) -> Option<ImageRef> {
    events.iter().find_map(|event| {
        let data = &event["data"];
        let blocks: Vec<&Value> = match event["type"].as_str()? {
            "user/message" | "tool/ptc-dispatch" => vec![&data["content"]],
            "system/message" | "developer/message" | "tool/result" | "team/message/queued" => {
                vec![&data["message"]["content"]]
            }
            "agent/inbox/spliced" => data["inserted"]
                .as_array()?
                .iter()
                .map(|message| &message["content"])
                .collect(),
            "compaction/summary" => vec![&data["summary"], &data["rawOutput"]],
            // 回复里的图片：定稿的内容，再看流里每个块的结束
            "assistant/message" | "assistant/attempt" => {
                let mut blocks = vec![&data["message"]["content"]];
                for record in data["stream"].as_array().into_iter().flatten() {
                    if record["type"] == "chunk" && record["chunk"]["type"] == "block-end" {
                        blocks.push(&record["chunk"]["block"]);
                    }
                }
                blocks
            }
            _ => return None,
        };
        blocks.into_iter().find_map(|content| {
            // 块结束带的是单个块，其余是块的数组
            let candidates: Vec<&Value> = match content {
                Value::Array(items) => items.iter().collect(),
                Value::Object(_) => vec![content],
                _ => Vec::new(),
            };
            candidates.into_iter().find_map(|block| {
                (block["type"] == "image" && block["attachment"]["attachmentId"] == attachment_id)
                    .then(|| serde_json::from_value(block["attachment"].clone()).ok())
                    .flatten()
            })
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn referenced_images_are_found_in_first_party_content() {
        let image = |id: &str| json!({ "type": "image", "attachment": { "attachmentId": id, "mediaType": "image/png", "width": 1, "height": 1, "bytes": 1 } });
        let events = vec![
            json!({ "type": "user/message", "data": { "content": [{ "type": "text", "text": "看" }, image("sha256:a")] } }),
            json!({ "type": "tool/result", "data": { "message": { "content": [image("sha256:b")] } } }),
            json!({ "type": "agent/inbox/spliced", "data": { "inserted": [{ "content": [image("sha256:c")] }] } }),
            json!({ "type": "assistant/attempt", "data": { "stream": [{ "type": "chunk", "chunk": { "type": "block-end", "block": image("sha256:d") } }] } }),
            // 插件自己的事件不看
            json!({ "type": "plugin:x/record", "data": { "content": [image("sha256:e")] } }),
        ];
        for id in ["sha256:a", "sha256:b", "sha256:c", "sha256:d"] {
            assert_eq!(referenced_image(&events, id).unwrap().attachment_id, id);
        }
        assert!(referenced_image(&events, "sha256:e").is_none());
        assert!(referenced_image(&events, "sha256:z").is_none());
    }

    #[tokio::test]
    async fn admit_local_files_validates_desktop_origin_and_regular_absolute_paths() {
        let dir = tempfile::tempdir().unwrap();
        let file_path = dir.path().join("huge.tar.gz");
        std::fs::write(&file_path, b"payload").unwrap();
        let abs = file_path.to_string_lossy().into_owned();

        // 本机桌面端合法绝对文件：通过，不拷贝且记录字节数
        let admitted = admit_local_files(
            &[PromptAttachment::LocalFile {
                path: abs.clone(),
                name: Some("huge.tar.gz".into()),
            }],
            true,
        )
        .await
        .unwrap();
        assert_eq!(
            admitted,
            vec![LocalFileRef {
                path: abs.clone(),
                name: "huge.tar.gz".into(),
                bytes: 7,
            }]
        );

        // 远程控制端（allow_local_files = false）严禁使用 LocalFile
        let err = admit_local_files(
            &[PromptAttachment::LocalFile {
                path: abs,
                name: None,
            }],
            false,
        )
        .await
        .unwrap_err();
        assert_eq!(err.reason, "LOCAL_FILE_UNSUPPORTED");

        // 相对路径和目录均被拒绝
        let err = admit_local_files(
            &[PromptAttachment::LocalFile {
                path: "relative.txt".into(),
                name: None,
            }],
            true,
        )
        .await
        .unwrap_err();
        assert_eq!(err.reason, "INVALID_ATTACHMENT_REF");

        let err = admit_local_files(
            &[PromptAttachment::LocalFile {
                path: dir.path().to_string_lossy().into_owned(),
                name: None,
            }],
            true,
        )
        .await
        .unwrap_err();
        assert_eq!(err.reason, "INVALID_ATTACHMENT_REF");
    }
}
