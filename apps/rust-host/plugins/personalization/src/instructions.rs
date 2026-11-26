//! 设置页的「自定义指令」：读写宿主数据目录里的 `AGENTS.md`。
//!
//! 这个文件就是 Agent 核心工作区说明里的用户全局说明（crates/agent/src/instructions.rs）：每个对话第一步之前交给模型，
//! 改了之后下一步给新内容，所以这里只管读写文件，不另注入提示词。共享目录的 `~/.agents/AGENTS.md` 也会交给模型，
//! 这里只读出它在不在，让设置页说明还有一份在生效，不编辑它（那是别的工具也在用的文件）。
//!
//! - 上限 [`MAX_CHARS`] 个字符：工作区说明整条消息有 64 KiB 的预算，超出时先略去最宽的一层，也就是这份个人说明。限在
//!   8000 字符（中文约 24 KB）以内，给项目里的说明留出余地，不会因为个人说明太长被整份略去。
//! - 清空即删除文件：没有文件就没有这一层说明，不留一个空文件。
//! - 读取跟随符号链接（同工作区说明）；写入不跟随：路径是链接或目录时拒绝写入，免得替换掉用户自己链接过去的文件。

use std::path::Path;

use ftai_atomic_write::{WriteOptions, write_file_atomic};
use serde::Serialize;
use ts_rs::TS;

pub const FILE_NAME: &str = "AGENTS.md";
/// 个人说明的字符数上限（Unicode 标量值，与界面的计数一致）。
pub const MAX_CHARS: usize = 8_000;
/// 读取时的字节上限：超过时不读（手改出的超大文件），按超长报给界面。
const MAX_READ_BYTES: u64 = 1_048_576;

/// 个人说明的当前内容。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct UserInstructions {
    /// 文件的绝对路径（设置页用来在文件管理器里显示）。
    pub path: String,
    /// 没有文件时为空串。
    pub content: String,
    /// 保存时允许的最多字符数。
    pub max_chars: u32,
    /// 共享目录里同样生效的 `AGENTS.md`：存在且有内容时给出它的路径。
    #[ts(optional)]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub shared_path: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InstructionsError {
    /// 超过上限（读到的或要写的）。
    TooLong,
    /// 路径是符号链接、目录等，不是普通文件。
    NotFile,
    /// 读写失败。
    Io(String),
}

/// 路径上是不是普通文件：`follow` 时跟随符号链接（读），否则链接本身也算不是普通文件（写）。没有文件时为 false。
fn regular_or_missing(path: &Path, follow: bool) -> Result<bool, InstructionsError> {
    let metadata = if follow {
        std::fs::metadata(path)
    } else {
        std::fs::symlink_metadata(path)
    };
    match metadata {
        Ok(metadata) if metadata.is_file() => Ok(true),
        Ok(_) => Err(InstructionsError::NotFile),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(InstructionsError::Io(error.to_string())),
    }
}

/// 共享目录的说明是否在生效：读得到，且去掉首尾空白后有内容。
fn shared_path(agents_home: &Path) -> Option<String> {
    let path = agents_home.join(FILE_NAME);
    let text = std::fs::read_to_string(&path).ok()?;
    (!text.trim().is_empty()).then(|| path.to_string_lossy().into_owned())
}

pub fn read(host_home: &Path, agents_home: &Path) -> Result<UserInstructions, InstructionsError> {
    let path = host_home.join(FILE_NAME);
    let content = if regular_or_missing(&path, true)? {
        let size = std::fs::metadata(&path)
            .map_err(|error| InstructionsError::Io(error.to_string()))?
            .len();
        if size > MAX_READ_BYTES {
            return Err(InstructionsError::TooLong);
        }
        let bytes =
            std::fs::read(&path).map_err(|error| InstructionsError::Io(error.to_string()))?;
        String::from_utf8_lossy(&bytes).into_owned()
    } else {
        String::new()
    };
    Ok(UserInstructions {
        path: path.to_string_lossy().into_owned(),
        content,
        max_chars: MAX_CHARS as u32,
        shared_path: shared_path(agents_home),
    })
}

pub fn write(host_home: &Path, content: &str) -> Result<(), InstructionsError> {
    let path = host_home.join(FILE_NAME);
    let exists = regular_or_missing(&path, false)?;
    if content.trim().is_empty() {
        if exists {
            std::fs::remove_file(&path)
                .map_err(|error| InstructionsError::Io(error.to_string()))?;
        }
        return Ok(());
    }
    if content.chars().count() > MAX_CHARS {
        return Err(InstructionsError::TooLong);
    }
    write_file_atomic(
        &path,
        content.as_bytes(),
        WriteOptions {
            mode: 0o600,
            dir_mode: Some(0o700),
        },
    )
    .map_err(|error| InstructionsError::Io(error.to_string()))
}
