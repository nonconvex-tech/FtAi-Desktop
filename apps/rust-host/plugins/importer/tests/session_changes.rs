//! 每轮改动，由 0.12 的 `session-changes.test.ts` 翻译：按 diff 还原两侧（新增、删除、修改、末尾换行、二进制与超限），以及记录的
//! 路径、顺序与副本。副本存进真的 workspace-changes 存储（0.12 用替身记下存了什么，这里按内容寻址的位置核对）。

use ftai_plugin_importer::session_changes::{
    FileSides, SaveTurnChanges, Side, file_sides, save_turn_changes,
};
use ftai_plugin_workspace_changes::{Config, WorkspaceChanges};
use serde_json::{Value, json};

fn header(path: &str, from: Option<&str>, to: Option<&str>) -> Vec<String> {
    vec![
        format!("diff --git a/{path} b/{path}"),
        format!(
            "--- {}",
            from.map_or_else(|| format!("a/{path}"), str::to_owned)
        ),
        format!(
            "+++ {}",
            to.map_or_else(|| format!("b/{path}"), str::to_owned)
        ),
    ]
}

fn diff_of(header: Vec<String>, lines: &[&str]) -> String {
    let mut all = header;
    all.extend(lines.iter().map(|line| (*line).to_owned()));
    format!("{}\n", all.join("\n"))
}

fn file(kind: &str, diff: Option<&str>, fields: Value) -> Value {
    let mut file = json!({ "path": "a.txt", "kind": kind, "added": 1, "removed": 1 });
    if let Some(diff) = diff {
        file["diff"] = diff.into();
    }
    for (key, value) in fields.as_object().unwrap() {
        file[key] = value.clone();
    }
    file
}

fn text(text: &str) -> Side {
    Side::Text(text.into())
}

fn sides(before: Side, after: Side) -> FileSides {
    FileSides {
        before,
        after,
        binary: false,
        oversized: false,
    }
}

fn unavailable() -> FileSides {
    sides(Side::Unavailable, Side::Unavailable)
}

#[test]
fn added_and_deleted_files_come_from_the_plus_and_minus_lines() {
    // 末尾没有换行的标记照样还原
    let added = diff_of(
        header("a.txt", Some("/dev/null"), None),
        &["@@ -0,0 +1,2 @@", "+one", "+two"],
    );
    assert_eq!(
        file_sides(&file("add", Some(&added), json!({})), None),
        sides(Side::Absent, text("one\ntwo\n"))
    );
    let no_newline = diff_of(
        header("a.txt", Some("/dev/null"), None),
        &[
            "@@ -0,0 +1,2 @@",
            "+one",
            "+two",
            "\\ No newline at end of file",
        ],
    );
    assert_eq!(
        file_sides(&file("add", Some(&no_newline), json!({})), None).after,
        text("one\ntwo")
    );
    let deleted = diff_of(
        header("a.txt", Some("a/a.txt"), Some("/dev/null")),
        &["@@ -1,2 +0,0 @@", "-one", "-two"],
    );
    assert_eq!(
        file_sides(&file("delete", Some(&deleted), json!({})), None),
        sides(text("one\ntwo\n"), Side::Absent)
    );
    // 逐次的文件记录里，新增的 diff 可能就是全文
    assert_eq!(
        file_sides(&file("add", Some("raw\ncontent\n"), json!({})), None).after,
        text("raw\ncontent\n")
    );
}

#[test]
fn updates_reverse_the_diff_on_the_snapshot_taken_at_the_end_of_the_turn() {
    // 没有快照、快照对不上的两侧都还原不出
    let diff = diff_of(
        header("a.txt", None, None),
        &[
            "@@ -2,3 +2,3 @@",
            " b",
            "-c",
            "+C",
            " d",
            "@@ -8,2 +8,3 @@",
            " h",
            " i",
            "+j",
        ],
    );
    let after = "a\nb\nC\nd\ne\nf\ng\nh\ni\nj\n";
    assert_eq!(
        file_sides(&file("update", Some(&diff), json!({})), Some(after)),
        sides(text("a\nb\nc\nd\ne\nf\ng\nh\ni\n"), text(after))
    );
    assert_eq!(
        file_sides(&file("update", Some(&diff), json!({})), None),
        unavailable()
    );
    // 之后又被改过：上下文对不上
    assert_eq!(
        file_sides(
            &file("update", Some(&diff), json!({})),
            Some(&after.replacen('d', "D", 1))
        ),
        unavailable()
    );
    // 改后末尾的换行与 diff 说的不一致
    assert_eq!(
        file_sides(
            &file("update", Some(&diff), json!({})),
            Some(&after[..after.len() - 1])
        ),
        unavailable()
    );
}

