//! 按日志里的记录读一个文件轮次开始与结束时的内容，同 0.12 的 `contents.ts`（取代上游只在会话存活期间有效的内存对比）。
//!
//! 内容从记录所属会话的存储读（分叉出的会话复制了记录，指向原会话），快照经存储里的裸仓库读，不依赖工作区还在。
//! 对比由界面计算：界面的 diff 视图本来就要两侧全文（展开未改动的行、富预览）。

use std::path::{Path, PathBuf};

use crate::git::{GitRunner, SnapshotObjects, blob_text, tree_blob};
use crate::types::{
    RecordedChanges, RecordedFile, WorkspaceContentSource, WorkspaceFileContents, WorkspaceFileSide,
};

/// git 判断二进制时检查的字符数，与副本的判断一致。
const BINARY_PROBE_CHARS: usize = 8000;

/// 会话在存储根目录下的目录；id 含不允许的字符时为 None（日志里的值不能把路径带出存储根目录）。
pub fn session_directory(root: &Path, session_id: &str) -> Option<PathBuf> {
    let mut chars = session_id.chars();
    let valid = session_id.len() <= 128
        && chars.next().is_some_and(|c| c.is_ascii_alphanumeric())
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-')
        && session_id != "."
        && session_id != "..";
    valid.then(|| root.join(session_id))
}

/// 副本按内容的 SHA-1 命名。
fn capture_id(id: &str) -> bool {
    id.len() == 40
        && id
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

/// 前 8000 个字符里含 NUL 时按二进制处理，与 git 的判断一致。
fn classify(text: String) -> WorkspaceFileSide {
    if text.chars().take(BINARY_PROBE_CHARS).any(|c| c == '\0') {
        WorkspaceFileSide::Binary
    } else {
        WorkspaceFileSide::Text { text }
    }
}

/// 读取依赖的宿主能力与上限。
pub struct ContentsEnvironment<'a> {
    /// 存储根目录（`FTAI_HOST_HOME/workspace-changes`）。
    pub root: &'a Path,
    /// 没有 git 时为 None，快照的一侧读不出来。
    pub git: Option<&'a GitRunner>,
    /// 与记录时相同的单文件上限。
    pub max_file_bytes: usize,
}

/// 读一侧；存储里已经找不到（副本被删、快照引用的对象被仓库清理）时为 None。
async fn read_side(
    source: &WorkspaceContentSource,
    file: &RecordedFile,
    directory: &Path,
    objects: Option<&str>,
    env: &ContentsEnvironment<'_>,
) -> Result<Option<WorkspaceFileSide>, String> {
    Ok(match source {
        WorkspaceContentSource::Absent => Some(WorkspaceFileSide::Absent),
        WorkspaceContentSource::Oversized => Some(WorkspaceFileSide::Oversized),
        WorkspaceContentSource::Unavailable => None,
        WorkspaceContentSource::Capture { id, binary } => {
            if !capture_id(id) {
                return Ok(None);
            }
            if *binary {
                return Ok(Some(WorkspaceFileSide::Binary));
            }
            match std::fs::read(directory.join("captures").join(id)) {
                Ok(bytes) => Some(classify(String::from_utf8_lossy(&bytes).into_owned())),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
                Err(error) => return Err(error.to_string()),
            }
        }
        WorkspaceContentSource::Snapshot { tree, path } => {
            // git 报告为二进制的文件不读内容，与上游一致
            if file.binary == Some(true) {
                return Ok(Some(WorkspaceFileSide::Binary));
            }
            let (Some(git), Some(objects)) = (env.git, objects) else {
                return Ok(None);
            };
            let snapshots = SnapshotObjects {
                git_dir: directory.join("git"),
                objects: objects.to_owned(),
            };
            let read = async {
                match tree_blob(git, &snapshots, tree, path).await? {
                    None => Ok(WorkspaceFileSide::Absent),
                    Some(blob) if blob.size > env.max_file_bytes as u64 => {
                        Ok(WorkspaceFileSide::Oversized)
                    }
                    Some(blob) => Ok(classify(
                        blob_text(git, &snapshots, &blob.oid, env.max_file_bytes).await?,
                    )),
                }
            };
            match read.await {
                Ok(side) => Some(side),
                // 存储或仓库的对象库已经不在、对象被清理：内容读不出来，按不可用处理
                Err(error) => {
                    let error: String = error;
                    tracing::warn!("workspace-changes: cannot read {path} from {tree}: {error}");
                    None
                }
            }
        }
    })
}

/// 读记录里一个文件两侧的内容；记录不认识、下标越界或内容已经读不出来时为 None。
pub async fn read_file_contents(
    record: &serde_json::Value,
    index: i64,
    env: &ContentsEnvironment<'_>,
) -> Result<Option<WorkspaceFileContents>, String> {
    let Ok(record) = serde_json::from_value::<RecordedChanges>(record.clone()) else {
        return Ok(None);
    };
    let Ok(index) = usize::try_from(index) else {
        return Ok(None);
    };
    let Some(file) = record.files.get(index) else {
        return Ok(None);
    };
    let Ok(file) = serde_json::from_value::<RecordedFile>(file.clone()) else {
        return Ok(None);
    };
    let Some(directory) = session_directory(env.root, &record.store.session) else {
        return Ok(None);
    };
    let objects = record.store.objects.as_deref();
    let before = read_side(&file.before, &file, &directory, objects, env).await?;
    let after = read_side(&file.after, &file, &directory, objects, env).await?;
    Ok(match (before, after) {
        (Some(before), Some(after)) => Some(WorkspaceFileContents { before, after }),
        _ => None,
    })
}
