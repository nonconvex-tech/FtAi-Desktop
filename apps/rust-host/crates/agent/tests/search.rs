//! 文件搜索工具 glob 与 grep（crate::search）：直接经工具注册表执行，核对给模型的文本、tool/result 的错误码与 `meta`，
//! 以及超出条数上限时存进溢出存储的完整结果。

use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use ftai_agent::registry::{TOOLS, ToolRegistry, ToolResult};
use ftai_agent::spill::{SPILL, SpillStore};
use ftai_ext::{AgentRef, ToolErrorInfo, ToolExecution};
use ftai_framework::{App, PluginStatus};
use serde_json::{Value, json};

struct Host {
    _app: App,
    registry: Arc<ToolRegistry>,
}

async fn host(spill: Option<&Path>) -> Host {
    let app = App::new();
    let registry = Arc::new(ToolRegistry::default());
    app.context().provide(TOOLS, registry.clone()).unwrap();
    if let Some(base) = spill {
        app.context()
            .provide(SPILL, SpillStore::new(base.to_path_buf()))
            .unwrap();
    }
    app.register(ftai_agent::search::plugin()).unwrap();
    app.compose(&[("tool-fs-search", Value::Null)]).unwrap();
    assert_eq!(
        app.settled("tool-fs-search").await.unwrap(),
        PluginStatus::Active
    );
    Host {
        _app: app,
        registry,
    }
}

impl Host {
    async fn call(&self, cwd: &Path, name: &str, arguments: Value) -> ToolResult {
        let tool = self
            .registry
            .view("s1")
            .into_iter()
            .find(|tool| tool.schema.name == name)
            .unwrap();
        let exec = ToolExecution {
            root_call_id: None,
            token: format!("s1-{name}"),
            call_id: format!("call-{name}"),
            name: name.to_owned(),
            arguments: arguments.to_string(),
            agent: AgentRef {
                id: "s1".into(),
                cwd: Some(cwd.to_string_lossy().into_owned()),
            },
            model: None,
        };
        tool.executor.execute(exec, cwd.to_path_buf()).await
    }
}

/// 写一个文件，修改时间定在某个时刻之后若干秒（glob 按修改时间排序）。
fn write(root: &Path, path: &str, content: &str, second: u64) {
    let path = root.join(path);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(&path, content).unwrap();
    let file = std::fs::File::options().write(true).open(&path).unwrap();
    file.set_modified(SystemTime::UNIX_EPOCH + Duration::from_secs(1_700_000_000 + second))
        .unwrap();
}

fn search_error(code: &str) -> Option<ToolErrorInfo> {
    Some(ToolErrorInfo::new("SearchError", code))
}

/// 一个 git 仓库（ignore 认 `.git` 才读 .gitignore）：被忽略的、隐藏的、版本库里的文件各一个。
fn repository() -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    write(root, ".git/HEAD", "ref: refs/heads/main\n", 0);
    write(root, ".gitignore", "ignored.txt\n", 1);
    write(root, ".ignore", "skipped.md\n", 2);
    write(root, "src/b.rs", "fn b() {}\n// needle b\n", 5);
    write(root, "src/a.rs", "// needle a\r\n", 3);
    write(root, "ignored.txt", "needle ignored\n", 4);
    write(root, "skipped.md", "needle skipped\n", 6);
    write(root, ".hidden/h.txt", "needle hidden\n", 7);
    dir
}

