//! zip 解包与来源的检查、下载，照 0.12 的 tests/fetch.test.ts（规则与用例翻译自旧版 `plugin_source.rs`）。

use std::io::Write;
use std::path::Path;

use axum::Router;
use axum::http::{StatusCode, header};
use axum::response::IntoResponse;
use axum::routing::get;
use ftai_install_source::{
    ArchiveLinks, SOURCE_INVALID, download, extract_zip, fetch_archive, fetch_archive_with_sha256,
    fetch_git, is_sha256_hex, resolve_archive_link_target, verify_sha256_hex,
};
use url::Url;
use zip::write::SimpleFileOptions;

/// 打一个 zip；`links` 里的条目打成 Unix 符号链接。
fn zip(files: &[(&str, &str)], links: &[(&str, &str)]) -> Vec<u8> {
    let mut writer = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
    let options = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
    for (name, content) in files {
        writer.start_file(*name, options).unwrap();
        writer.write_all(content.as_bytes()).unwrap();
    }
    for (name, target) in links {
        writer.add_symlink(*name, *target, options).unwrap();
    }
    writer.finish().unwrap().into_inner()
}

fn read(path: &Path) -> String {
    std::fs::read_to_string(path).unwrap()
}

#[test]
fn files_are_extracted_and_links_inside_the_archive_are_copied() {
    let out = tempfile::tempdir().unwrap();
    let bytes = zip(
        &[
            ("repo/skill/SKILL.md", "skill"),
            ("repo/shared/notes.md", "notes"),
        ],
        &[
            ("repo/skill/notes.md", "../shared/notes.md"),
            ("repo/skill/shared", "../shared"),
        ],
    );
    extract_zip(&bytes, out.path(), ArchiveLinks::Materialize).unwrap();
    assert_eq!(read(&out.path().join("repo/skill/notes.md")), "notes");
    assert_eq!(
        read(&out.path().join("repo/skill/shared/notes.md")),
        "notes"
    );
    assert!(
        !std::fs::symlink_metadata(out.path().join("repo/skill/notes.md"))
            .unwrap()
            .file_type()
            .is_symlink()
    );
}

#[test]
fn unsafe_and_cyclic_links_and_non_zip_content_are_rejected() {
    let out = tempfile::tempdir().unwrap();
    let error = |bytes: &[u8], dir: &str, links: ArchiveLinks| {
        extract_zip(bytes, &out.path().join(dir), links)
            .unwrap_err()
            .0
    };
    let escape = zip(&[("a.txt", "a")], &[("link", "../../etc/passwd")]);
    assert!(error(&escape, "escape", ArchiveLinks::Materialize).contains("unsafe symbolic link"));
    let cycle = zip(&[("dir/sub/a.txt", "a")], &[("dir/sub/self", "..")]);
    assert!(error(&cycle, "cycle", ArchiveLinks::Materialize).contains("cyclic symbolic link"));
    assert!(
        error(b"not a zip", "bad", ArchiveLinks::Materialize).contains("not a valid ZIP archive")
    );
    let linked = zip(&[("a.txt", "a")], &[("b.txt", "a.txt")]);
    assert!(
        error(&linked, "reject", ArchiveLinks::Reject).contains("archive entry is a symbolic link")
    );
}

#[test]
fn entries_escaping_the_destination_are_rejected() {
    let out = tempfile::tempdir().unwrap();
    let bytes = zip(&[("../evil.txt", "x")], &[]);
    let error =
        extract_zip(&bytes, &out.path().join("dest"), ArchiveLinks::Materialize).unwrap_err();
    assert_eq!(error.0, "invalid relative path: ../evil.txt");
    assert!(!out.path().join("evil.txt").exists());
}

#[test]
fn link_targets_resolve_inside_the_archive() {
    assert_eq!(
        resolve_archive_link_target("a/b", "../c").as_deref(),
        Some("a/c")
    );
    assert_eq!(
        resolve_archive_link_target("", "./x/./y").as_deref(),
        Some("x/y")
    );
    assert_eq!(resolve_archive_link_target("a", "../.."), None);
    assert_eq!(resolve_archive_link_target("a", "/etc"), None);
    assert_eq!(resolve_archive_link_target("a", "C:\\x"), None);
    assert_eq!(resolve_archive_link_target("a", ""), None);
}

