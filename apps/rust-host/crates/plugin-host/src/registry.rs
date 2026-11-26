//! 插件下载源（docs/features/ts-plugin-market.md 的「下载源」）：npmmirror（默认）或 npm 官方源，设置页「网络」切换。数据源
//! 从市场安装也用它（经 [`ftai_ext::npm::NPM_REGISTRY`]，docs/features/data-source-market.md）。
//!
//! - 选择记在插件目录的 [`REGISTRY_FILE`]（同 `disabled.json`），切换后下一次安装就用新源，不重启宿主；profile 的插件目录跟着
//!   用户插件目录的这份设置。
//! - 开发用的源（组合给的 `packages.registry`，即 `FTAI_PLUGIN_REGISTRY`）优先：给了时以它为准，设置照记、不生效。
//! - 换源不影响已装的插件，见 [`ftai_plugin_packages::Installer::set_registry`]。

use std::path::Path;

use ftai_atomic_write::{WriteOptions, write_file_atomic};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// 插件目录里记下载源选择的文件。
const REGISTRY_FILE: &str = "registry.json";

/// 插件下载源。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum PluginRegistry {
    /// npmmirror：国内访问稳定，默认。
    #[default]
    Npmmirror,
    /// npm 官方源。
    Npmjs,
}

impl PluginRegistry {
    /// 源地址（以 `/` 结尾）。
    pub fn url(self) -> &'static str {
        match self {
            PluginRegistry::Npmmirror => ftai_ext::npm::DEFAULT_NPM_REGISTRY,
            PluginRegistry::Npmjs => "https://registry.npmjs.org/",
        }
    }
}

/// 文件里的样子：`{ "registry": "npmmirror" }`。
#[derive(Serialize, Deserialize)]
struct Saved {
    registry: PluginRegistry,
}

/// 记下的选择；文件不在或读不懂时是默认的 npmmirror（下载源不是安全边界）。
pub(crate) fn read(dir: &Path) -> PluginRegistry {
    std::fs::read(dir.join(REGISTRY_FILE))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Saved>(&bytes).ok())
        .map(|saved| saved.registry)
        .unwrap_or_default()
}

/// 记下选择。
pub(crate) fn write(dir: &Path, registry: PluginRegistry) -> anyhow::Result<()> {
    write_file_atomic(
        &dir.join(REGISTRY_FILE),
        &serde_json::to_vec_pretty(&Saved { registry })?,
        WriteOptions {
            mode: 0o644,
            dir_mode: None,
        },
    )?;
    Ok(())
}

/// 实际用的源：开发用的源优先，否则是 `settings_dir`（用户插件目录）里记下的选择。
pub(crate) fn effective(dev_override: Option<&str>, settings_dir: &Path) -> String {
    match dev_override {
        Some(registry) => registry.to_owned(),
        None => read(settings_dir).url().to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_to_npmmirror_and_remembers_the_choice() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(read(dir.path()), PluginRegistry::Npmmirror);
        assert_eq!(
            effective(None, dir.path()),
            "https://registry.npmmirror.com/"
        );

        write(dir.path(), PluginRegistry::Npmjs).unwrap();
        assert_eq!(read(dir.path()), PluginRegistry::Npmjs);
        assert_eq!(effective(None, dir.path()), "https://registry.npmjs.org/");
        // 开发用的源优先，设置照记
        assert_eq!(
            effective(Some("http://127.0.0.1:4873/"), dir.path()),
            "http://127.0.0.1:4873/"
        );

        std::fs::write(dir.path().join(REGISTRY_FILE), b"not json").unwrap();
        assert_eq!(read(dir.path()), PluginRegistry::Npmmirror);
    }
}
