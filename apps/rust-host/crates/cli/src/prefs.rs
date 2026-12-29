//! 命令行自己的偏好：现在只有界面语言。存在数据目录的 `cli.json` 里，宿主不读它。
//!
//! 数据目录与宿主同一条规则（crates/host/src/lib.rs 的 `data_home`）：`FTAI_HOST_HOME`，没有时 `~/.ftai/harness`。命令行不
//! 引用宿主的代码，这条规则在这里照写一份；两边不一致时语言存到别处，只是下次再问一次。

use std::path::PathBuf;

use serde_json::{Value, json};

use crate::messages::Lang;

/// 语言的覆盖：环境变量。不以 `FTAI_` 开头：那一族会被抄进开机自动运行的服务文件（`ftai_linux_setup::autostart`），宿主也按它们比对构建。
pub const LANG_VARIABLE: &str = "FTAICLI_LANG";

fn file() -> Option<PathBuf> {
    let home = match std::env::var_os("FTAI_HOST_HOME").filter(|home| !home.is_empty()) {
        Some(home) => PathBuf::from(home),
        None => {
            PathBuf::from(std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE"))?)
                .join(".ftai")
                .join("harness")
        }
    };
    Some(home.join("cli.json"))
}

/// 存下的语言；没存过、读不出或认不出时为 None。
pub fn language() -> Option<Lang> {
    let bytes = std::fs::read(file()?).ok()?;
    let prefs: Value = serde_json::from_slice(&bytes).ok()?;
    Lang::parse(prefs["language"].as_str()?)
}

/// 存下语言。数据目录可能还没建（第一次运行、宿主还没起来过）。
pub fn set_language(lang: Lang) -> anyhow::Result<()> {
    let file = file().ok_or_else(|| anyhow::anyhow!("cannot locate the home directory"))?;
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir)?;
    }
    std::fs::write(file, json!({ "language": lang.code() }).to_string())?;
    Ok(())
}
