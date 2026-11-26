//! 安装与卸载（照 0.12 的 install.ts，规则翻译自旧版 `catalog_processor.rs`）：
//! - 在来源里找恰好一个含 SKILL.md 的目录（广度优先，最深 4 层、最多 1 万个目录，跳过 `.git`），读出来不能有问题；
//! - 装进 `$FTAI_HOME/skills/<Skill 的名字>`；这里或 `~/.agents/skills` 已有同名目录时拒绝，不覆盖、不升级；
//! - 先复制到同级的 `.install-<随机>` 暂存目录（跳过 `.git`，遇到符号链接拒绝），写上 `.ftai-install.json`，再整体改名过去；
//! - 只能卸载这两个目录里直属的、不以 `.` 开头的 Skill 目录，按真实路径判断（链接进来的、项目里的、内置的都不行）。
//!
//! 都是阻塞的文件操作，由调用方放到阻塞线程上执行。

use std::collections::VecDeque;
use std::path::{Path, PathBuf};

use ftai_remote::RemoteError;
use serde_json::json;

use crate::discovery::{SkillHomes, user_skill_dirs};
use crate::parse::{SKILL_DOCUMENT, load_skill};
use crate::types::SkillInstallOrigin;

pub const INSTALL_METADATA: &str = ".ftai-install.json";
const MAX_DISCOVERY_DEPTH: usize = 4;
const MAX_DISCOVERY_ENTRIES: usize = 10_000;

fn error(code: &str, message: impl Into<String>) -> RemoteError {
    RemoteError::new(code, message).with_details(json!({}))
}

fn unreadable(error: &std::io::Error) -> RemoteError {
    RemoteError::new(
        "ftai-skills/source-unreadable",
        format!("cannot read the skill source: {error}"),
    )
    .with_details(json!({ "reason": error.to_string() }))
}

pub fn write_failed(reason: &str) -> RemoteError {
    RemoteError::new(
        "ftai-skills/write-failed",
        format!("cannot write the skill: {reason}"),
    )
    .with_details(json!({ "reason": reason }))
}

fn not_directory() -> RemoteError {
    error(
        "ftai-skills/source-not-directory",
        "the skill source is not a directory",
    )
}

fn document_missing() -> RemoteError {
    error(
        "ftai-skills/document-missing",
        "no SKILL.md in the skill source",
    )
}

fn conflict(folder: &str) -> RemoteError {
    RemoteError::new(
        "ftai-skills/conflict",
        format!("skill folder \"{folder}\" already exists"),
    )
    .with_details(json!({ "name": folder }))
}

/// 在来源里找 Skill 目录：不是目录、目录太多、读不了、没有或不止一个 SKILL.md 时报错。
pub fn find_skill_root(search_root: &Path) -> Result<PathBuf, RemoteError> {
    if !std::fs::metadata(search_root).is_ok_and(|info| info.is_dir()) {
        return Err(not_directory());
    }
    let mut queue = VecDeque::from([(search_root.to_path_buf(), 0)]);
    let mut matches = Vec::new();
    let mut visited = 0;
    while let Some((path, depth)) = queue.pop_front() {
        visited += 1;
        if visited > MAX_DISCOVERY_ENTRIES {
            return Err(error(
                "ftai-skills/source-too-large",
                "the skill source has too many directories",
            ));
        }
        if std::fs::metadata(path.join(SKILL_DOCUMENT)).is_ok_and(|info| info.is_file()) {
            matches.push(path);
            continue;
        }
        if depth >= MAX_DISCOVERY_DEPTH {
            continue;
        }
        for entry in std::fs::read_dir(&path).map_err(|error| unreadable(&error))? {
            let entry = entry.map_err(|error| unreadable(&error))?;
            if entry.file_type().is_ok_and(|kind| kind.is_dir()) && entry.file_name() != ".git" {
                queue.push_back((entry.path(), depth + 1));
            }
        }
    }
    match matches.len() {
        0 => Err(document_missing()),
        1 => Ok(matches.remove(0)),
        _ => Err(error(
            "ftai-skills/multiple-skills",
            "the skill source contains more than one skill",
        )),
    }
}

/// 复制 Skill 目录；跳过 `.git`，遇到符号链接拒绝（同旧版）。普通文件连同权限一起复制（脚本的可执行位）。
fn copy_skill_directory(source: &Path, destination: &Path) -> Result<(), RemoteError> {
    std::fs::create_dir_all(destination).map_err(|error| write_failed(&error.to_string()))?;
    for entry in std::fs::read_dir(source).map_err(|error| unreadable(&error))? {
        let entry = entry.map_err(|error| unreadable(&error))?;
        if entry.file_name() == ".git" {
            continue;
        }
        let kind = entry.file_type().map_err(|error| unreadable(&error))?;
        if kind.is_symlink() {
            return Err(error(
                "ftai-skills/symlink-unsupported",
                format!(
                    "the skill contains a symbolic link: {}",
                    entry.file_name().to_string_lossy()
                ),
            ));
        }
        let to = destination.join(entry.file_name());
        if kind.is_dir() {
            copy_skill_directory(&entry.path(), &to)?;
        } else if kind.is_file() {
            std::fs::copy(entry.path(), &to).map_err(|error| write_failed(&error.to_string()))?;
        }
    }
    Ok(())
}