#[test]
fn the_no_newline_marker_applies_to_the_side_it_follows() {
    let diff = diff_of(
        header("a.txt", None, None),
        &[
            "@@ -1,2 +1,2 @@",
            " a",
            "-b",
            "\\ No newline at end of file",
            "+b",
        ],
    );
    assert_eq!(
        file_sides(&file("update", Some(&diff), json!({})), Some("a\nb\n")).before,
        text("a\nb")
    );
    let removed = diff_of(
        header("a.txt", None, None),
        &[
            "@@ -1,2 +1,2 @@",
            " a",
            "-b",
            "+b",
            "\\ No newline at end of file",
        ],
    );
    assert_eq!(
        file_sides(&file("update", Some(&removed), json!({})), Some("a\nb")).before,
        text("a\nb\n")
    );
}

#[test]
fn binary_and_too_large_files_are_marked_without_sides() {
    let binary = diff_of(
        header("img.png", None, None),
        &["Binary files a/img.png and b/img.png differ"],
    );
    assert_eq!(
        file_sides(&file("update", Some(&binary), json!({})), Some("x")),
        FileSides {
            binary: true,
            ..unavailable()
        }
    );
    assert_eq!(
        file_sides(&file("add", None, json!({ "tooLarge": true })), None),
        FileSides {
            oversized: true,
            ..unavailable()
        }
    );
}

#[test]
fn records_list_assistant_summaries_with_relative_paths_and_captured_sides() {
    // 只记助手消息上的摘要；快照按这一轮找（绝对路径按工作目录解析），文件照旧的顺序、工作目录内的换成相对路径，两侧存进这个
    // 会话的副本
    let summary = json!({
        "threadId": "t", "turnId": "turn-1", "cwd": "/w",
        "files": [
            file("update", Some(&diff_of(header("src/b.txt", None, None), &["@@ -1 +1 @@", "-old", "+new"])), json!({ "path": "src/b.txt" })),
            file("add", Some(&diff_of(header("a.txt", Some("/dev/null"), None), &["@@ -0,0 +1 @@", "+hi"])), json!({ "path": "/w/a.txt", "added": 1, "removed": 0 })),
            file("update", Some(&diff_of(header("c.txt", None, None), &["@@ -1 +1 @@", "-x", "+y"])), json!({ "path": "c.txt", "oldPath": "old-c.txt" })),
        ],
    });
    let messages = vec![
        json!({ "id": "u", "sessionId": "s", "role": "user", "content": "", "createdAt": 1, "turnChanges": summary }),
        json!({ "id": "a", "sessionId": "s", "role": "assistant", "content": "", "createdAt": 2, "turnChanges": summary }),
    ];
    let local_changes = vec![
        json!({ "id": "other", "cwd": "/w", "threadId": "t", "turnId": "turn-2", "createdAt": 9, "status": "completed", "changes": [], "snapshots": [{ "path": "/w/src/b.txt", "exists": true, "text": "wrong\n" }] }),
        json!({ "id": "r", "cwd": "/w", "threadId": "t", "turnId": "turn-1", "createdAt": 5, "status": "completed", "changes": [], "snapshots": [{ "path": "/w/src/b.txt", "exists": true, "text": "new\n" }, { "path": "c.txt", "exists": true, "text": "y\n" }] }),
    ];
    let dir = tempfile::tempdir().unwrap();
    let config: Config = serde_json::from_value(json!({ "home": dir.path() })).unwrap();
    let store = WorkspaceChanges::new(&config);
    let changes = save_turn_changes(
        &messages,
        &SaveTurnChanges {
            session_id: "import-s",
            cwd: "/fallback",
            local_changes: &local_changes,
            store: &store,
        },
    )
    .unwrap();
    assert_eq!(changes.keys().collect::<Vec<_>>(), ["a"]);
    let record = &changes["a"];
    // 键序同 0.12
    let keys: Vec<&String> = record.as_object().unwrap().keys().collect();
    assert_eq!(keys, ["cwd", "files", "total", "added", "deleted", "store"]);
    assert_eq!(record["cwd"], "/w");
    assert_eq!(record["total"], 3);
    assert_eq!(record["added"], 3);
    assert_eq!(record["deleted"], 2);
    assert_eq!(record["store"], json!({ "session": "import-s" }));
    let files = record["files"].as_array().unwrap();
    let listed: Vec<(&Value, &Value, &Value, Option<&Value>)> = files
        .iter()
        .map(|entry| {
            (
                &entry["path"],
                &entry["display"],
                &entry["status"],
                entry.get("oldPath"),
            )
        })
        .collect();
    assert_eq!(
        listed,
        [
            (
                &json!("src/b.txt"),
                &json!("src/b.txt"),
                &json!("modified"),
                None
            ),
            (&json!("a.txt"), &json!("a.txt"), &json!("added"), None),
            (
                &json!("c.txt"),
                &json!("c.txt"),
                &json!("renamed"),
                Some(&json!("old-c.txt"))
            ),
        ]
    );
    // 副本按内容寻址：同样的内容存同一个位置
    let capture = |content: &str| {
        serde_json::to_value(store.save_content("import-s", content.as_bytes()).unwrap()).unwrap()
    };
    let sides: Vec<(&Value, &Value)> = files
        .iter()
        .map(|entry| (&entry["before"], &entry["after"]))
        .collect();
    assert_eq!(
        sides,
        [
            (&capture("old\n"), &capture("new\n")),
            (&json!({ "kind": "absent" }), &capture("hi\n")),
            (&capture("x\n"), &capture("y\n")),
        ]
    );
}