#[tokio::test]
async fn glob_lists_hidden_and_ignored_files_oldest_first() {
    let dir = repository();
    let host = host(None).await;
    let all = host
        .call(dir.path(), "glob", json!({ "pattern": "*" }))
        .await;
    // 不读忽略文件、含隐藏文件、不含版本库目录；按修改时间从早到晚
    assert_eq!(
        all.text(),
        ".gitignore\n.ignore\nsrc/a.rs\nignored.txt\nsrc/b.rs\nskipped.md\n.hidden/h.txt"
    );
    assert_eq!(all.error, None);
    let rust = host
        .call(
            dir.path(),
            "glob",
            json!({ "pattern": "*.rs", "path": "./src/" }),
        )
        .await;
    // 给了相对路径时以它开头；结果带搜索卡片的 meta
    assert_eq!(rust.text(), "./src/a.rs\n./src/b.rs");
    assert_eq!(
        rust.meta,
        Some(
            json!({ "shape": "paths", "paths": ["./src/a.rs", "./src/b.rs"], "truncated": false, "total": 2 })
        )
    );
    // 绝对路径在工作目录里时显示成相对路径
    let absolute = host
        .call(
            dir.path(),
            "glob",
            json!({ "pattern": "*.rs", "path": dir.path().join("src") }),
        )
        .await;
    assert_eq!(absolute.text(), "src/a.rs\nsrc/b.rs");
    let none = host
        .call(dir.path(), "glob", json!({ "pattern": "*.zzz" }))
        .await;
    assert_eq!(none.text(), "No files found");
}

#[tokio::test]
async fn grep_follows_ignore_rules_and_groups_matches_by_file() {
    let dir = repository();
    let host = host(None).await;
    let found = host
        .call(dir.path(), "grep", json!({ "pattern": "needle" }))
        .await;
    // 跳过被忽略的与隐藏的；文件按路径排好，行尾的 \r\n 去掉
    assert_eq!(
        found.text(),
        "Found 2 matches\n\nsrc/a.rs\nLine 1: // needle a\n\nsrc/b.rs\nLine 2: // needle b"
    );
    assert_eq!(
        found.meta,
        Some(json!({
            "shape": "matches",
            "files": [
                { "path": "src/a.rs", "matches": [{ "lineNumber": 1, "line": "// needle a" }] },
                { "path": "src/b.rs", "matches": [{ "lineNumber": 2, "line": "// needle b" }] },
            ],
            "truncated": false,
            "total": 2,
        }))
    );
    // 直接给出的文件不受忽略规则影响
    let explicit = host
        .call(
            dir.path(),
            "grep",
            json!({ "pattern": "needle", "path": "ignored.txt" }),
        )
        .await;
    assert_eq!(
        explicit.text(),
        "Found 1 match\n\nignored.txt\nLine 1: needle ignored"
    );
    let filtered = host
        .call(
            dir.path(),
            "grep",
            json!({ "pattern": "fn", "include": "*.{rs,md}" }),
        )
        .await;
    assert_eq!(
        filtered.text(),
        "Found 1 match\n\nsrc/b.rs\nLine 1: fn b() {}"
    );
    let none = host
        .call(dir.path(), "grep", json!({ "pattern": "absent" }))
        .await;
    assert_eq!(none.text(), "No matches found");
    assert_eq!(none.error, None);
}

