//! 命令行里操作或查看界面的成分：经 osascript 让 System Events 模拟键鼠或读界面、screencapture 截屏、cliclick 这类模拟
//! 键鼠的命令。这些归电脑操控，bash 工具一律不许做，与权限模式、审批策略、提权申请和用户的允许规则都无关。
//!
//! 纯函数，不读文件：osascript 在命令文本之外要读的脚本由调用方按工作目录找到、读出内容后再交给
//! [`ui_automation_in_script`]。

use crate::shell_words::ShellDialect;

/// 命令里经 shell 操作或查看界面的成分（归电脑操控，命令行不许做）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UiAutomation {
    /// osascript / osacompile 的脚本点名 System Events（名字或包标识）
    SystemEvents,
    /// screencapture
    ScreenCapture,
    /// cliclick 这类专门模拟键鼠的命令
    InputTool,
    /// osascript 要执行的脚本读不出、不是文本、不存在或来源看不出
    UncheckableScript,
}

/// 只看命令文本（含拆不开的写法）。
pub fn ui_automation_in_command(command: &str, dialect: ShellDialect) -> Option<UiAutomation> {
    todo!()
}

/// osascript 在命令文本之外读取的脚本。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ExternalScript {
    /// 从文件读：路径照命令里的写法，相对路径由调用方按工作目录解析
    File(String),
    /// 来源看不出（如 `curl … | osascript`）
    Unknown,
}

/// osascript 在命令文本之外要读的脚本（脚本文件参数、`<` 重定向、`cat 文件 |` 管道）；脚本写在命令里的不算。
pub fn osascript_external_scripts(command: &str, dialect: ShellDialect) -> Vec<ExternalScript> {
    todo!()
}

/// 脚本文件内容的判定：点名 System Events 为 Some(SystemEvents)；不是文本（如编译过的脚本）为 Some(UncheckableScript)；
/// 其余 None。
pub fn ui_automation_in_script(source: &[u8]) -> Option<UiAutomation> {
    todo!()
}
