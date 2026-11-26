//! 导入单元的预期失败（同 0.12 的 `ImportError`）：`code` 是稳定的错误码（记进台账，界面按它翻译），`message` 只作详情。
//! 单元的其他错误记为 `unexpected`。

use crate::types::ImportFailure;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImportError {
    pub code: String,
    pub message: String,
}

impl ImportError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> ImportError {
        ImportError {
            code: code.into(),
            message: message.into(),
        }
    }

    /// 不是预期的失败（同 0.12：不是 `ImportError` 的异常记为 `unexpected`，说明取异常的文字）。
    pub fn unexpected(error: impl std::fmt::Display) -> ImportError {
        ImportError::new("unexpected", error.to_string())
    }

    pub fn failure(&self) -> ImportFailure {
        ImportFailure {
            code: self.code.clone(),
            message: self.message.clone(),
        }
    }
}

impl std::fmt::Display for ImportError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} ({})", self.message, self.code)
    }
}

impl std::error::Error for ImportError {}

/// 宿主服务报的错不是导入的预期失败（同 0.12：插件抛的异常记为 `unexpected`，说明取它的 message）；要按错误码区分的由调用方
/// 先认出来。
impl From<ftai_remote::RemoteError> for ImportError {
    fn from(error: ftai_remote::RemoteError) -> ImportError {
        ImportError::unexpected(error.message)
    }
}

/// 路径不存在（或中间某一段不是目录）：用户的项目目录可能已被删除或移走（同 0.12 的 `isMissingPath`）。
pub fn is_missing_path(error: &std::io::Error) -> bool {
    error.kind() == std::io::ErrorKind::NotFound
        || error.kind() == std::io::ErrorKind::NotADirectory
}
