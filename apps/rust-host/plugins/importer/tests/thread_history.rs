//! rollout 回放，由 0.12 的 `thread-history.test.ts` 翻译：期望值搬自 0.12 导入器的测试（由旧版 Rust 实现生成，重新生成见
//! `scripts/update-rollout-fixtures.mjs`）。场景覆盖显式与隐式轮次、推理拼接、回滚、中断、迟到的完成与命令、坏行与不落盘的事件、各类工具条目、股票卡片快照、钩子提示。

use std::path::PathBuf;

use ftai_plugin_importer::legacy::path_uri::PathConvention;
use ftai_plugin_importer::legacy::rollout::parse_rollout;
use ftai_plugin_importer::legacy::shlex::shlex_join;
use ftai_plugin_importer::legacy::thread_history::{Turn, build_turns_from_rollout_items};
use serde_json::{Value, json};

/// 测试数据，搬自 0.12 导入器的测试。路径取运行时的 `CARGO_MANIFEST_DIR`：CI 的编译目录在几份检出之间共用。
fn fixtures() -> PathBuf {
    PathBuf::from(std::env::var_os("CARGO_MANIFEST_DIR").unwrap()).join("tests/fixtures")
}

fn replay(name: &str, native: PathConvention) -> Vec<Turn> {
    let text = std::fs::read_to_string(fixtures().join("rollouts").join(name)).unwrap();
    build_turns_from_rollout_items(&parse_rollout(&text), native)
}

fn as_json(turns: &[Turn]) -> Value {
    Value::Array(turns.iter().map(Turn::to_json).collect())
}

#[test]
fn replay_matches_the_old_rust_implementation() {
    let mut scenarios: Vec<String> = std::fs::read_dir(fixtures().join("rollouts"))
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .filter(|name| name.ends_with(".jsonl"))
        .collect();
    scenarios.sort();
    assert!(!scenarios.is_empty());
    for name in scenarios {
        let expected: Value = serde_json::from_str(
            &std::fs::read_to_string(
                fixtures()
                    .join("rollouts")
                    .join(name.replace(".jsonl", ".turns.json")),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(
            as_json(&replay(&name, PathConvention::Posix)),
            expected,
            "{name}"
        );
    }
}

#[test]
fn read_actions_resolve_only_for_a_cwd_in_the_native_convention() {
    // 对照工具在 macOS 上生成期望值，Windows 上的行为单独核对：读文件动作只解析与本机同风格的 cwd
    let turns = replay("tools.jsonl", PathConvention::Windows);
    let actions = |id: &str| {
        turns[0]
            .items
            .iter()
            .find(|item| item["type"] == "commandExecution" && item["id"] == id)
            .unwrap()["commandActions"]
            .clone()
    };
    assert_eq!(
        actions("e3"),
        json!([{ "type": "read", "command": "type a.txt", "name": "a.txt", "path": "C:\\Users\\me\\proj\\a.txt" }])
    );
    assert!(
        !actions("e1")
            .as_array()
            .unwrap()
            .iter()
            .any(|action| action["type"] == "read")
    );
}

#[test]
fn shlex_join_quotes_like_rust_shlex() {
    let words = |words: &[&str]| {
        words
            .iter()
            .map(|word| (*word).to_owned())
            .collect::<Vec<_>>()
    };
    assert_eq!(
        shlex_join(&words(&["ls", "-la", "my dir", "it's", "a$b", ""])),
        r#"ls -la 'my dir' "it's" 'a$b' ''"#
    );
    assert_eq!(
        shlex_join(&words(&["^x", "naïve", "ok-path/./_:@+"])),
        "'^x' 'naïve' ok-path/./_:@+"
    );
    assert_eq!(shlex_join(&words(&["a\0b"])), "<command included NUL byte>");
}
