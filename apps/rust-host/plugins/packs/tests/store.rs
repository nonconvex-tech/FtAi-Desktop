//! 存放、安装与卸载，来源里找能力包，照 0.12 的 tests/store.test.ts（用例翻译自旧版 `store_tests.rs` 与 `plugin_source.rs`）。

use std::path::{Path, PathBuf};

use ftai_plugin_packs::source::{PreparedPack, find_pack_root, prepare_pack, resolve_subpath};
use ftai_plugin_packs::store::{
    install_pack, list_builtin, list_installed, pack_base, parse_pack_id, read_origin,
    uninstall_pack, write_origin,
};
use ftai_plugin_packs::types::{PackError, PackInstallOrigin, PackInstallSource};
use serde_json::{Value, json};

fn temp() -> (tempfile::TempDir, PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(dir.path()).unwrap();
    (dir, root)
}

/// 写一个能力包：清单加一个文件。
fn write_pack(root: &Path, manifest: Value, manifest_dir: &str) -> PathBuf {
    std::fs::create_dir_all(root.join(manifest_dir)).unwrap();
    std::fs::write(
        root.join(manifest_dir).join("plugin.json"),
        manifest.to_string(),
    )
    .unwrap();
    let version = match &manifest["version"] {
        Value::String(version) => version.clone(),
        _ => "undefined".into(),
    };
    std::fs::write(root.join("README.md"), format!("readme {version}")).unwrap();
    root.to_path_buf()
}

fn pack(root: &Path, manifest: Value) -> PathBuf {
    write_pack(root, manifest, ".ftai-plugin")
}

fn names(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(dir)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    names
}

fn code<T: std::fmt::Debug>(result: Result<T, ftai_remote::RemoteError>) -> String {
    result.unwrap_err().code
}

#[test]
fn ids_split_at_the_last_at_with_plain_segments() {
    assert_eq!(parse_pack_id("demo@manual-1"), Some(("demo", "manual-1")));
    for bad in ["demo", "@ns", "demo@", "a/b@ns", "demo@n.s", "a@b@c"] {
        assert_eq!(parse_pack_id(bad), None, "{bad}");
    }
}

#[test]
fn installs_copy_into_the_cache_skipping_git_and_links_with_an_origin() {
    let (_home_dir, home) = temp();
    let (_src_dir, src) = temp();
    let source = pack(&src, json!({ "name": "demo", "version": "1.0.0" }));
    std::fs::create_dir(source.join(".git")).unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(source.join("README.md"), source.join("link.md")).unwrap();
    let path = install_pack(&source, &pack_base(&home, "demo", "manual-1"), "1.0.0").unwrap();
    let origin = PackInstallOrigin {
        source_type: "local".into(),
        source: Some(source.to_string_lossy().into_owned()),
    };
    write_origin(&path, &origin).unwrap();
    assert_eq!(path, home.join("plugins/cache/manual-1/demo/1.0.0"));
    assert_eq!(
        names(&path),
        [".ftai-install-source.json", ".ftai-plugin", "README.md"]
    );
    let listed = list_installed(&home).unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(
        (
            listed[0].id.as_str(),
            listed[0].name.as_str(),
            listed[0].namespace.as_str(),
            listed[0].version.as_str()
        ),
        ("demo@manual-1", "demo", "manual-1", "1.0.0")
    );
    assert_eq!(listed[0].path, path);
    assert_eq!(listed[0].origin, Some(origin));
}

#[test]
fn new_versions_replace_old_ones_and_same_versions_replace_the_whole_pack() {
    let (_home_dir, home) = temp();
    let base = pack_base(&home, "demo", "manual-1");
    let (_v1_dir, v1) = temp();
    install_pack(
        &pack(&v1, json!({ "name": "demo", "version": "1.0.0" })),
        &base,
        "1.0.0",
    )
    .unwrap();
    let (_v2_dir, v2) = temp();
    install_pack(
        &pack(&v2, json!({ "name": "demo", "version": "2.0.0" })),
        &base,
        "2.0.0",
    )
    .unwrap();
    assert_eq!(names(&base), ["2.0.0"]);
    let (_again_dir, again) = temp();
    let again = pack(&again, json!({ "name": "demo", "version": "2.0.0" }));
    std::fs::write(again.join("README.md"), "replaced").unwrap();
    install_pack(&again, &base, "2.0.0").unwrap();
    assert_eq!(
        std::fs::read_to_string(base.join("2.0.0/README.md")).unwrap(),
        "replaced"
    );
    assert!(
        names(&home.join("plugins/cache/manual-1"))
            .iter()
            .all(|name| !name.starts_with('.'))
    );
}

#[test]
fn the_builtin_namespace_is_skipped_and_broken_packs_are_listed_with_their_problem() {
    let (_home_dir, home) = temp();
    let cache = home.join("plugins/cache");
    pack(
        &cache.join("builtin/stock-card/1.1.0"),
        json!({ "name": "stock-card" }),
    );
    std::fs::create_dir_all(cache.join("manual-1/empty/local")).unwrap();
    pack(
        &cache.join("manual-1/renamed/local"),
        json!({ "name": "other" }),
    );
    let listed: Vec<(String, Option<PackError>)> = list_installed(&home)
        .unwrap()
        .into_iter()
        .map(|pack| (pack.id, pack.error))
        .collect();
    assert_eq!(
        listed,
        [
            (
                "empty@manual-1".to_owned(),
                Some(PackError::ManifestInvalid)
            ),
            (
                "renamed@manual-1".to_owned(),
                Some(PackError::NameMismatch {
                    manifest_name: "other".into()
                })
            ),
        ]
    );
}

