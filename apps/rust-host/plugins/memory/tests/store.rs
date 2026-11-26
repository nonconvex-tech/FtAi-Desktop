//! 记忆库的读写与注入的索引，照 0.12 的 tests/store.test.ts（用例翻译自旧版 `ext/memories/src/tests.rs` 与
//! `prompts_tests.rs`，旧目录结构的迁移除外）。

use std::path::{Path, PathBuf};

use ftai_plugin_memory::format::MemoryType;
use ftai_plugin_memory::prompt::memory_context;
use ftai_plugin_memory::store::{
    MAX_READ_BYTES, MemoryStore, ReadMemoryRequest, ReadMemoryResult, WriteAction,
    WriteMemoryRequest, WriteMemoryResult,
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

fn delete(name: &str) -> WriteMemoryRequest {
    WriteMemoryRequest::Delete { name: name.into() }
}

fn read_request(path: &str, line_offset: i64, max_lines: Option<i64>) -> ReadMemoryRequest {
    ReadMemoryRequest {
        path: path.into(),
        line_offset,
        max_lines,
    }
}

fn index(root: &Path) -> String {
    std::fs::read_to_string(root.join("MEMORY.md")).unwrap()
}

fn entries(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(dir)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    names
}

async fn write_err(store: &MemoryStore, root: &Path, request: WriteMemoryRequest) -> String {
    store
        .write(root.to_owned(), request)
        .await
        .unwrap_err()
        .to_string()
}

async fn read_err(store: &MemoryStore, root: &Path, request: ReadMemoryRequest) -> String {
    store
        .read(root.to_owned(), request)
        .await
        .unwrap_err()
        .to_string()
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
async fn deleting_removes_the_file_and_line_and_missing_ones_fail_without_creating_the_directory() {
    let (_dir, parent) = temp_dir();
    let root = parent.join("project");
    let store = MemoryStore::default();
    assert!(
        write_err(&store, &root, delete("package-manager"))
            .await
            .contains("memory 'package-manager' does not exist")
    );
    assert!(entries(&parent).is_empty());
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
    assert_eq!(
        store
            .write(root.clone(), delete("package-manager"))
            .await
            .unwrap(),
        WriteMemoryResult {
            path: "package-manager.md".into(),
            action: WriteAction::Deleted,
            redacted: false,
            notice: None,
        }
    );
    assert_eq!(index(&root), "# Memory index\n\n");
    assert_eq!(entries(&root), ["MEMORY.md"]);
}

#[tokio::test]
async fn project_and_feedback_memories_need_why_and_how() {
    let (_dir, root) = temp_dir();
    let store = MemoryStore::default();
    for memory_type in [MemoryType::Project, MemoryType::Feedback] {
        let error = write_err(
            &store,
            &root,
            upsert(
                "durable-fact",
                "Durable fact",
                "A durable fact.",
                memory_type,
                "Remember this.",
            ),
        )
        .await;
        assert!(
            error.contains("memories require non-empty why and how_to_apply fields"),
            "{error}"
        );
    }
    let result = store
        .write(
            root.clone(),
            upsert(
                "durable-fact",
                "Durable fact",
                "A durable fact.",
                MemoryType::User,
                "Remember this.",
            ),
        )
        .await
        .unwrap();
    assert_eq!(result.action, WriteAction::Created);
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
async fn titles_descriptions_content_and_the_store_have_limits() {
    let (_dir, root) = temp_dir();
    let store = MemoryStore::default();
    let base = |name: &str, title: &str, description: &str, content: &str| {
        upsert(name, title, description, MemoryType::User, content)
    };
    assert!(
        write_err(&store, &root, base("a", "Has [brackets]", "A.", "x"))
            .await
            .contains("memory title must not contain '[' or ']'")
    );
    assert!(
        write_err(&store, &root, base("a", "line1\nline2", "A.", "x"))
            .await
            .contains("memory title must be a non-empty single line")
    );
    assert!(
        write_err(&store, &root, base("a", &"t".repeat(201), "A.", "x"))
            .await
            .contains("memory field 'title' exceeds 200 bytes")
    );
    assert!(
        write_err(&store, &root, base("a", "A", "two\nlines", "x"))
            .await
            .contains("memory description must be a non-empty single line")
    );
    assert!(
        write_err(&store, &root, base("a", "A", "A.", "   "))
            .await
            .contains("memory content must not be empty")
    );
    let too_long = "x".repeat(32 * 1024 + 1);
    assert!(
        write_err(&store, &root, base("a", "A", "A.", &too_long))
            .await
            .contains("memory field 'content' exceeds 32768 bytes")
    );
    let big = "x".repeat(32 * 1024 - 10);
    for index in 0..7 {
        store
            .write(root.clone(), base(&format!("big-{index}"), "A", "A.", &big))
            .await
            .unwrap();
    }
    assert!(
        write_err(&store, &root, base("big-7", "A", "A.", &big))
            .await
            .contains("memory store would exceed 262144 bytes")
    );
    // 替换已有的那一条不重复计算它原来的大小
    let replaced = store
        .write(
            root.clone(),
            base("big-6", "A", "A.", &"y".repeat(32 * 1024 - 10)),
        )
        .await
        .unwrap();
    assert_eq!(replaced.action, WriteAction::Updated);
}

#[tokio::test]
async fn a_broken_index_rejects_writes_and_leaves_files_alone() {
    let (_dir, root) = temp_dir();
    std::fs::write(root.join("MEMORY.md"), "free-form notes\n").unwrap();
    let error = write_err(
        &MemoryStore::default(),
        &root,
        project_memory("package-manager", "Package manager", "Use pnpm."),
    )
    .await;
    assert!(error.contains("MEMORY.md is invalid"), "{error}");
    assert_eq!(entries(&root), ["MEMORY.md"]);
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

#[tokio::test]
async fn reads_only_accept_flat_memory_files() {
    let (_dir, root) = temp_dir();
    let store = MemoryStore::default();
    for path in [
        "topics/example.md",
        "../example.md",
        ".hidden.md",
        "notes.txt",
        "/etc/passwd.md",
    ] {
        assert!(
            read_err(&store, &root, read_request(path, 1, None))
                .await
                .contains("must be MEMORY.md or one flat"),
            "{path}"
        );
    }
    assert!(
        read_err(&store, &root, read_request("Upper.md", 1, None))
            .await
            .contains("memory name 'Upper' must be 1-80 bytes")
    );
    assert!(
        read_err(&store, &root, read_request("missing.md", 1, None))
            .await
            .contains("path 'missing.md' was not found")
    );
}

#[cfg(unix)]
#[tokio::test]
async fn symlinks_are_rejected() {
    let (_dir, parent) = temp_dir();
    let root = parent.join("project");
    std::fs::create_dir(&root).unwrap();
    std::fs::write(parent.join("outside.md"), "outside").unwrap();
    std::os::unix::fs::symlink(parent.join("outside.md"), root.join("linked.md")).unwrap();
    let store = MemoryStore::default();
    assert!(
        read_err(&store, &root, read_request("linked.md", 1, None))
            .await
            .contains("path 'linked.md' must not be a symlink")
    );
    std::os::unix::fs::symlink(&root, parent.join("alias")).unwrap();
    assert!(
        write_err(
            &store,
            &parent.join("alias"),
            project_memory("a", "A", "A.")
        )
        .await
        .contains("must not be a symlink")
    );
}

#[tokio::test]
async fn reads_take_line_ranges_and_mark_truncation() {
    let (_dir, root) = temp_dir();
    let store = MemoryStore::default();
    std::fs::write(root.join("notes.md"), "one\ntwo\nthree\n").unwrap();
    assert_eq!(
        store
            .read(root.clone(), read_request("notes.md", 2, Some(1)))
            .await
            .unwrap(),
        ReadMemoryResult {
            path: "notes.md".into(),
            start_line_number: 2,
            content: "two\n".into(),
            truncated: true
        }
    );
    assert_eq!(
        store
            .read(root.clone(), read_request("notes.md", 2, None))
            .await
            .unwrap(),
        ReadMemoryResult {
            path: "notes.md".into(),
            start_line_number: 2,
            content: "two\nthree\n".into(),
            truncated: false
        }
    );
    assert!(
        read_err(&store, &root, read_request("notes.md", 9, None))
            .await
            .contains("line_offset exceeds file length")
    );
    assert!(
        read_err(&store, &root, read_request("notes.md", 0, None))
            .await
            .contains("line_offset must be a 1-indexed line number")
    );
    assert!(
        read_err(&store, &root, read_request("notes.md", 1, Some(0)))
            .await
            .contains("max_lines must be a positive integer")
    );
    std::fs::write(root.join("long.md"), "记".repeat(MAX_READ_BYTES)).unwrap();
    let long = store
        .read(root.clone(), read_request("long.md", 1, None))
        .await
        .unwrap();
    assert!(long.truncated);
    assert!(long.content.len() <= MAX_READ_BYTES);
    assert_eq!(long.content, "记".repeat(long.content.chars().count()));
}

fn injected(text: &str) -> &str {
    text.split("========= MEMORY_INDEX BEGINS =========\n")
        .nth(1)
        .and_then(|rest| rest.split("\n========= MEMORY_INDEX ENDS =========").next())
        .expect("markers")
}

#[test]
fn only_the_index_and_the_directory_are_injected() {
    let (_dir, root) = temp_dir();
    std::fs::write(
        root.join("MEMORY.md"),
        "# Memory index\n\n- [Package manager](package-manager.md) — Use pnpm for JavaScript dependencies.\n",
    )
    .unwrap();
    std::fs::write(
        root.join("package-manager.md"),
        "THIS BODY MUST NOT BE INJECTED",
    )
    .unwrap();
    let text = memory_context(&root);
    assert!(text.contains(&format!("Project memory directory: `{}`", root.display())));
    assert!(text.contains("[Package manager](package-manager.md)"));
    assert!(!text.contains("THIS BODY MUST NOT BE INJECTED"));
}

#[test]
fn an_empty_index_is_injected_without_creating_the_directory() {
    let (_dir, parent) = temp_dir();
    assert_eq!(
        injected(&memory_context(&parent.join("project"))),
        "# Memory index\n\n"
    );
    assert!(entries(&parent).is_empty());
}

#[test]
fn only_the_first_200_lines_are_injected() {
    let (_dir, root) = temp_dir();
    let lines: Vec<String> = (1..=220)
        .map(|index| format!("- [Topic {index}](topic-{index}.md) — Description {index}.\n"))
        .collect();
    let text = format!("# Memory index\n\n{}", lines.concat());
    std::fs::write(root.join("MEMORY.md"), &text).unwrap();
    let context = memory_context(&root);
    let body = injected(&context);
    let expected: String = text.split_inclusive('\n').take(200).collect();
    assert_eq!(body, expected);
    assert!(body.contains("[Topic 198]"));
    assert!(!body.contains("[Topic 199]"));
}

#[test]
fn at_most_25_kib_without_splitting_a_character() {
    let (_dir, root) = temp_dir();
    let text = format!(
        "# Memory index\n\n- [Topic](topic.md) — {}",
        "记".repeat(10_000)
    );
    std::fs::write(root.join("MEMORY.md"), &text).unwrap();
    let context = memory_context(&root);
    let body = injected(&context);
    assert!(body.len() <= 25 * 1024);
    assert!(text.starts_with(body));
}