#[tokio::test]
async fn over_cap_results_are_saved_for_the_model_to_read() {
    let dir = tempfile::tempdir().unwrap();
    for i in 0..105 {
        write(
            dir.path(),
            &format!("f{i:03}.txt"),
            "needle\nneedle\nneedle\n",
            i,
        );
    }
    let spill = tempfile::tempdir().unwrap();
    let host = host(Some(spill.path())).await;
    let glob = host
        .call(dir.path(), "glob", json!({ "pattern": "*.txt" }))
        .await;
    let text = glob.text();
    let (page, footer) = text.rsplit_once("\n\n").unwrap();
    assert_eq!(page.lines().count(), 100);
    assert!(page.starts_with("f000.txt\nf001.txt\n"));
    let locator = footer
        .strip_prefix("(Showing 100 of 105 paths. Full sorted result stored at: ")
        .unwrap()
        .strip_suffix(". Use read with offset/limit, or grep this path to search within it.)")
        .unwrap();
    assert!(locator.ends_with("-glob-results.txt"));
    let saved = std::fs::read_to_string(locator).unwrap();
    assert_eq!(saved.lines().count(), 105);
    assert_eq!(glob.meta.as_ref().unwrap()["truncated"], true);
    assert_eq!(glob.meta.as_ref().unwrap()["total"], 105);

    // 315 处匹配：给前 250 处，完整的按同样的格式存下
    let grep = host
        .call(dir.path(), "grep", json!({ "pattern": "needle" }))
        .await;
    assert!(
        grep.text()
            .starts_with("Found 250 of 315 matches\n\nf000.txt\nLine 1: needle\n")
    );
    let text = grep.text();
    let locator = text
        .rsplit_once("(Full grep result stored at: ")
        .unwrap()
        .1
        .split_once(". Use read")
        .unwrap()
        .0;
    let saved = std::fs::read_to_string(locator).unwrap();
    assert!(saved.starts_with("Found 315 matches\n\nf000.txt\nLine 1: needle\n"));
    assert!(saved.ends_with("f104.txt\nLine 1: needle\nLine 2: needle\nLine 3: needle"));
    assert_eq!(grep.meta.as_ref().unwrap()["total"], 315);

    // 没有溢出存储时照样成功，告诉模型存不下
    let bare = self::host(None).await;
    let unsaved = bare
        .call(dir.path(), "glob", json!({ "pattern": "*.txt" }))
        .await;
    assert!(unsaved.text().ends_with(
        "(Showing 100 of 105 paths. The complete result could not be saved; narrow pattern or path to see more.)"
    ));
    assert!(!unsaved.is_error);
}

#[tokio::test]
async fn failures_carry_search_codes_and_plain_argument_errors() {
    let dir = repository();
    let host = host(None).await;
    let call = |name: &'static str, arguments: Value| host.call(dir.path(), name, arguments);

    let regex = call("grep", json!({ "pattern": "(" })).await;
    assert_eq!(
        regex.text(),
        "Error: grep pattern rejected by ripgrep: rg: regex parse error:\n    (?:()\n    ^\nerror: unclosed group"
    );
    assert_eq!(regex.error, search_error("SEARCH_INVALID_PATTERN"));
    let glob = call("glob", json!({ "pattern": "[" })).await;
    assert_eq!(
        glob.text(),
        "Error: glob pattern rejected by ripgrep: rg: error parsing glob '[': unclosed character class; missing ']'"
    );
    // 不给 path 时一个文件也没搜到，同 rg 算出错
    let nothing = call("grep", json!({ "pattern": "needle", "include": "*.zzz" })).await;
    assert_eq!(
        nothing.text(),
        "Error: grep search failed (exit 2): rg: No files were searched because every candidate file was skipped by `include`, `.gitignore`/`.ignore`/`.rgignore`, or hidden-file filtering. Broaden or omit `include`, or pass an explicit file or directory in `path`."
    );
    assert_eq!(nothing.error, search_error("SEARCH_FAILED"));
    let missing = call("grep", json!({ "pattern": "needle", "path": "nope" })).await;
    assert_eq!(
        missing.text(),
        "Error: grep search failed (exit 2): rg: nope: IO error for operation on nope: No such file or directory (os error 2)"
    );

    // 参数的取值不对：普通错误，没有错误码
    let list = call("grep", json!({ "pattern": "a", "include": "*.ts,*.js" })).await;
    assert_eq!(
        list.text(),
        "Error: include must be one glob, not a comma-separated list (use {a,b} alternation instead)"
    );
    assert_eq!(list.error, None);
    let empty = call("grep", json!({ "pattern": "" })).await;
    assert_eq!(empty.text(), "Error: pattern must be a non-empty string");
    let blank = call("glob", json!({ "pattern": "*", "path": " " })).await;
    assert_eq!(
        blank.text(),
        "Error: path must be a non-empty string when given"
    );
    let invalid = call("glob", json!({})).await;
    assert_eq!(
        invalid.error,
        Some(ToolErrorInfo::new("ToolArgsError", "INVALID_ARGS"))
    );
}
