//! 项目记忆放在哪：`$FTAI_HOME/memories/<项目 slug>/`。slug 的算法逐字照旧版 `ftai_memories_read::project_slug`（0.12 的
//! slug.ts 同），新旧版本由此找到同一份记忆：整条路径里 ASCII 字母、数字、`_`、`-` 原样保留，其余连续的字符合成一个 `-`，
//! 去掉末尾的 `-`；空了是 `root`；超过 180 个字符时截断并接上整条路径 UTF-8 字节的 64 位 FNV-1a 哈希。

use std::path::{Path, PathBuf};

const MAX_READABLE_SLUG_LENGTH: usize = 180;
const MAX_ACCOUNT_SLOT_LENGTH: usize = 80;
const FNV_OFFSET_BASIS: u64 = 0xcbf2_9ce4_8422_2325;
const FNV_PRIME: u64 = 0x0000_0100_0000_01b3;

/// 未登录 FtAi 账号时使用的本地全局记忆槽位，与已登录账号（`u-*`）严格隔离。
pub const LOCAL_ACCOUNT_SLOT: &str = "local";

/// 64 位 FNV-1a，输出 16 位十六进制。
fn fnv1a(text: &str) -> String {
    let hash = text.bytes().fold(FNV_OFFSET_BASIS, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(FNV_PRIME)
    });
    format!("{hash:016x}")
}

/// 由项目的绝对路径得出 slug（同名仓库放在不同目录下时互不相同）。slug 只含 ASCII，按字节截断即按字符截断。
pub fn project_slug(project_path: &str) -> String {
    let mut slug = String::new();
    let mut previous_was_separator = false;
    for ch in project_path.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' {
            slug.push(ch);
            previous_was_separator = false;
        } else if !previous_was_separator {
            slug.push('-');
            previous_was_separator = true;
        }
    }
    let slug = slug.trim_end_matches('-');
    if slug.is_empty() {
        return "root".to_owned();
    }
    if slug.len() <= MAX_READABLE_SLUG_LENGTH {
        return slug.to_owned();
    }
    format!(
        "{}-{}",
        slug[..MAX_READABLE_SLUG_LENGTH].trim_end_matches('-'),
        fnv1a(project_path)
    )
}

/// 一个项目的记忆目录。路径按 UTF-8 取（同 0.12 的字符串路径；不是 UTF-8 的部分换成替换字符，只影响 slug）。
pub fn memory_root(ftai_home: &Path, project_path: &Path) -> PathBuf {
    ftai_home
        .join("memories")
        .join(project_slug(&project_path.to_string_lossy()))
}

/// 由 FtAi 用户 id 生成账号级记忆槽位目录名；未登录或为空时落入 `local`。
/// 已登录账号统一带 `u-` 前缀，永远不会与 `local` 碰撞，也不含路径分隔符。
pub fn account_slot(user_id: Option<&str>) -> String {
    let Some(raw) = user_id.map(str::trim).filter(|id| !id.is_empty()) else {
        return LOCAL_ACCOUNT_SLOT.to_owned();
    };
    let clean = raw.len() <= MAX_ACCOUNT_SLOT_LENGTH
        && raw
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-');
    if clean {
        return format!("u-{raw}");
    }
    let prefix = project_slug(raw);
    let prefix = if prefix.len() > MAX_ACCOUNT_SLOT_LENGTH {
        prefix[..MAX_ACCOUNT_SLOT_LENGTH].trim_end_matches('-')
    } else {
        prefix.as_str()
    };
    format!("u-{prefix}-{}", fnv1a(raw))
}

/// 账号级全局记忆目录：`$FTAI_HOME/account-memories/<slot>/`，与 `$FTAI_HOME/memories/<slug>/` 物理隔离。
pub fn account_memory_root(ftai_home: &Path, user_id: Option<&str>) -> PathBuf {
    ftai_home
        .join("account-memories")
        .join(account_slot(user_id))
}

/// 备份与整理元数据用的目录键：由记忆根目录路径规范化生成，确保不同作用域与项目互不冲突。
pub fn scope_state_key(root: &Path) -> String {
    project_slug(&root.to_string_lossy())
}
