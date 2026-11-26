//! 安装与卸载、单个 SKILL.md 链接的下载，照 0.12 的 tests/install.test.ts（规则翻译自旧版 `catalog_processor.rs` 与
//! `plugin_source.rs`）；git 与 zip 的来源规则在 ftai-install-source 的用例里。

use std::path::{Path, PathBuf};

use axum::Router;
use axum::http::{StatusCode, header};
use axum::response::IntoResponse;
use axum::routing::get;
use ftai_plugin_skills::discovery::SkillHomes;
use ftai_plugin_skills::install::{
    find_skill_root, install_skill, read_install_origin, uninstall_skill,
};
use ftai_plugin_skills::source::{PreparedSource, prepare_source, valid_document_name};
use ftai_plugin_skills::types::{SkillInstallOrigin, SkillInstallSource, SkillInstallSourceType};
use ftai_remote::RemoteError;

fn real(dir: &tempfile::TempDir) -> PathBuf {
    std::fs::canonicalize(dir.path()).unwrap()
}

fn skill_text(name: &str) -> String {
    format!("---\nname: {name}\ndescription: {name} description\n---\n\nBody.\n")
}

fn write_skill(root: &Path, dir: &str, name: &str) -> PathBuf {
    std::fs::create_dir_all(root.join(dir)).unwrap();
    std::fs::write(root.join(dir).join("SKILL.md"), skill_text(name)).unwrap();
    root.join(dir)
}

fn homes(home: &Path) -> SkillHomes {
    SkillHomes {
        ftai_home: home.join(".ftai"),
        agents_home: home.join(".agents"),
        builtin_dir: None,
    }
}

fn origin(source_type: SkillInstallSourceType, source: &str) -> SkillInstallOrigin {
    SkillInstallOrigin {
        source_type,
        source: source.into(),
    }
}

fn code<T: std::fmt::Debug>(result: Result<T, RemoteError>) -> String {
    result.unwrap_err().code
}

fn names(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(dir)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    names
}

#[test]
fn exactly_one_skill_up_to_four_levels_deep_skipping_git() {
    let source_dir = tempfile::tempdir().unwrap();
    let source = real(&source_dir);
    let skill = write_skill(&source.join("a/b/c"), "demo", "demo");
    write_skill(&source.join(".git"), "ignored", "ignored");
    assert_eq!(find_skill_root(&source).unwrap(), skill);

    let deep_dir = tempfile::tempdir().unwrap();
    let deep = real(&deep_dir);
    write_skill(&deep.join("a/b/c/d"), "too-deep", "too-deep");
    assert_eq!(code(find_skill_root(&deep)), "ftai-skills/document-missing");
}

#[test]
fn none_several_or_not_a_directory_are_rejected() {
    let empty = tempfile::tempdir().unwrap();
    assert_eq!(
        code(find_skill_root(&real(&empty))),
        "ftai-skills/document-missing"
    );
    let two_dir = tempfile::tempdir().unwrap();
    let two = real(&two_dir);
    write_skill(&two, "one", "one");
    write_skill(&two, "other", "other");
    assert_eq!(code(find_skill_root(&two)), "ftai-skills/multiple-skills");
    std::fs::write(two.join("file"), "x").unwrap();
    assert_eq!(
        code(find_skill_root(&two.join("file"))),
        "ftai-skills/source-not-directory"
    );
    assert_eq!(
        code(find_skill_root(&two.join("missing"))),
        "ftai-skills/source-not-directory"
    );
}

#[test]
fn installs_into_the_user_directory_with_its_origin_and_executable_bits() {
    let home_dir = tempfile::tempdir().unwrap();
    let h = homes(&real(&home_dir));
    let source_dir = tempfile::tempdir().unwrap();
    let source = real(&source_dir);
    let skill = write_skill(&source, "demo", "demo");
    std::fs::create_dir(skill.join(".git")).unwrap();
    std::fs::write(skill.join(".git/HEAD"), "ref").unwrap();
    std::fs::create_dir(skill.join("scripts")).unwrap();
    std::fs::write(skill.join("scripts/run.sh"), "#!/bin/sh\n").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(
            skill.join("scripts/run.sh"),
            std::fs::Permissions::from_mode(0o755),
        )
        .unwrap();
    }

    let path = install_skill(
        &source,
        &origin(SkillInstallSourceType::Git, "https://example.com/demo.git"),
        &h,
    )
    .unwrap();
    let installed = h.ftai_home.join("skills/demo");
    assert_eq!(path, installed.join("SKILL.md"));
    assert_eq!(std::fs::read_to_string(&path).unwrap(), skill_text("demo"));
    assert_eq!(
        names(&installed),
        [".ftai-install.json", "SKILL.md", "scripts"]
    );
    assert_eq!(
        read_install_origin(&installed),
        Some(origin(
            SkillInstallSourceType::Git,
            "https://example.com/demo.git"
        ))
    );
    assert_eq!(
        std::fs::read_to_string(installed.join(".ftai-install.json")).unwrap(),
        "{\n  \"sourceType\": \"git\",\n  \"source\": \"https://example.com/demo.git\"\n}\n"
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(installed.join("scripts/run.sh"))
            .unwrap()
            .permissions()
            .mode();
        assert_ne!(mode & 0o111, 0);
    }
    // 暂存目录不留下
    assert_eq!(names(&h.ftai_home.join("skills")), ["demo"]);
}

