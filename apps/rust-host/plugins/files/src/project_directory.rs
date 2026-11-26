//! 「新建空白项目」的目录：建在 `~/Projects` 下，已存在的同名目录直接复用，同 0.12 的 `project-directory.ts`。

use std::path::{Path, PathBuf};

use ftai_remote::RemoteError;
use serde_json::json;

use crate::types::ProjectDirectory;

const DEFAULT_NAME: &str = "Untitled Project";

/// 名字按路径分隔符拆开、逐段拼在 `<home>/Projects` 下，所以 `team/demo` 建两层目录（同旧版）。`..` 与 `.` 一律忽略，
/// 不会建到 `~/Projects` 之外。`windows` 时 `\` 也是分隔符（其他系统上它是文件名里的普通字符）。
/// 名字里没有可用的段时为 None。
pub fn project_directory_path(home: &Path, name: &str, windows: bool) -> Option<PathBuf> {
    let parts: Vec<&str> = name
        .split(|char| char == '/' || (windows && char == '\\'))
        .filter(|part| !part.is_empty() && *part != "." && *part != "..")
        .collect();
    if parts.is_empty() {
        return None;
    }
    let mut path = home.join("Projects");
    path.extend(parts);
    Some(path)
}

fn failed(message: String, detail: &str) -> RemoteError {
    RemoteError::new("ftai-files/project-directory-failed", message)
        .with_details(json!({ "message": detail }))
}

/// 建目录（含上级）。同名的已是目录时直接复用；同名的是文件时报错。名字 trim 后为空时用 `Untitled Project`。
pub fn create_project_directory(name: &str, home: &Path) -> Result<ProjectDirectory, RemoteError> {
    let trimmed = match name.trim() {
        "" => DEFAULT_NAME,
        trimmed => trimmed,
    };
    let path = project_directory_path(home, trimmed, cfg!(windows)).ok_or_else(|| {
        failed(
            format!("invalid project name: \"{trimmed}\""),
            "invalid project name",
        )
    })?;
    // 已存在的目录不报错；同名的是文件时失败
    std::fs::create_dir_all(&path).map_err(|error| {
        failed(
            format!("cannot create \"{}\": {error}", path.display()),
            &error.to_string(),
        )
    })?;
    Ok(ProjectDirectory {
        name: trimmed.to_owned(),
        path: path.to_string_lossy().into_owned(),
    })
}
