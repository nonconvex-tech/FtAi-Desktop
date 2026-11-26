//! 列目录、元数据、读写与新建项目目录（由 0.12 的 `packages/plugins/files/tests/entries.test.ts` 翻译）。
//! 符号链接的用例只在 Unix 上跑（Windows 建链接要权限，同 0.12 的测试）。

use std::path::{Path, PathBuf};

use ftai_plugin_files::entries::{
    file_metadata, list_directory, read_file_bytes, write_file_bytes, write_text_file,
};
use ftai_plugin_files::project_directory::{create_project_directory, project_directory_path};
use ftai_plugin_files::types::{DirectoryEntry, ProjectDirectory};
use serde_json::json;

/// 临时目录取真实路径（macOS 的 /var 是 /private/var 的链接）。
fn temp_dir() -> (tempfile::TempDir, PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let real = std::fs::canonicalize(dir.path()).unwrap();
    (dir, real)
}

fn text(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

fn entry(name: &str, is_directory: bool) -> DirectoryEntry {
    DirectoryEntry {
        name: name.into(),
        is_directory,
        is_file: !is_directory,
    }
}

#[test]
fn lists_direct_children_and_skips_broken_links() {
    let (_guard, dir) = temp_dir();
    std::fs::create_dir(dir.join("src")).unwrap();
    std::fs::write(dir.join("a.txt"), "a").unwrap();
    std::fs::write(dir.join(".env"), "x").unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(dir.join("missing"), dir.join("broken")).unwrap();
    let mut entries = list_directory(&text(&dir)).unwrap();
    entries.sort_by(|left, right| left.name.cmp(&right.name));
    assert_eq!(
        entries,
        [
            entry(".env", false),
            entry("a.txt", false),
            entry("src", true)
        ]
    );
}

#[test]
fn relative_or_unreadable_paths_are_errors() {
    assert_eq!(
        list_directory("relative/dir").unwrap_err().code,
        "ftai-files/invalid-path"
    );
    let (_guard, dir) = temp_dir();
    assert_eq!(
        list_directory(&text(&dir.join("missing")))
            .unwrap_err()
            .code,
        "ftai-files/unreadable"
    );
}

#[test]
fn metadata_follows_links_and_reports_the_link_itself() {
    let (_guard, dir) = temp_dir();
    std::fs::write(dir.join("a.txt"), "hello").unwrap();
    let file = file_metadata(&text(&dir.join("a.txt"))).unwrap();
    assert!(file.is_file && !file.is_directory && !file.is_symlink);
    assert_eq!(file.size, 5);
    assert!(file.modified_at_ms > 0);
    let directory = file_metadata(&text(&dir)).unwrap();
    assert!(directory.is_directory && !directory.is_file);
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(dir.join("a.txt"), dir.join("link")).unwrap();
        let link = file_metadata(&text(&dir.join("link"))).unwrap();
        assert!(link.is_file && link.is_symlink);
        assert_eq!(link.size, 5);
    }
}

#[test]
fn reads_bytes_and_treats_directories_as_unreadable() {
    let (_guard, dir) = temp_dir();
    std::fs::write(dir.join("b.bin"), [0u8, 1, 2, 255]).unwrap();
    assert_eq!(
        read_file_bytes(&text(&dir.join("b.bin"))).unwrap(),
        [0, 1, 2, 255]
    );
    let error = read_file_bytes(&text(&dir)).unwrap_err();
    assert_eq!(error.code, "ftai-files/unreadable");
    // Windows 上打开目录本身就失败，说明是系统的报错
    #[cfg(unix)]
    assert_eq!(error.details.unwrap()["message"], json!("not a file"));
}

#[test]
fn writes_text_over_existing_files_without_creating_parents() {
    let (_guard, dir) = temp_dir();
    let path = dir.join("report.md");
    std::fs::write(&path, "old").unwrap();
    write_text_file(&text(&path), "# 报告").unwrap();
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "# 报告");
    assert_eq!(
        write_text_file(&text(&dir.join("missing").join("a.md")), "x")
            .unwrap_err()
            .code,
        "ftai-files/write-failed"
    );
}

#[test]
fn writes_bytes_over_existing_files_without_creating_parents() {
    let (_guard, dir) = temp_dir();
    let path = dir.join("table.xlsx");
    std::fs::write(&path, "old contents that are longer").unwrap();
    write_file_bytes(&text(&path), &[0x50, 0x4b, 0x03, 0x04, 0x00]).unwrap();
    assert_eq!(
        std::fs::read(&path).unwrap(),
        [0x50, 0x4b, 0x03, 0x04, 0x00]
    );
    assert_eq!(
        write_file_bytes(&text(&dir.join("missing").join("a.xlsx")), b"x")
            .unwrap_err()
            .code,
        "ftai-files/write-failed"
    );
    assert_eq!(
        write_file_bytes("relative.xlsx", b"x").unwrap_err().code,
        "ftai-files/invalid-path"
    );
}

#[test]
fn project_names_are_joined_under_projects_ignoring_dots() {
    let home = Path::new("/home/me");
    let projects = home.join("Projects");
    assert_eq!(
        project_directory_path(home, "demo", false),
        Some(projects.join("demo"))
    );
    assert_eq!(
        project_directory_path(home, "team/./demo", false),
        Some(projects.join("team").join("demo"))
    );
    assert_eq!(
        project_directory_path(home, "/etc", false),
        Some(projects.join("etc"))
    );
    assert_eq!(
        project_directory_path(home, "../demo", false),
        Some(projects.join("demo"))
    );
    assert_eq!(project_directory_path(home, "..", false), None);
    // 只有 Windows 把反斜杠当分隔符
    assert_eq!(
        project_directory_path(home, "a\\b", false),
        Some(projects.join("a\\b"))
    );
    assert_eq!(
        project_directory_path(home, "a\\b", true),
        Some(projects.join("a").join("b"))
    );
}

#[test]
fn creates_and_reuses_project_directories_with_a_default_name() {
    let (_guard, home) = temp_dir();
    let demo = ProjectDirectory {
        name: "demo".into(),
        path: text(&home.join("Projects").join("demo")),
    };
    assert_eq!(create_project_directory("  demo  ", &home).unwrap(), demo);
    assert_eq!(create_project_directory("demo", &home).unwrap(), demo);
    assert_eq!(
        create_project_directory("   ", &home).unwrap(),
        ProjectDirectory {
            name: "Untitled Project".into(),
            path: text(&home.join("Projects").join("Untitled Project")),
        }
    );
}

#[test]
fn files_in_the_way_or_invalid_names_are_errors() {
    let (_guard, home) = temp_dir();
    std::fs::create_dir(home.join("Projects")).unwrap();
    std::fs::write(home.join("Projects").join("notes"), "x").unwrap();
    for name in ["notes", ".."] {
        assert_eq!(
            create_project_directory(name, &home).unwrap_err().code,
            "ftai-files/project-directory-failed"
        );
    }
}