/// 本机 HTTP 服务：`/start` 跳到 `/file`，`/big` 11 字节，其余 404。
async fn serve() -> String {
    let app = Router::new()
        .route(
            "/start",
            get(|| async { (StatusCode::FOUND, [(header::LOCATION, "/file")]) }),
        )
        .route("/file", get(|| async { "content" }))
        .route("/big", get(|| async { vec![0u8; 11] }))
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

#[tokio::test]
async fn downloads_follow_redirects_and_enforce_limits() {
    let base = serve().await;
    let any_http = |url: &Url| url.scheme() == "http";
    let url = |path: &str| Url::parse(&format!("{base}{path}")).unwrap();
    let (bytes, final_url) = download(&client(), url("/start"), any_http, 10)
        .await
        .unwrap();
    assert_eq!(bytes, b"content");
    assert_eq!(final_url.as_str(), format!("{base}/file"));
    for (path, limit, allowed) in [
        ("/big", 10, true),
        ("/missing", 10, true),
        ("/start", 10, false),
    ] {
        let error = download(&client(), url(path), |_: &Url| allowed, limit)
            .await
            .unwrap_err();
        assert_eq!(error.code, SOURCE_INVALID, "{path}");
    }
    let error = download(&client(), url("/start"), |_: &Url| false, 10)
        .await
        .unwrap_err();
    assert_eq!(
        error.message,
        "install source is invalid: redirect to http: is not allowed"
    );
}

#[tokio::test]
async fn archives_need_https_and_git_needs_https_or_ssh_without_credentials() {
    let work = tempfile::tempdir().unwrap();
    let destination = work.path().join("target");
    for source in ["http://example.com/a.zip", "https://u:p@example.com/a.zip"] {
        let error = fetch_archive(&client(), source, &destination)
            .await
            .unwrap_err();
        assert_eq!(error.code, SOURCE_INVALID, "{source}");
    }
    for (url, reference) in [
        ("file:///tmp/repo", None),
        ("https://token@example.com/r.git", None),
        ("https://example.com/r.git", Some(" ")),
    ] {
        let error = fetch_git(url, reference, &destination).await.unwrap_err();
        assert_eq!(error.code, SOURCE_INVALID, "{url}");
    }
    assert!(!destination.exists());
}

#[tokio::test]
async fn git_failures_carry_the_git_output() {
    // git 只收 https 与 ssh，本机仓库经 file:// 会被拒：连一个没人监听的 ssh 端口，看报错带上 git 的输出
    let work = tempfile::tempdir().unwrap();
    let error = fetch_git(
        "ssh://127.0.0.1:1/nowhere.git",
        Some("main"),
        &work.path().join("checkout"),
    )
    .await
    .unwrap_err();
    assert_eq!(error.code, SOURCE_INVALID);
    assert!(
        error.details.unwrap()["reason"]
            .as_str()
            .is_some_and(|reason| !reason.is_empty())
    );
}

#[tokio::test]
async fn archive_sha256_validation_accepts_matching_digest_and_rejects_malformed_or_mismatch() {
    // SHA-256("hello")
    let expected = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";
    assert!(is_sha256_hex(expected));
    assert!(!is_sha256_hex("short"));
    assert!(!is_sha256_hex(&"z".repeat(64)));
    assert!(verify_sha256_hex(b"hello", expected));
    assert!(verify_sha256_hex(b"hello", &expected.to_uppercase()));
    assert!(!verify_sha256_hex(b"world", expected));

    let work = tempfile::tempdir().unwrap();
    let err = fetch_archive_with_sha256(
        &client(),
        "https://example.com/a.zip",
        &work.path().join("target"),
        Some("not-a-sha256"),
    )
    .await
    .unwrap_err();
    assert_eq!(err.code, SOURCE_INVALID);
}
