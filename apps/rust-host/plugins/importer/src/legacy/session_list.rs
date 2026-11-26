//! 旧侧栏的会话列表与项目列表（同 0.12 导入器的 `session-list.ts`，即旧版 `session-storage.ipc.ts` 的 `sessionsLoad` 与
//! `acn-session-creation.ts` 的 `recover`、`projectsLoad`）。
//!
//! 旧侧栏列出的会话是 `sessions.json` 加上 `acn-session-creations.json` 里还没写进去的条目：ACN 建会话时先记意图，写进
//! `sessions.json` 之前退出的，下次启动照样列出。`acn-deleted-sources.json` 是删掉的 ACN 来源会话，旧版读界面缓存时把它们当作没有。
//! 这几个文件不是合法的形状时旧版整个列表读不出来，这里同样报错，这一类记为失败。会话与项目是 JSON 对象，原样交给后面的步骤。

use std::collections::HashSet;

use serde_json::{Value, json};

use super::js::{str_of, trim};
use crate::errors::ImportError;
use crate::legacy_files::LegacyFiles;

fn has_id(value: &Value) -> bool {
    value.is_object() && str_of(value, "id").is_some_and(|id| !trim(id).is_empty())
}

fn malformed(path: &str) -> ImportError {
    ImportError::new(
        "legacy-malformed",
        format!("{path} is not a list of entries with ids"),
    )
}

/// 读一个由带 id 的条目组成的列表文件；不存在时为空。
async fn read_list(legacy: &LegacyFiles, path: &str) -> Result<Vec<Value>, ImportError> {
    match legacy.read_json(path).await? {
        None => Ok(Vec::new()),
        Some(Value::Array(entries)) if entries.iter().all(has_id) => Ok(entries),
        Some(_) => Err(malformed(path)),
    }
}

/// 旧侧栏列出的会话，顺序同旧版：`sessions.json` 在前，恢复的 ACN 意图接在后面。
pub async fn read_legacy_sessions(legacy: &LegacyFiles) -> Result<Vec<Value>, ImportError> {
    let mut sessions = read_list(legacy, "desktop/sessions.json").await?;
    let seen: HashSet<String> = sessions
        .iter()
        .filter_map(|session| str_of(session, "id").map(str::to_owned))
        .collect();
    for seed in read_list(legacy, "desktop/acn-session-creations.json").await? {
        if !seen.contains(str_of(&seed, "id").unwrap_or("")) {
            sessions.push(seed);
        }
    }
    Ok(sessions)
}

/// 删掉的 ACN 来源会话 id：旧版读界面缓存时跳过它们。
pub async fn read_deleted_sources(legacy: &LegacyFiles) -> Result<HashSet<String>, ImportError> {
    let path = "desktop/acn-deleted-sources.json";
    match legacy.read_json(path).await? {
        None => Ok(HashSet::new()),
        Some(Value::Array(ids)) if ids.iter().all(Value::is_string) => Ok(ids
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect()),
        Some(_) => Err(malformed(path)),
    }
}

/// 项目列表：名字不是字符串的当作空名字。
pub async fn read_legacy_projects(legacy: &LegacyFiles) -> Result<Vec<Value>, ImportError> {
    let projects = read_list(legacy, "desktop/projects.json").await?;
    Ok(projects
        .into_iter()
        .map(|mut project| {
            let name = str_of(&project, "name").unwrap_or("").to_owned();
            if let Some(object) = project.as_object_mut() {
                object.insert("name".into(), json!(name));
            }
            project
        })
        .collect())
}