#[test]
fn a_same_named_folder_in_either_user_directory_is_a_conflict() {
    let home_dir = tempfile::tempdir().unwrap();
    let h = homes(&real(&home_dir));
    let source_dir = tempfile::tempdir().unwrap();
    let source = real(&source_dir);
    write_skill(&source, "demo", "demo");
    write_skill(&h.agents_home.join("skills"), "demo", "demo");
    let local = origin(SkillInstallSourceType::Local, &source.to_string_lossy());
    assert_eq!(
        code(install_skill(&source, &local, &h)),
        "ftai-skills/conflict"
    );
    std::fs::remove_dir_all(h.agents_home.join("skills/demo")).unwrap();
    install_skill(&source, &local, &h).unwrap();
    assert_eq!(
        code(install_skill(&source, &local, &h)),
        "ftai-skills/conflict"
    );
}

#[test]
fn invalid_skills_are_rejected_with_their_issue() {
    let home_dir = tempfile::tempdir().unwrap();
    let h = homes(&real(&home_dir));
    let source_dir = tempfile::tempdir().unwrap();
    let source = real(&source_dir);
    std::fs::create_dir(source.join("demo")).unwrap();
    std::fs::write(
        source.join("demo/SKILL.md"),
        "---\nname: Demo Skill\ndescription: d\n---\n",
    )
    .unwrap();
    let error =
        install_skill(&source, &origin(SkillInstallSourceType::Local, "x"), &h).unwrap_err();
    assert_eq!(error.code, "ftai-skills/invalid-skill");
    assert_eq!(
        error.details,
        Some(serde_json::json!({ "issue": "name-invalid", "detail": "Demo Skill" }))
    );
    assert!(!h.ftai_home.join("skills/demo").exists());
}

#[cfg(unix)]
#[test]
fn symbolic_links_in_the_skill_are_rejected_without_leftovers() {
    let home_dir = tempfile::tempdir().unwrap();
    let h = homes(&real(&home_dir));
    let source_dir = tempfile::tempdir().unwrap();
    let source = real(&source_dir);
    let skill = write_skill(&source, "demo", "demo");
    std::os::unix::fs::symlink("/etc/hosts", skill.join("hosts")).unwrap();
    assert_eq!(
        code(install_skill(
            &source,
            &origin(SkillInstallSourceType::Local, "x"),
            &h
        )),
        "ftai-skills/symlink-unsupported"
    );
    assert!(names(&h.ftai_home.join("skills")).is_empty());
}

#[test]
fn the_folder_is_named_after_the_skill_not_the_checkout() {
    let home_dir = tempfile::tempdir().unwrap();
    let h = homes(&real(&home_dir));
    let work_dir = tempfile::tempdir().unwrap();
    let checkout = real(&work_dir).join("checkout");
    std::fs::create_dir(&checkout).unwrap();
    std::fs::write(checkout.join("SKILL.md"), skill_text("taste")).unwrap();
    assert_eq!(
        install_skill(
            &checkout,
            &origin(SkillInstallSourceType::Git, "https://example.com/taste.git"),
            &h
        )
        .unwrap(),
        h.ftai_home.join("skills/taste/SKILL.md")
    );
    let other_dir = tempfile::tempdir().unwrap();
    let other = real(&other_dir);
    write_skill(&other, "renamed-folder", "taste");
    assert_eq!(
        code(install_skill(
            &other,
            &origin(SkillInstallSourceType::Local, "x"),
            &h
        )),
        "ftai-skills/conflict"
    );
}

#[test]
fn only_direct_children_of_the_user_directories_can_be_uninstalled() {
    let home_dir = tempfile::tempdir().unwrap();
    let h = homes(&real(&home_dir));
    let mine = write_skill(&h.ftai_home.join("skills"), "mine", "mine");
    let legacy = write_skill(&h.agents_home.join("skills"), "legacy", "legacy");
    let nested = write_skill(&h.ftai_home.join("skills/group"), "nested", "nested");
    let hidden = write_skill(&h.ftai_home.join("skills"), ".system", "system");
    let project_dir = tempfile::tempdir().unwrap();
    let project = write_skill(&real(&project_dir), "project", "project");

    assert_eq!(
        uninstall_skill(&mine.join("SKILL.md"), &h).unwrap(),
        mine.join("SKILL.md")
    );
    assert!(!mine.exists());
    uninstall_skill(&legacy.join("SKILL.md"), &h).unwrap();
    for dir in [nested, hidden, project] {
        assert_eq!(
            code(uninstall_skill(&dir.join("SKILL.md"), &h)),
            "ftai-skills/not-uninstallable"
        );
    }
    assert_eq!(
        code(uninstall_skill(
            &h.ftai_home.join("skills/gone/SKILL.md"),
            &h
        )),
        "ftai-skills/not-found"
    );
}