#[test]
fn snapshots_match_by_path_resolved_against_the_working_directory() {
    // 摘要与快照一侧绝对、一侧相对，或带 `./`、`..` 时同样找得到（main 的 acbc75dc：两侧都按工作目录规范化）
    let summary = json!({
        "threadId": "t", "turnId": "turn-1", "cwd": "/w",
        "files": [
            file("update", Some(&diff_of(header("src/b.txt", None, None), &["@@ -1 +1 @@", "-old", "+new"])), json!({ "path": "/w/src/b.txt" })),
            file("update", Some(&diff_of(header("c.txt", None, None), &["@@ -1 +1 @@", "-x", "+y"])), json!({ "path": "lib/../c.txt" })),
        ],
    });
    let messages = vec![
        json!({ "id": "a", "sessionId": "s", "role": "assistant", "content": "", "createdAt": 2, "turnChanges": summary }),
    ];
    let local_changes = vec![
        json!({ "id": "r", "cwd": "/w", "threadId": "t", "turnId": "turn-1", "createdAt": 5, "status": "completed", "changes": [], "snapshots": [{ "path": "./src/b.txt", "exists": true, "text": "new\n" }, { "path": "/w/c.txt", "exists": true, "text": "y\n" }] }),
    ];
    let dir = tempfile::tempdir().unwrap();
    let config: Config = serde_json::from_value(json!({ "home": dir.path() })).unwrap();
    let store = WorkspaceChanges::new(&config);
    let changes = save_turn_changes(
        &messages,
        &SaveTurnChanges {
            session_id: "import-s",
            cwd: "/fallback",
            local_changes: &local_changes,
            store: &store,
        },
    )
    .unwrap();
    let capture = |content: &str| {
        serde_json::to_value(store.save_content("import-s", content.as_bytes()).unwrap()).unwrap()
    };
    let sides: Vec<(&Value, &Value)> = changes["a"]["files"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| (&entry["before"], &entry["after"]))
        .collect();
    assert_eq!(
        sides,
        [
            (&capture("old\n"), &capture("new\n")),
            (&capture("x\n"), &capture("y\n")),
        ]
    );
}
