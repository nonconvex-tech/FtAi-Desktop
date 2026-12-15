//! 记忆库的写入，照 0.12 的 tests/store.test.ts（用例翻译自旧版 `ext/memories/src/tests.rs`，旧目录结构的迁移除外）。

use std::path::{Path, PathBuf};

use ftai_plugin_memory::format::{INDEX_HEADER, MemoryType};
use ftai_plugin_memory::store::{
    MemoryStore, ReadMemoryRequest, WriteAction, WriteMemoryRequest, WriteMemoryResult,
};

fn temp_dir() -> (tempfile::TempDir, PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let path = dunce_canonical(dir.path());
    (dir, path)
}

fn dunce_canonical(path: &Path) -> PathBuf {
    let path = path.canonicalize().unwrap();
    // Windows 的 canonicalize 给出 `\\?\` 前缀，记忆目录照常用普通路径
    PathBuf::from(path.to_string_lossy().trim_start_matches(r"\\?\"))
}

fn project_memory(name: &str, title: &str, description: &str) -> WriteMemoryRequest {
    WriteMemoryRequest::Upsert {
        name: name.into(),
        title: title.into(),
        description: description.into(),
        memory_type: MemoryType::Project,
        content: "Use pnpm whenever a JavaScript package command is needed.".into(),
        why: Some("The repository lockfile is pnpm-lock.yaml.".into()),
        how_to_apply: Some("Run pnpm commands instead of npm or yarn.".into()),
    }
}

fn upsert(
    name: &str,
    title: &str,
    description: &str,
    memory_type: MemoryType,
    content: &str,
) -> WriteMemoryRequest {
    WriteMemoryRequest::Upsert {
        name: name.into(),
        title: title.into(),
        description: description.into(),
        memory_type,
        content: content.into(),
        why: None,
        how_to_apply: None,
    }
}

fn index(root: &Path) -> String {
    std::fs::read_to_string(root.join("MEMORY.md")).unwrap()
}

#[tokio::test]
async fn creating_writes_the_file_and_one_index_line_and_creates_the_directory() {
    let (_dir, parent) = temp_dir();
    let root = parent.join("project");
    let store = MemoryStore::default();
    let result = store
        .write(
            root.clone(),
            project_memory(
                "package-manager",
                "Package manager",
                "Use pnpm for JavaScript dependencies.",
            ),
        )
        .await
        .unwrap();
    assert_eq!(
        result,
        WriteMemoryResult {
            path: "package-manager.md".into(),
            action: WriteAction::Created,
            redacted: false,
            notice: None,
        }
    );
    assert_eq!(
        index(&root),
        "# Memory index\n\n- [Package manager](package-manager.md) — Use pnpm for JavaScript dependencies.\n"
    );
    let memory = std::fs::read_to_string(root.join("package-manager.md")).unwrap();
    for part in [
        "name: package-manager",
        "description: Use pnpm for JavaScript dependencies.",
        "type: project",
        "Use pnpm whenever a JavaScript package command is needed.",
        "**Why:** The repository lockfile is pnpm-lock.yaml.",
        "**How to apply:** Run pnpm commands instead of npm or yarn.",
    ] {
        assert!(memory.contains(part), "{part}");
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(root.join("package-manager.md"))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600);
    }
}

#[tokio::test]
async fn writing_the_same_name_updates_without_duplicating_the_index() {
    let (_dir, root) = temp_dir();
    let store = MemoryStore::default();
    store
        .write(
            root.clone(),
            project_memory(
                "package-manager",
                "Package manager",
                "Use pnpm for JavaScript dependencies.",
            ),
        )
        .await
        .unwrap();
    let result = store
        .write(
            root.clone(),
            project_memory(
                "package-manager",
                "JavaScript package manager",
                "Use pnpm, including for workspace scripts.",
            ),
        )
        .await
        .unwrap();
    assert_eq!(result.action, WriteAction::Updated);
    let text = index(&root);
    assert_eq!(text.matches("package-manager.md").count(), 1);
    assert!(text.contains("[JavaScript package manager]"));
    assert!(text.contains("Use pnpm, including for workspace scripts."));
}

#[tokio::test]
async fn secrets_are_redacted_before_writing() {
    let (_dir, root) = temp_dir();
    let secret = "sk-12345678901234567890";
    let result = MemoryStore::default()
        .write(
            root.clone(),
            upsert(
                "external-reference",
                "External reference",
                "A dashboard used by the project.",
                MemoryType::Reference,
                &format!("Dashboard token: {secret}"),
            ),
        )
        .await
        .unwrap();
    assert!(result.redacted);
    assert!(
        result
            .notice
            .as_deref()
            .is_some_and(|text| text.contains("[REDACTED_SECRET]"))
    );
    let memory = std::fs::read_to_string(root.join("external-reference.md")).unwrap();
    assert!(!memory.contains(secret));
    assert!(memory.contains("[REDACTED_SECRET]"));
}

#[tokio::test]
async fn reading_the_index_before_the_first_write_returns_an_empty_index() {
    let (_dir, parent) = temp_dir();
    let root = parent.join("project");
    let store = MemoryStore::default();
    let result = store
        .read(
            root.clone(),
            ReadMemoryRequest {
                path: "MEMORY.md".into(),
                line_offset: 1,
                max_lines: None,
            },
        )
        .await
        .unwrap();
    assert_eq!(result.start_line_number, 1);
    assert_eq!(result.content, INDEX_HEADER);
    assert!(!result.truncated);

    // 索引里没有的具名记忆仍然如实报错，不能把缺文件都当成空索引。
    let missing = store
        .read(
            root,
            ReadMemoryRequest {
                path: "missing.md".into(),
                line_offset: 1,
                max_lines: None,
            },
        )
        .await;
    assert!(missing.is_err());
}

#[tokio::test]
async fn concurrent_writes_keep_both_index_lines() {
    let (_dir, parent) = temp_dir();
    let root = parent.join("project");
    let store = MemoryStore::default();
    let (first, second) = tokio::join!(
        store.write(
            root.clone(),
            project_memory(
                "package-manager",
                "Package manager",
                "Use pnpm for JavaScript dependencies."
            )
        ),
        store.write(
            root.clone(),
            project_memory(
                "test-command",
                "Test command",
                "Run cargo nextest for Rust tests."
            )
        ),
    );
    first.unwrap();
    second.unwrap();
    let text = index(&root);
    assert!(text.contains("package-manager.md"));
    assert!(text.contains("test-command.md"));
}
