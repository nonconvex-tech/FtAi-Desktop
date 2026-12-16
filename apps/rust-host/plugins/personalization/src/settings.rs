//! `FTAI_HOST_HOME/personalization.json`：回复风格与 Git 提交署名。
//!
//! ```json
//! { "baseStyle": "candid", "warmth": "less", "enthusiasm": "default", "headersAndLists": "more", "emoji": "less", "gitCommitAttribution": true }
//! ```
//!
//! 没有这个文件、或缺某一项时按「默认」。文件存在却读不了、不是这个形状（含不认识的取值）时报错：不猜用户选了什么，
//! 这时提示词里不带风格段，设置页显示读取失败，再保存一次就整份覆盖。

use std::path::Path;

use ftai_atomic_write::{WriteOptions, write_file_atomic};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// 基础风格与语气。`Default` 不改变模型平时的写法。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum BaseStyle {
    #[default]
    Default,
    Professional,
    Friendly,
    Candid,
    Efficient,
}

/// 一项特征的程度：比平时少、平时（不注入）、比平时多。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum TraitLevel {
    Less,
    #[default]
    Default,
    More,
}

/// 个性化设置。回复风格全部为默认时提示词里没有风格段。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
pub struct Personalization {
    pub base_style: BaseStyle,
    /// 亲切程度。
    pub warmth: TraitLevel,
    /// 热情程度。
    pub enthusiasm: TraitLevel,
    /// 标题和列表。
    pub headers_and_lists: TraitLevel,
    /// 表情符号。
    pub emoji: TraitLevel,
    // 在 Git 提交说明中添加共同作者署名。
    pub git_commit_attribution: bool,
}

impl Default for Personalization {
    fn default() -> Self {
        // 旧版文件不含此项，与从未保存过设置的用户使用同一个默认值。
        Self {
            base_style: BaseStyle::default(),
            warmth: TraitLevel::default(),
            enthusiasm: TraitLevel::default(),
            headers_and_lists: TraitLevel::default(),
            emoji: TraitLevel::default(),
            git_commit_attribution: true,
        }
    }
}

/// 设置文件存在却读不了，或内容不合法。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SettingsError(pub String);

impl std::fmt::Display for SettingsError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for SettingsError {}

pub fn read_settings(path: &Path) -> Result<Personalization, SettingsError> {
    let text = match std::fs::read_to_string(path) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(Personalization::default());
        }
        Err(error) => {
            return Err(SettingsError(format!(
                "cannot read {}: {error}",
                path.display()
            )));
        }
    };
    serde_json::from_str(&text)
        .map_err(|error| SettingsError(format!("{} is not valid: {error}", path.display())))
}

/// 整份写入：设置只由本插件写，不保留文件里别的内容。
pub fn write_settings(path: &Path, settings: &Personalization) -> anyhow::Result<()> {
    let text = format!("{}\n", serde_json::to_string_pretty(settings)?);
    write_file_atomic(
        path,
        text.as_bytes(),
        WriteOptions {
            mode: 0o600,
            dir_mode: Some(0o700),
        },
    )?;
    Ok(())
}
