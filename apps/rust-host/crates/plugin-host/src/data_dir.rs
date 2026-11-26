//! TS 插件在本机的两个目录，都按包名编码成一段目录名：
//!
//! - 数据目录 `$FTAI_HOST_HOME/plugin-data/<编码后的包名>/`：用户数据，存储域与配置文档也在里面（插件进程里的
//!   `ctx.storageDomain`、`ctx.settings`）。与核心的 `$FTAI_HOST_HOME/storages/` 分开，插件碰不到核心的域。卸载插件时默认
//!   留下，用户在卸载确认里勾选时才删（[`crate::storage`]）。
//! - 缓存目录 `$FTAI_HOST_HOME/plugin-cache/<编码后的包名>/`：插件能重新得到的内容（下载的运行包等），卸载时一定删。

use std::fmt::Write;
use std::path::{Path, PathBuf};

/// Windows 不能作文件名的设备名。
const WINDOWS_DEVICES: &[&str] = &[
    "con", "prn", "aux", "nul", "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8",
    "com9", "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
];

fn percent(encoded: &mut String, byte: u8) {
    write!(encoded, "%{byte:02X}").expect("writing to a string does not fail");
}

/// 包名编码成一段目录名，不同的包名一定是不同的目录：只留小写字母、数字、`-`、`_`，其余字节写成 `%XX`。大写也编码（大小写
/// 不敏感的文件系统上 `A` 与 `a` 是同一个目录），`.` 也编码（`..` 不能是一段路径，结尾的点在 Windows 上会被去掉）。
fn dir_name(name: &str) -> String {
    let mut encoded = String::with_capacity(name.len());
    for byte in name.bytes() {
        match byte {
            b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' => encoded.push(char::from(byte)),
            _ => percent(&mut encoded, byte),
        }
    }
    if WINDOWS_DEVICES.contains(&encoded.as_str()) {
        let rest = encoded.split_off(1);
        let first = encoded.as_bytes()[0];
        encoded.clear();
        percent(&mut encoded, first);
        encoded.push_str(&rest);
    }
    encoded
}

/// `data_home` 是宿主数据目录。
pub(crate) fn plugin_data_root(data_home: &Path) -> PathBuf {
    data_home.join("plugin-data")
}

pub(crate) fn plugin_cache_root(data_home: &Path) -> PathBuf {
    data_home.join("plugin-cache")
}

/// `root` 是 [`plugin_data_root`] 或 [`plugin_cache_root`]。
pub(crate) fn plugin_data_dir(root: &Path, name: &str) -> PathBuf {
    root.join(dir_name(name))
}

/// 目录名还原成包名；不是 [`dir_name`] 编出来的（如 `.removing`、手放进去的目录）为 None。编码是单射，还原后再编一次与原名
/// 相同才算，`%2f` 这样的小写写法也不认。
pub(crate) fn package_name(dir: &str) -> Option<String> {
    let bytes = dir.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' {
            let hex = std::str::from_utf8(bytes.get(index + 1..index + 3)?).ok()?;
            decoded.push(u8::from_str_radix(hex, 16).ok()?);
            index += 3;
        } else {
            decoded.push(bytes[index]);
            index += 1;
        }
    }
    let name = String::from_utf8(decoded).ok()?;
    (!name.is_empty() && dir_name(&name) == dir).then_some(name)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn package_names_become_one_safe_path_segment() {
        assert_eq!(dir_name("@ftai/plugin-foo"), "%40ftai%2Fplugin-foo");
        assert_eq!(dir_name("plain_name-1"), "plain_name-1");
        // 走不出数据目录
        for name in ["..", "../../storages", "a/../b", "..\\x", "/etc", "C:\\x"] {
            let encoded = dir_name(name);
            assert!(
                !encoded.contains(['/', '\\', ':', '.']),
                "{name} -> {encoded}"
            );
        }
    }

    #[test]
    fn distinct_names_stay_distinct_on_every_file_system() {
        // 大小写不敏感的文件系统
        assert_ne!(
            dir_name("Plugin").to_lowercase(),
            dir_name("plugin").to_lowercase()
        );
        // 已经像编码结果的名字
        assert_ne!(dir_name("%40a"), dir_name("@a"));
        // Windows 的设备名
        assert_eq!(dir_name("nul"), "%6Eul");
        assert_ne!(dir_name("nul"), dir_name("%6Eul"));
        assert_eq!(dir_name("nul1"), "nul1");
    }

    #[test]
    fn dir_names_decode_back_to_package_names() {
        for name in [
            "@ftai/plugin-open-design",
            "nul",
            "Plugin.X",
            "plain_name-1",
            "中文",
        ] {
            assert_eq!(package_name(&dir_name(name)).as_deref(), Some(name));
        }
        // 不是编出来的目录名
        for dir in [".removing", "%2fx", "%4", "%zz", "a.b", ""] {
            assert_eq!(package_name(dir), None, "{dir}");
        }
    }

    #[test]
    fn data_dirs_are_apart_from_the_core_domains() {
        let root = plugin_data_root(Path::new("/home"));
        assert_eq!(root, Path::new("/home/plugin-data"));
        // 名叫 storages 的插件也碰不到 `$FTAI_HOST_HOME/storages/`
        assert_eq!(
            plugin_data_dir(&root, "storages"),
            Path::new("/home/plugin-data/storages")
        );
    }
}
