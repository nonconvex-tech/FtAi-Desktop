//! 匿名化的真实样本，由 0.12 的 `samples.test.ts` 翻译：回放的期望值由旧版 Rust 生成，还原的消息是 0.12 导入器的快照，都搬自
//! 0.12 导入器的测试（`tests/fixtures/samples/<名字>/`）。

use std::path::PathBuf;
use std::sync::Arc;

use ftai_plugin_importer::legacy::path_uri::PathConvention;
use ftai_plugin_importer::legacy::rollout::parse_rollout;
use ftai_plugin_importer::legacy::session_history::{LegacySessionReader, session_history};
use ftai_plugin_importer::legacy::thread_history::{Turn, build_turns_from_rollout_items};
use ftai_plugin_importer::legacy_files::LegacyFiles;
use serde_json::Value;

fn samples() -> Vec<PathBuf> {
    let root = PathBuf::from(std::env::var_os("CARGO_MANIFEST_DIR").unwrap())
        .join("tests/fixtures/samples");
    let mut dirs: Vec<PathBuf> = std::fs::read_dir(root)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .collect();
    dirs.sort();
    assert!(!dirs.is_empty());
    dirs
}

fn read_json(path: &std::path::Path) -> Value {
    serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}

#[tokio::test]
async fn sample_rollouts_replay_like_the_old_rust_implementation() {
    for dir in samples() {
        let legacy = LegacyFiles::new(&dir.join("ftai"), None);
        let mut rollouts: Vec<String> = [
            legacy.list_files("sessions").await.unwrap(),
            legacy.list_files("archived_sessions").await.unwrap(),
        ]
        .concat()
        .into_iter()
        .filter(|file| {
            let name = file.rsplit('/').next().unwrap();
            name.starts_with("rollout-")
                && (name.ends_with(".jsonl") || name.ends_with(".jsonl.zst"))
        })
        .map(|file| file.trim_end_matches(".zst").to_owned())
        .collect();
        rollouts.sort();
        rollouts.dedup();
        assert!(!rollouts.is_empty());
        for path in rollouts {
            let name = path.rsplit('/').next().unwrap().trim_end_matches(".jsonl");
            let expected = read_json(&dir.join("expected/turns").join(format!("{name}.json")));
            let text = legacy
                .read_rollout(&path)
                .await
                .unwrap()
                .unwrap_or_default();
            let turns =
                build_turns_from_rollout_items(&parse_rollout(&text), PathConvention::Posix);
            let actual = Value::Array(turns.iter().map(Turn::to_json).collect());
            assert_eq!(actual, expected, "{}: {path}", dir.display());
        }
    }
}

#[tokio::test]
async fn sample_sessions_restore_like_the_old_interface() {
    for dir in samples() {
        let legacy = Arc::new(LegacyFiles::new(&dir.join("ftai"), None));
        let reader = LegacySessionReader::open(legacy.clone()).await.unwrap();
        let sessions = legacy
            .read_json("desktop/sessions.json")
            .await
            .unwrap()
            .unwrap();
        let mut compared = 0;
        for session in sessions.as_array().unwrap() {
            let id = session["id"].as_str().unwrap();
            let sources = reader.sources(session).await.unwrap();
            let history = session_history(session, &sources, PathConvention::Posix);
            let file = dir.join("expected/messages").join(format!("{id}.json"));
            assert_eq!(
                history.to_json(),
                read_json(&file),
                "{}: {id}",
                dir.display()
            );
            // 键的顺序也与 0.12 写出的相同（`JSON.stringify(history, null, 2)`）
            let text = format!(
                "{}\n",
                serde_json::to_string_pretty(&history.to_json()).unwrap()
            );
            assert_eq!(
                text,
                std::fs::read_to_string(&file).unwrap(),
                "{}: {id}",
                dir.display()
            );
            compared += 1;
        }
        assert!(compared > 0);
    }
}
