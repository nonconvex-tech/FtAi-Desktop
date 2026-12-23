//! 列目录、元数据、写文件与新建项目目录（由 0.12 的 `packages/plugins/files/tests/entries.test.ts` 翻译）。
//! 符号链接的用例只在 Unix 上跑（Windows 建链接要权限，同 0.12 的测试）。

use std::path::{Path, PathBuf};

use ftai_plugin_files::entries::{
    file_metadata, list_directory, write_file_bytes, write_text_file,
};
use ftai_plugin_files::project_directory::{create_project_directory, project_directory_path};
use ftai_plugin_files::types::{DirectoryEntry, ProjectDirectory};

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

#[test]
fn checked_text_read_and_write_detect_conflicts_missing_and_protected_files() {
    use ftai_plugin_files::entries::{
        create_dir, create_file, is_protected_config_path, read_text_checked, rename_entry,
        write_text_checked,
    };
    use ftai_plugin_files::types::WriteTextCheckedResult;

    let (_guard, dir) = temp_dir();
    let note = dir.join("note.ts");
    let note_path = text(&note);
    create_file(&note_path, "const a = 1;\n").unwrap();
    // 再次创建同名文件必须报错，防止覆盖
    assert_eq!(
        create_file(&note_path, "other").unwrap_err().code,
        "ftai-files/already-exists"
    );

    let snap = read_text_checked(&note_path).unwrap();
    assert!(snap.exists && !snap.binary && !snap.too_large && !snap.saves_only_on_press);
    assert_eq!(snap.text.as_deref(), Some("const a = 1;\n"));
    let h1 = snap.hash.clone().unwrap();

    // 匹配 expectedHash 时写入成功并返回新哈希
    let ok = write_text_checked(&note_path, "const a = 2;\n", Some(&h1)).unwrap();
    let h2 = match ok {
        WriteTextCheckedResult::Ok { hash, .. } => hash,
        other => panic!("expected Ok, got {other:?}"),
    };
    assert_ne!(h1, h2);

    // 拿着旧哈希写入必须触发 Conflict 而不是覆盖磁盘新内容
    let conflict = write_text_checked(&note_path, "const a = 3;\n", Some(&h1)).unwrap();
    assert_eq!(
        conflict,
        WriteTextCheckedResult::Conflict {
            current_hash: h2.clone()
        }
    );
    assert_eq!(std::fs::read_to_string(&note).unwrap(), "const a = 2;\n");

    // 外部删除后带 expectedHash 保存返回 Missing
    std::fs::remove_file(&note).unwrap();
    let missing = write_text_checked(&note_path, "const a = 4;\n", Some(&h2)).unwrap();
    assert_eq!(missing, WriteTextCheckedResult::Missing);

    // 不带 expectedHash 可显式覆盖/重建
    assert!(matches!(
        write_text_checked(&note_path, "const a = 4;\n", None).unwrap(),
        WriteTextCheckedResult::Ok { .. }
    ));

    // 二进制与非 UTF-8 检测
    let bin = dir.join("blob.bin");
    std::fs::write(&bin, [0u8, 1, 2, 3]).unwrap();
    assert!(read_text_checked(&text(&bin)).unwrap().binary);

    let lossy = dir.join("latin1.txt");
    std::fs::write(&lossy, [b'a', 0xff, b'b']).unwrap();
    let lossy_snap = read_text_checked(&text(&lossy)).unwrap();
    assert!(lossy_snap.has_replacement_chars);
    assert!(lossy_snap.saves_only_on_press);

    // 受保护配置文件判定
    assert!(is_protected_config_path(Path::new(
        "/repo/.claude/settings.json"
    )));
    assert!(is_protected_config_path(Path::new("/repo/.mcp.json")));
    assert!(is_protected_config_path(Path::new(
        "/repo/.git/hooks/pre-commit"
    )));
    assert!(is_protected_config_path(Path::new(
        "/repo/.ftai/settings.json"
    )));
    assert!(!is_protected_config_path(Path::new("/repo/src/app.ts")));

    // 创建目录与重命名
    let sub = dir.join("sub");
    create_dir(&text(&sub)).unwrap();
    let moved = sub.join("renamed.ts");
    rename_entry(&note_path, &text(&moved)).unwrap();
    assert!(!note.exists() && moved.exists());
}