#[test]
fn builtin_packs_are_named_after_their_directory_with_the_manifest_version() {
    let (_dir, builtin) = temp();
    pack(
        &builtin.join("stock-card"),
        json!({ "name": "stock-card", "version": "1.1.0" }),
    );
    let listed = list_builtin(&builtin).unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(
        (
            listed[0].id.as_str(),
            listed[0].version.as_str(),
            listed[0].path.clone()
        ),
        ("stock-card@builtin", "1.1.0", builtin.join("stock-card"))
    );
}

#[test]
fn uninstalling_removes_the_pack_its_empty_namespace_and_its_data() {
    let (_home_dir, home) = temp();
    let (_src_dir, src) = temp();
    install_pack(
        &pack(&src, json!({ "name": "demo" })),
        &pack_base(&home, "demo", "ns"),
        "local",
    )
    .unwrap();
    let data = home.join("plugins/data");
    for dir in ["demo@ns", "demo-ns", "my-demo-ns"] {
        std::fs::create_dir_all(data.join(dir)).unwrap();
    }
    uninstall_pack(&home, "demo", "ns").unwrap();
    assert!(list_installed(&home).unwrap().is_empty());
    assert!(!home.join("plugins/cache/ns").exists());
    assert_eq!(names(&data), ["my-demo-ns"]);
    let (_src2_dir, src2) = temp();
    install_pack(
        &pack(&src2, json!({ "name": "my-demo" })),
        &pack_base(&home, "my-demo", "ns"),
        "local",
    )
    .unwrap();
    uninstall_pack(&home, "my-demo", "ns").unwrap();
    assert_eq!(names(&data), ["my-demo-ns"]);
}

#[test]
fn missing_or_broken_origins_are_none() {
    let (_dir, dir) = temp();
    assert_eq!(read_origin(&dir), None);
    std::fs::write(dir.join(".ftai-install-source.json"), r#"{"source":"x"}"#).unwrap();
    assert_eq!(read_origin(&dir), None);
}

#[test]
fn remote_sources_contain_exactly_one_pack_outside_git() {
    let (_repo_dir, repo) = temp();
    write_pack(
        &repo.join("plugins/demo"),
        json!({ "name": "demo" }),
        ".codex-plugin",
    );
    pack(&repo.join(".git/hidden"), json!({ "name": "hidden" }));
    assert_eq!(find_pack_root(&repo).unwrap(), repo.join("plugins/demo"));
    pack(&repo.join("plugins/other"), json!({ "name": "other" }));
    assert_eq!(code(find_pack_root(&repo)), "ftai-packs/multiple-packs");
    let (_empty_dir, empty) = temp();
    assert_eq!(code(find_pack_root(&empty)), "ftai-packs/manifest-missing");
}

#[test]
fn subpaths_stay_inside_the_repository() {
    let (_root_dir, root) = temp();
    let repo = root.join("repository");
    pack(&repo.join("plugins/b"), json!({ "name": "b" }));
    pack(&root.join("outside"), json!({ "name": "outside" }));
    assert_eq!(
        resolve_subpath(&repo, "./plugins/b").unwrap(),
        Some(repo.join("plugins/b"))
    );
    assert_eq!(resolve_subpath(&repo, " / ").unwrap(), None);
    assert_eq!(
        code(resolve_subpath(&repo, "../outside")),
        "ftai-install/source-invalid"
    );
    assert_eq!(
        code(resolve_subpath(&repo, "plugins/missing")),
        "ftai-install/source-invalid"
    );
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(root.join("outside"), repo.join("plugins/escape")).unwrap();
        assert_eq!(
            code(resolve_subpath(&repo, "plugins/escape")),
            "ftai-install/source-invalid"
        );
    }
}

#[tokio::test]
async fn local_sources_are_the_pack_root_itself() {
    let client = reqwest::Client::new();
    let (_work_dir, work) = temp();
    let (_local_dir, local) = temp();
    let local = pack(&local, json!({ "name": "demo" }));
    let path = local.to_string_lossy().into_owned();
    assert_eq!(
        prepare_pack(
            &PackInstallSource::Local { path: path.clone() },
            &work,
            &client
        )
        .await
        .unwrap(),
        PreparedPack {
            root: local.clone(),
            origin: PackInstallOrigin {
                source_type: "local".into(),
                source: Some(path),
            },
        }
    );
    let local_source = |path: &Path| PackInstallSource::Local {
        path: path.to_string_lossy().into_owned(),
    };
    assert_eq!(
        code(prepare_pack(&local_source(Path::new("relative")), &work, &client).await),
        "ftai-install/source-invalid"
    );
    assert_eq!(
        code(prepare_pack(&local_source(&local.join("README.md")), &work, &client).await),
        "ftai-packs/source-not-directory"
    );
    let (_nested_dir, nested) = temp();
    pack(&nested.join("inner"), json!({ "name": "inner" }));
    assert_eq!(
        code(prepare_pack(&local_source(&nested), &work, &client).await),
        "ftai-packs/manifest-missing"
    );
}
