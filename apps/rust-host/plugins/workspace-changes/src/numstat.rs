//! 解析 `git diff-tree --numstat -z` 与 `--name-status -z` 的输出，同 0.12 的 `numstat.ts`。

use std::collections::HashMap;

/// 一条 `--numstat` 记录；路径是相对仓库根、斜杠分隔的。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NumstatEntry {
    pub path: String,
    /// 检出改名时改名前的路径。
    pub old_path: Option<String>,
    pub added: u64,
    pub deleted: u64,
    pub binary: bool,
}

/// 解析以 NUL 结尾的记录。改名记录的路径为空，后面跟着原路径与新路径。
/// 记录不完整时报错（说明输出被截断）。
pub fn parse_numstat(output: &str) -> Result<Vec<NumstatEntry>, String> {
    let mut queue: std::collections::VecDeque<&str> = output.split('\0').collect();
    if queue.back() != Some(&"") {
        return Err("numstat output is not NUL-terminated".into());
    }
    queue.pop_back();
    let mut entries = Vec::new();
    while let Some(record) = queue.pop_front() {
        // 只有前两个制表符分隔字段；文件名里的制表符原样保留
        let mut fields = record.splitn(3, '\t');
        let (Some(added), Some(deleted), Some(path)) =
            (fields.next(), fields.next(), fields.next())
        else {
            return Err(format!("malformed numstat record: {record}"));
        };
        let (path, old_path) = if path.is_empty() {
            let (Some(old_path), Some(renamed)) = (queue.pop_front(), queue.pop_front()) else {
                return Err("malformed numstat rename record".into());
            };
            (renamed.to_owned(), Some(old_path.to_owned()))
        } else {
            (path.to_owned(), None)
        };
        let binary = added == "-";
        entries.push(NumstatEntry {
            path,
            old_path,
            added: if binary {
                0
            } else {
                added.parse().unwrap_or(0)
            },
            deleted: if binary {
                0
            } else {
                deleted.parse().unwrap_or(0)
            },
            binary,
        });
    }
    Ok(entries)
}

/// 解析 `git diff-tree -r -M -z --name-status`：改动后的路径（删除时为原路径）→ git 的状态字母。
pub fn parse_name_status(output: &str) -> Result<HashMap<String, String>, String> {
    let mut queue: std::collections::VecDeque<&str> = output.split('\0').collect();
    if queue.back() != Some(&"") {
        return Err("name-status output is not NUL-terminated".into());
    }
    queue.pop_back();
    let mut statuses = HashMap::new();
    while let Some(code) = queue.pop_front() {
        let status: String = code.chars().take(1).collect();
        // 改名带相似度（R100），后面先是原路径再是新路径
        if status == "R" {
            queue.pop_front();
        }
        let path = queue.pop_front();
        let (false, Some(path)) = (status.is_empty(), path) else {
            return Err("malformed name-status record".into());
        };
        statuses.insert(path.to_owned(), status);
    }
    Ok(statuses)
}
