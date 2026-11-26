//! 旧数据的只读访问层，由 0.12 的 `legacy-files.test.ts` 翻译（SQLite 那一项随 goal 的读取一起加）。

use std::path::Path;

use ftai_plugin_importer::legacy_files::LegacyFiles;
use serde_json::json;

fn fixture() -> (tempfile::TempDir, std::path::PathBuf) {
    let root = tempfile::tempdir().unwrap();
    let ftai_home = root.path().join(".ftai");
    std::fs::create_dir_all(ftai_home.join("desktop")).unwrap();
    std::fs::write(ftai_home.join("desktop/sessions.json"), r#"[{"id":"s-1"}]"#).unwrap();
    std::fs::write(ftai_home.join("models.json"), r#"{"providers":"#).unwrap();
    std::fs::write(root.path().join("outside.json"), "{}").unwrap();
    (root, ftai_home)
}

#[tokio::test]
async fn reads_files_under_ftai_home_and_missing_ones_are_none_or_empty() {
    let (_root, ftai_home) = fixture();
    let legacy = LegacyFiles::new(&ftai_home, None);
    assert_eq!(
        legacy.read_json("desktop/sessions.json").await.unwrap(),
        Some(json!([{ "id": "s-1" }]))
    );
    assert_eq!(
        legacy.read_text("desktop/projects.json").await.unwrap(),
        None
    );
    assert_eq!(legacy.list("desktop").await.unwrap(), ["sessions.json"]);
    assert!(legacy.list("sessions").await.unwrap().is_empty());
    assert!(legacy.list_files("sessions").await.unwrap().is_empty());
    // 不是合法 UTF-8 的字节换成替换字符（同 Node 按 utf8 读）
    std::fs::write(ftai_home.join("latin1.txt"), b"caf\xe9").unwrap();
    assert_eq!(
        legacy.read_text("latin1.txt").await.unwrap().as_deref(),
        Some("caf\u{fffd}")
    );
}

#[tokio::test]
async fn only_paths_inside_ftai_home_are_read() {
    let (_root, ftai_home) = fixture();
    let legacy = LegacyFiles::new(&ftai_home, None);
    for path in [
        "../outside.json".to_owned(),
        "desktop/../../outside.json".to_owned(),
        ftai_home
            .join("desktop/sessions.json")
            .to_string_lossy()
            .into_owned(),
    ] {
        assert_eq!(
            legacy.read_text(&path).await.unwrap_err().code,
            "legacy-path",
            "{path}"
        );
    }
    // 在 FTAI_HOME 之内绕一圈的路径照常
    assert_eq!(
        legacy
            .read_json("desktop/../desktop/sessions.json")
            .await
            .unwrap(),
        Some(json!([{ "id": "s-1" }]))
    );
}

#[tokio::test]
async fn rollouts_are_decompressed_and_the_plain_copy_wins_when_both_exist() {
    let (_root, ftai_home) = fixture();
    let dir = ftai_home.join("sessions/2026/01/01");
    std::fs::create_dir_all(&dir).unwrap();
    let compress = |text: &str| zstd::encode_all(text.as_bytes(), 0).unwrap();
    std::fs::write(dir.join("rollout-a.jsonl.zst"), compress("compressed\n")).unwrap();
    std::fs::write(dir.join("rollout-b.jsonl"), "plain\n").unwrap();
    std::fs::write(dir.join("rollout-b.jsonl.zst"), compress("stale\n")).unwrap();
    std::fs::write(dir.join("rollout-c.jsonl.zst"), "not zstd").unwrap();
    let legacy = LegacyFiles::new(&ftai_home, None);
    let read = |name: &str| {
        let path = format!("sessions/2026/01/01/{name}");
        let legacy = &legacy;
        async move { legacy.read_rollout(&path).await }
    };
    assert_eq!(
        read("rollout-a.jsonl").await.unwrap().as_deref(),
        Some("compressed\n")
    );
    assert_eq!(
        read("rollout-a.jsonl.zst").await.unwrap().as_deref(),
        Some("compressed\n")
    );
    assert_eq!(
        read("rollout-b.jsonl.zst").await.unwrap().as_deref(),
        Some("plain\n")
    );
    assert_eq!(read("rollout-missing.jsonl").await.unwrap(), None);
    assert_eq!(
        read("rollout-c.jsonl").await.unwrap_err().code,
        "legacy-unreadable"
    );

    let mut files = legacy.list_files("sessions").await.unwrap();
    files.sort();
    assert_eq!(
        files,
        [
            "sessions/2026/01/01/rollout-a.jsonl.zst",
            "sessions/2026/01/01/rollout-b.jsonl",
            "sessions/2026/01/01/rollout-b.jsonl.zst",
            "sessions/2026/01/01/rollout-c.jsonl.zst",
        ]
    );
}

#[tokio::test]
async fn content_that_is_not_json_is_malformed() {
    let (_root, ftai_home) = fixture();
    assert_eq!(
        LegacyFiles::new(&ftai_home, None)
            .read_json("models.json")
            .await
            .unwrap_err()
            .code,
        "legacy-malformed"
    );
}

#[tokio::test]
async fn preferences_are_read_only_when_given_and_must_be_an_object() {
    let (root, ftai_home) = fixture();
    assert_eq!(
        LegacyFiles::new(&ftai_home, None)
            .read_preferences()
            .await
            .unwrap(),
        None
    );
    let file = root.path().join("preferences.json");
    let legacy = LegacyFiles::new(&ftai_home, Some(&file));
    assert_eq!(legacy.read_preferences().await.unwrap(), None);
    std::fs::write(&file, r#"{"features:disabled":["terminal"]}"#).unwrap();
    assert_eq!(
        serde_json::Value::Object(legacy.read_preferences().await.unwrap().unwrap()),
        json!({ "features:disabled": ["terminal"] })
    );
    std::fs::write(&file, "[]").unwrap();
    assert_eq!(
        legacy.read_preferences().await.unwrap_err().code,
        "legacy-malformed"
    );
}

#[tokio::test]
async fn images_are_read_from_absolute_paths_or_file_urls_only() {
    let (root, ftai_home) = fixture();
    let legacy = LegacyFiles::new(&ftai_home, None);
    let image = root.path().join("shot 1.png");
    std::fs::write(&image, b"png").unwrap();
    let url = url::Url::from_file_path(&image).unwrap().to_string();
    assert!(url.contains("%20"));
    for path in [image.to_string_lossy().into_owned(), url] {
        assert_eq!(
            legacy
                .read_image_attachment(&path)
                .await
                .unwrap()
                .as_deref(),
            Some(b"png".as_slice()),
            "{path}"
        );
    }
    for path in [
        "relative.png",
        "https://example.com/a.png",
        "file://host/a.png",
        "file:///tmp/a%2Fb.png",
    ] {
        assert_eq!(
            legacy.read_image_attachment(path).await.unwrap(),
            None,
            "{path}"
        );
    }
    let missing = root.path().join("missing.png");
    assert_eq!(
        legacy
            .read_image_attachment(&missing.to_string_lossy())
            .await
            .unwrap(),
        None
    );
    // 目录不是图片
    assert_eq!(
        legacy
            .read_image_attachment(&root.path().to_string_lossy())
            .await
            .unwrap(),
        None
    );
}

#[tokio::test]
async fn project_configs_are_only_checked_for_existence() {
    let (root, ftai_home) = fixture();
    let legacy = LegacyFiles::new(&ftai_home, None);
    let project = root.path().join("project");
    std::fs::create_dir_all(project.join(".ftai")).unwrap();
    assert!(
        !legacy
            .project_config_exists(&project.to_string_lossy())
            .await
            .unwrap()
    );
    std::fs::write(project.join(".ftai/config.toml"), "").unwrap();
    assert!(
        legacy
            .project_config_exists(&project.to_string_lossy())
            .await
            .unwrap()
    );
    assert!(!legacy.project_config_exists("project").await.unwrap());
    let gone = Path::new(&root.path().join("gone"))
        .to_string_lossy()
        .into_owned();
    assert!(!legacy.project_config_exists(&gone).await.unwrap());
}

#[tokio::test]
async fn sqlite_databases_are_read_with_their_wal_without_adding_files_and_damage_is_malformed() {
    let (_root, ftai_home) = fixture();
    let legacy = LegacyFiles::new(&ftai_home, None);
    // 同旧版被强制结束：WAL 模式写入后没合并，表和行都只在 -wal 里
    let writer = rusqlite::Connection::open(ftai_home.join("goals_1.sqlite")).unwrap();
    writer
        .execute_batch("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;")
        .unwrap();
    writer
        .execute_batch("CREATE TABLE thread_goals (thread_id TEXT, status TEXT); INSERT INTO thread_goals VALUES ('t-1', 'active'), ('t-2', 'paused');")
        .unwrap();
    let list = || {
        let mut names: Vec<String> = std::fs::read_dir(&ftai_home)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    };
    let files = list();
    assert!(files.contains(&"goals_1.sqlite-wal".to_owned()));
    let rows = legacy
        .query_rows(
            "goals_1.sqlite",
            "SELECT thread_id FROM thread_goals WHERE status = 'active'",
        )
        .await
        .unwrap();
    assert_eq!(
        rows.into_iter()
            .map(serde_json::Value::Object)
            .collect::<Vec<_>>(),
        [json!({ "thread_id": "t-1" })]
    );
    assert_eq!(list(), files);
    drop(writer);

    assert!(
        legacy
            .query_rows("missing.sqlite", "SELECT 1")
            .await
            .unwrap()
            .is_empty()
    );
    std::fs::write(
        ftai_home.join("broken.sqlite"),
        "not a database ".repeat(400),
    )
    .unwrap();
    assert_eq!(
        legacy
            .query_rows("broken.sqlite", "SELECT 1")
            .await
            .unwrap_err()
            .code,
        "legacy-malformed"
    );
}