#[test]
fn content_search_matches_lines_respects_gitignore_and_skips_binary() {
    use ftai_plugin_files::content_search::search_content;

    let (_guard, dir) = temp_dir();
    std::fs::create_dir(dir.join(".git")).unwrap();
    std::fs::write(dir.join(".gitignore"), "ignored.txt\n").unwrap();
    std::fs::write(dir.join("ignored.txt"), "needle inside ignored\n").unwrap();
    std::fs::write(dir.join("binary.dat"), b"needle\x00binary").unwrap();
    std::fs::write(
        dir.join("hello.ts"),
        "const title = '你好';\nexport const NeedleValue = 42;\n",
    )
    .unwrap();

    let res = search_content(&[text(&dir)], "needlevalue", false, None).unwrap();
    assert_eq!(res.total_matches, 1);
    assert_eq!(res.files.len(), 1);
    assert_eq!(res.files[0].path, "hello.ts");
    assert_eq!(res.files[0].matches[0].line, 2);
    assert_eq!(res.files[0].matches[0].column, 14);
    assert!(!res.truncated);

    // 区分大小写时不命中
    let sensitive = search_content(&[text(&dir)], "needlevalue", true, None).unwrap();
    assert_eq!(sensitive.total_matches, 0);
}

/// 同一基准的多次写入同时到达：只能有一次成功，其余报冲突，磁盘上必须完整等于成功的那一份。
/// 后一个用例经符号链接写同一个文件，排队要认文件本身而不是传入的写法。
#[test]
fn concurrent_checked_writes_let_exactly_one_through() {
    use ftai_plugin_files::entries::{read_text_checked, write_text_checked};
    use ftai_plugin_files::types::WriteTextCheckedResult;

    let (_guard, dir) = temp_dir();
    let file = dir.join("note.ts");
    #[cfg_attr(not(unix), allow(unused_mut))]
    let mut spellings = vec![text(&file)];
    #[cfg(unix)]
    {
        let link = dir.join("link.ts");
        std::os::unix::fs::symlink(&file, &link).unwrap();
        spellings.push(text(&link));
    }
    for round in 0..20 {
        std::fs::write(&file, format!("base {round}\n")).unwrap();
        let base = read_text_checked(&spellings[0]).unwrap().hash.unwrap();
        // 长度各不相同：两次写入交错时会留下前一份的尾巴
        let texts: Vec<String> = (0..4)
            .map(|index| {
                char::from(b'a' + index as u8)
                    .to_string()
                    .repeat(200_000 - index * 1_000)
            })
            .collect();
        let start = std::sync::Barrier::new(texts.len());
        let results: Vec<WriteTextCheckedResult> = std::thread::scope(|scope| {
            let writers: Vec<_> = texts
                .iter()
                .enumerate()
                .map(|(index, body)| {
                    let (start, base) = (&start, &base);
                    let path = &spellings[index % spellings.len()];
                    scope.spawn(move || {
                        start.wait();
                        write_text_checked(path, body, Some(base)).unwrap()
                    })
                })
                .collect();
            writers.into_iter().map(|w| w.join().unwrap()).collect()
        });
        let winners: Vec<usize> = (0..results.len())
            .filter(|index| matches!(results[*index], WriteTextCheckedResult::Ok { .. }))
            .collect();
        assert_eq!(winners.len(), 1, "round {round}");
        assert!(
            results
                .iter()
                .filter(|result| matches!(result, WriteTextCheckedResult::Conflict { .. }))
                .count()
                == results.len() - 1
        );
        assert!(std::fs::read_to_string(&file).unwrap() == texts[winners[0]]);
    }
}
