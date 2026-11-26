//! 会话文件的位置：`$FTAI_HOST_HOME/sessions/<projectKey(cwd)>/<encodeSegment(id)>/session.v4.jsonl.zstd`。
//! 两种编码与 0.12 的 `projectKey`、`encodeSegment` 逐个 UTF-16 码元一致：0.12 只认它自己算出的路径，
//! 放错目录的会话在 0.12 里打不开。

use std::path::{Path, PathBuf};

/// 当前（也是唯一支持的）会话格式版本对应的文件名。
pub const LOG_FILE: &str = "session.v4.jsonl.zstd";
/// 写锁文件（POSIX flock 的对象），从不删除。
pub const LOCK_FILE: &str = "session.lock";
/// 没有 cwd 的会话所在的项目目录。
pub const NO_CWD_DIR: &str = "_no-cwd";

/// 原样保留的字符：字母、数字与 `.`、`_`、`-`。
fn literal(unit: u16) -> bool {
    matches!(unit, 0x30..=0x39 | 0x41..=0x5A | 0x61..=0x7A | 0x2E | 0x5F | 0x2D)
}

fn escape(unit: u16, out: &mut String) {
    out.push_str(&format!("~{unit:04X}"));
}

/// 目录名的上限（同 0.12，按 UTF-16 码元计；截断可能切开一个转义）。
const MAX_KEY_UNITS: usize = 251;

/// 工作目录对应的项目目录名：`/`、`\`、`:` 变成 `-` 并合并连续的分隔符，其余不能原样保留的码元写成 `~XXXX`，
/// 去掉开头的 `-`，空的写 `root`，截到 251 个字符，前后加 `--`。有损：两个目录可能落进同一个项目目录。
pub fn project_key(cwd: &str) -> String {
    let mut key = String::new();
    let mut previous_separator = false;
    for unit in cwd.encode_utf16() {
        if matches!(unit, 0x2F | 0x5C | 0x3A) {
            if !previous_separator {
                key.push('-');
            }
            previous_separator = true;
            continue;
        }
        previous_separator = false;
        if literal(unit) {
            key.push(unit as u8 as char);
        } else {
            escape(unit, &mut key);
        }
    }
    let trimmed = key.trim_start_matches('-');
    let key = if trimmed.is_empty() { "root" } else { trimmed };
    // 编码结果只含 ASCII，按字节截断等于按码元截断
    let key = &key[..key.len().min(MAX_KEY_UNITS)];
    format!("--{key}--")
}

/// 会话 id 对应的目录名：同样的逐码元转义，但不做分隔符映射；`.` 与 `..` 整体转义。单射。
pub fn encode_segment(id: &str) -> String {
    assert!(!id.is_empty(), "session id must not be empty");
    let mut segment = String::new();
    for unit in id.encode_utf16() {
        if literal(unit) && unit != 0x2E {
            segment.push(unit as u8 as char);
        } else if unit == 0x2E && id != "." && id != ".." {
            segment.push('.');
        } else {
            escape(unit, &mut segment);
        }
    }
    segment
}

/// 会话目录。
pub fn session_dir(root: &Path, cwd: Option<&str>, id: &str) -> PathBuf {
    let project = cwd.map_or_else(|| NO_CWD_DIR.to_owned(), project_key);
    root.join(project).join(encode_segment(id))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn project_key_matches_0_12() {
        assert_eq!(
            project_key("/Users/example/projects/ft-ai-desktop"),
            "--Users-example-projects-ft-ai-desktop--"
        );
        assert_eq!(
            project_key("/Users/example/Documents/FtAi"),
            "--Users-example-Documents-FtAi--"
        );
        assert_eq!(project_key("/a b/~x"), "--a~0020b-~007Ex--");
        assert_eq!(project_key("/测试"), "--~6D4B~8BD5--");
        assert_eq!(project_key("C:\\\\Users\\me"), "--C-Users-me--");
        assert_eq!(project_key("/"), "--root--");
        // 码点 ≥ 0x10000 按两个代理码元分别转义
        assert_eq!(project_key("/😀"), "--~D83D~DE00--");
    }

    #[test]
    fn encode_segment_matches_0_12() {
        assert_eq!(
            encode_segment("session-c916876e-190a-4428-81e5-3b8ef9c71835"),
            "session-c916876e-190a-4428-81e5-3b8ef9c71835"
        );
        assert_eq!(encode_segment("."), "~002E");
        assert_eq!(encode_segment(".."), "~002E~002E");
        assert_eq!(encode_segment("a.b/c"), "a.b~002Fc");
        assert_eq!(encode_segment("a:b"), "a~003Ab");
    }
}