#[cfg(unix)]
#[test]
fn skills_linked_into_the_user_directory_cannot_be_uninstalled() {
    let home_dir = tempfile::tempdir().unwrap();
    let h = homes(&real(&home_dir));
    let elsewhere_dir = tempfile::tempdir().unwrap();
    let elsewhere = write_skill(&real(&elsewhere_dir), "linked", "linked");
    std::fs::create_dir_all(h.ftai_home.join("skills")).unwrap();
    std::os::unix::fs::symlink(&elsewhere, h.ftai_home.join("skills/linked")).unwrap();
    assert_eq!(
        code(uninstall_skill(
            &h.ftai_home.join("skills/linked/SKILL.md"),
            &h
        )),
        "ftai-skills/not-uninstallable"
    );
    assert!(elsewhere.is_dir());
}

/// 本机 HTTP 服务：`/start` 跳到 `/skill.md`，`/big` 超过 1 MiB，其余 404。
async fn serve() -> String {
    let app = Router::new()
        .route(
            "/start",
            get(|| async { (StatusCode::FOUND, [(header::LOCATION, "/skill.md")]) }),
        )
        .route("/skill.md", get(|| async { skill_text("doc-skill") }))
        .route("/big", get(|| async { vec![b'x'; 1024 * 1024 + 1] }))
        .fallback(|| async { StatusCode::NOT_FOUND.into_response() });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    format!("http://{address}")
}

fn client() -> reqwest::Client {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap()
}

fn document(url: String, name: &str) -> SkillInstallSource {
    SkillInstallSource::Document {
        url,
        name: name.into(),
    }
}

#[tokio::test]
async fn a_document_link_becomes_a_folder_named_by_the_link_with_its_final_url() {
    let base = serve().await;
    let work_dir = tempfile::tempdir().unwrap();
    let work = real(&work_dir);
    let prepared = prepare_source(
        &document(format!("{base}/start"), "doc-skill"),
        &work,
        &client(),
    )
    .await
    .unwrap();
    assert_eq!(
        prepared,
        PreparedSource {
            root: work.join("doc-skill"),
            label: format!("{base}/skill.md"),
        }
    );
    assert_eq!(
        std::fs::read_to_string(work.join("doc-skill/SKILL.md")).unwrap(),
        skill_text("doc-skill")
    );
}

#[tokio::test]
async fn bad_document_names_schemes_credentials_sizes_and_statuses_are_rejected() {
    let base = serve().await;
    let work_dir = tempfile::tempdir().unwrap();
    let work = real(&work_dir);
    assert_eq!(valid_document_name("ok-name-1"), Some("ok-name-1"));
    for name in ["", "-bad", "bad-", "Bad", "a_b", &"x".repeat(64)] {
        assert_eq!(valid_document_name(name), None, "{name}");
    }
    let cases = [
        (
            document(format!("{base}/x"), "Bad"),
            "ftai-skills/invalid-folder-name",
        ),
        (
            document("ftp://example.com/x".into(), "ok"),
            "ftai-install/source-invalid",
        ),
        (
            document("https://user:pw@example.com/x".into(), "ok"),
            "ftai-install/source-invalid",
        ),
        (
            document(format!("{base}/big"), "ok"),
            "ftai-install/source-invalid",
        ),
        (
            document(format!("{base}/missing"), "ok"),
            "ftai-install/source-invalid",
        ),
    ];
    for (source, expected) in cases {
        assert_eq!(
            code(prepare_source(&source, &work, &client()).await),
            expected,
            "{source:?}"
        );
    }
}

#[tokio::test]
async fn local_paths_must_be_absolute_and_archives_need_https() {
    let work_dir = tempfile::tempdir().unwrap();
    let work = real(&work_dir);
    let local = SkillInstallSource::Local {
        path: "relative/dir".into(),
    };
    assert_eq!(
        code(prepare_source(&local, &work, &client()).await),
        "ftai-install/source-invalid"
    );
    let archive = SkillInstallSource::Url {
        url: "http://example.com/a.zip".into(),
    };
    assert_eq!(
        code(prepare_source(&archive, &work, &client()).await),
        "ftai-install/source-invalid"
    );
}
