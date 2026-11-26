//! 按目录归属统计：最深的一类优先、互不重复，不跟随符号链接，硬链接只算一次。

use std::path::{Path, PathBuf};

use ftai_plugin_storage_usage::{Category, CategoryPaths, CoreCategory, measure};

fn core(id: CoreCategory, paths: &[PathBuf]) -> CategoryPaths {
    CategoryPaths {
        category: Category::Core { id },
        paths: paths.to_vec(),
    }
}

fn write(path: &Path, bytes: usize) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, vec![b'x'; bytes]).unwrap();
}

fn sizes(categories: &[CategoryPaths]) -> Vec<u64> {
    measure(categories)
        .into_iter()
        .map(|usage| usage.bytes)
        .collect()
}

#[test]
fn files_go_to_the_deepest_category() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path().join("home");
    write(&home.join("settings.json"), 10);
    write(&home.join("sessions/a/session.jsonl"), 100);
    write(&home.join("sessions/b/session.jsonl"), 50);
    write(&home.join("feedback/drafts.db"), 1000);
    // 名字以 sessions 开头的兄弟目录不算在 sessions 里
    write(&home.join("sessions-old/x"), 7);
    let categories = [
        core(CoreCategory::Other, &[home.clone()]),
        core(CoreCategory::Sessions, &[home.join("sessions")]),
        CategoryPaths {
            category: Category::Feature {
                plugin: "@ftai/plugin-feedback".into(),
            },
            paths: vec![home.join("feedback")],
        },
    ];
    assert_eq!(sizes(&categories), [17, 150, 1000]);
}

#[test]
fn a_category_can_span_several_roots_and_nested_logs() {
    let dir = tempfile::tempdir().unwrap();
    let user_data = dir.path().join("userData");
    write(&user_data.join("Cache/data_1"), 300);
    write(&user_data.join("Partitions/ftai-browser-1/Cookies"), 20);
    write(&user_data.join("browser/registry.json"), 5);
    // Windows 的日志在 userData 里
    write(&user_data.join("logs/2026-11-10.log"), 40);
    write(&dir.path().join("Logs/2026-11-09.log"), 60);
    let categories = [
        core(CoreCategory::Cache, &[user_data.clone()]),
        core(
            CoreCategory::Browser,
            &[user_data.join("Partitions"), user_data.join("browser")],
        ),
        core(
            CoreCategory::Logs,
            &[user_data.join("logs"), dir.path().join("Logs")],
        ),
    ];
    assert_eq!(sizes(&categories), [300, 25, 100]);
}

#[test]
fn missing_locations_count_as_zero_and_files_can_be_locations() {
    let dir = tempfile::tempdir().unwrap();
    write(&dir.path().join("installation_id"), 36);
    let categories = [
        core(CoreCategory::Worktrees, &[dir.path().join("worktrees")]),
        core(CoreCategory::Other, &[dir.path().join("installation_id")]),
    ];
    assert_eq!(sizes(&categories), [0, 36]);
}

#[test]
fn a_location_listed_twice_belongs_to_the_first_category() {
    let dir = tempfile::tempdir().unwrap();
    write(&dir.path().join("a/file"), 9);
    let categories = [
        core(CoreCategory::Plugins, &[dir.path().join("a")]),
        core(CoreCategory::Other, &[dir.path().join("a")]),
    ];
    assert_eq!(sizes(&categories), [9, 0]);
}

#[test]
fn usage_keeps_the_category() {
    let dir = tempfile::tempdir().unwrap();
    let usage = measure(&[core(CoreCategory::Logs, &[dir.path().to_path_buf()])]);
    assert_eq!(
        usage[0].category,
        Category::Core {
            id: CoreCategory::Logs
        }
    );
    assert_eq!(
        serde_json::to_value(&usage[0]).unwrap(),
        serde_json::json!({ "kind": "core", "id": "logs", "bytes": 0 })
    );
}

#[cfg(unix)]
#[test]
fn symlinks_are_not_followed_inside_a_location() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path().join("home");
    let outside = dir.path().join("project");
    write(&home.join("own"), 4);
    write(&outside.join("big"), 5000);
    std::os::unix::fs::symlink(&outside, home.join("link-to-dir")).unwrap();
    std::os::unix::fs::symlink(outside.join("big"), home.join("link-to-file")).unwrap();
    assert_eq!(sizes(&[core(CoreCategory::Other, &[home])]), [4]);
}

#[cfg(unix)]
#[test]
fn a_symlinked_location_itself_is_followed() {
    let dir = tempfile::tempdir().unwrap();
    let real = dir.path().join("moved");
    write(&real.join("sessions/x"), 12);
    std::os::unix::fs::symlink(&real, dir.path().join("home")).unwrap();
    assert_eq!(
        sizes(&[core(CoreCategory::Sessions, &[dir.path().join("home")])]),
        [12]
    );
}

#[cfg(unix)]
#[test]
fn hard_links_count_once() {
    let dir = tempfile::tempdir().unwrap();
    let plugins = dir.path().join("plugins");
    write(&plugins.join(".pnpm-home/store/file"), 800);
    std::fs::create_dir_all(plugins.join("node_modules")).unwrap();
    std::fs::hard_link(
        plugins.join(".pnpm-home/store/file"),
        plugins.join("node_modules/file"),
    )
    .unwrap();
    assert_eq!(sizes(&[core(CoreCategory::Plugins, &[plugins])]), [800]);
}
