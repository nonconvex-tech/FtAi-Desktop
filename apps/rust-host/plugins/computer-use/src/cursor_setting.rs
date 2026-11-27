//! 画中画：「在屏幕上显示操控光标」开关，存在宿主一侧。
//!
//! 设置页没打开、界面没开着时插件也要按它决定显不显示真实屏幕上的光标，所以不放在界面的偏好里。
//! 存在「总是允许的应用」名单旁边的 `computer-use-settings.json`（`{"showCursor": false}`），默认开：文件不存在、
//! 读不了或内容坏了都按开着算。只管真实屏幕上的光标，画中画画面里的光标不受它影响。
//!
//! 界面经两个远程方法读写（都不对远程控制的控制端放开）：
//! - `ftaiComputerUse.cursorSetting`（调用，无参数）：回 [`CursorSetting`]；
//! - `ftaiComputerUse.setCursorSetting`（调用，参数 [`CursorSetting`]）：写入并回写入后的值；关掉时已显示的光标立刻隐藏
//!   （向小程序发 `cursor.hide`）。写不进去以错误码 `setting_not_saved` 失败，开关不变。

use std::path::{Path, PathBuf};

use ftai_atomic_write::{WriteOptions, write_file_atomic};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// 开关文件的文件名，与「总是允许的应用」名单放在同一个目录。
pub const SETTINGS_FILE: &str = "computer-use-settings.json";

/// 开关的线上形状（读与写共用）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename = "ComputerUseCursorSetting")]
pub struct CursorSetting {
    /// 在屏幕上显示操控光标。默认 true。
    pub show_cursor: bool,
}

/// 开关文件的位置：「总是允许的应用」名单所在目录下的 [`SETTINGS_FILE`]。
pub fn settings_path(app_permissions_path: &Path) -> PathBuf {
    app_permissions_path.with_file_name(SETTINGS_FILE)
}

/// 开关的存取。每次读都现读文件：开关很少改，也免得两个宿主进程（开发版与命令行）各存一份过期的值。
pub struct CursorSettingStore {
    path: PathBuf,
}

impl CursorSettingStore {
    pub fn new(path: PathBuf) -> CursorSettingStore {
        CursorSettingStore { path }
    }

    /// 现在开着没有；文件不存在、读不了或内容坏了都按开着算。
    ///
    /// 坏数据按默认值：开关只管屏幕上画不画光标，读不出来时回到出厂的样子，不能让它挡住电脑操控。
    pub fn show_cursor(&self) -> bool {
        std::fs::read(&self.path)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<CursorSetting>(&bytes).ok())
            .is_none_or(|setting| setting.show_cursor)
    }

    /// 写入开关（原子替换，权限 0600，同「总是允许的应用」名单）。
    pub fn set_show_cursor(&self, show: bool) -> anyhow::Result<()> {
        let mut text = serde_json::to_vec_pretty(&CursorSetting { show_cursor: show })?;
        text.push(b'\n');
        write_file_atomic(
            &self.path,
            &text,
            WriteOptions {
                mode: 0o600,
                dir_mode: Some(0o700),
            },
        )?;
        Ok(())
    }
}