/// 把来源目录里的 Skill 装进用户目录，`origin` 记进 `.ftai-install.json`；返回装好的 SKILL.md 路径。
pub fn install_skill(
    search_root: &Path,
    origin: &SkillInstallOrigin,
    homes: &SkillHomes,
) -> Result<PathBuf, RemoteError> {
    let skill_root = find_skill_root(search_root)?;
    let skill = match load_skill(&skill_root) {
        Ok(Some(skill)) => skill,
        Ok(None) => return Err(document_missing()),
        Err(parse) => {
            let mut details = json!({ "issue": parse.code.as_str() });
            if let Some(detail) = &parse.detail {
                details["detail"] = detail.clone().into();
            }
            return Err(RemoteError::new(
                "ftai-skills/invalid-skill",
                format!("the skill is invalid: {parse}"),
            )
            .with_details(details));
        }
    };
    let folder = skill.document.name;
    // `~/.agents/skills` 里旧版装的 Skill 同样会被加载，只查新目录会让同名 Skill 装成两份
    for dir in user_skill_dirs(homes) {
        if std::fs::symlink_metadata(dir.join(&folder)).is_ok() {
            return Err(conflict(&folder));
        }
    }
    let install_root = homes.ftai_home.join("skills");
    let destination = install_root.join(&folder);
    let staging = install_root.join(format!(".install-{}", uuid::Uuid::new_v4()));
    let installed = (|| {
        copy_skill_directory(&skill_root, &staging)?;
        let metadata = format!(
            "{}\n",
            serde_json::to_string_pretty(origin).expect("serializable")
        );
        std::fs::write(staging.join(INSTALL_METADATA), metadata)
            .map_err(|error| write_failed(&error.to_string()))?;
        // 复制期间可能有别人装了同名的
        if std::fs::symlink_metadata(&destination).is_ok() {
            return Err(conflict(&folder));
        }
        std::fs::rename(&staging, &destination).map_err(|error| write_failed(&error.to_string()))
    })();
    let _ = std::fs::remove_dir_all(&staging);
    installed?;
    Ok(destination.join(SKILL_DOCUMENT))
}

/// 用户目录的真实路径（不存在的不算）。
pub fn real_user_skill_dirs(homes: &SkillHomes) -> Vec<PathBuf> {
    user_skill_dirs(homes)
        .iter()
        .filter_map(|dir| std::fs::canonicalize(dir).ok())
        .collect()
}

/// Skill 目录（SKILL.md 所在的真实目录）能不能卸载：直属于用户目录、名字不以 `.` 开头。
pub fn is_uninstallable(directory: &Path, user_dirs: &[PathBuf]) -> bool {
    let hidden = directory
        .file_name()
        .is_some_and(|name| name.to_string_lossy().starts_with('.'));
    !hidden
        && directory
            .parent()
            .is_some_and(|parent| user_dirs.iter().any(|dir| dir == parent))
}

/// 卸载：删掉 Skill 目录，返回 SKILL.md 的真实路径（开关的键）。不存在、不是用户目录里直属的 Skill、删不掉时报错。
pub fn uninstall_skill(path: &Path, homes: &SkillHomes) -> Result<PathBuf, RemoteError> {
    let document = std::fs::canonicalize(path).map_err(|_| {
        error(
            "ftai-skills/not-found",
            format!("skill not found: {}", path.display()),
        )
    })?;
    let directory = document.parent().map(Path::to_path_buf).unwrap_or_default();
    if document
        .file_name()
        .is_none_or(|name| name != SKILL_DOCUMENT)
        || !is_uninstallable(&directory, &real_user_skill_dirs(homes))
    {
        return Err(error(
            "ftai-skills/not-uninstallable",
            format!("skill cannot be uninstalled: {}", path.display()),
        ));
    }
    std::fs::remove_dir_all(&directory).map_err(|error| write_failed(&error.to_string()))?;
    Ok(document)
}

/// 读 `.ftai-install.json`；没有或写错（含不认识的来源类型）时为 None（同旧版）。
pub fn read_install_origin(directory: &Path) -> Option<SkillInstallOrigin> {
    let text = std::fs::read_to_string(directory.join(INSTALL_METADATA)).ok()?;
    serde_json::from_str(&text).ok()
}
