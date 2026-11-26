//! 模型的文件搜索工具 glob 与 grep（0.12 的 `tool-fs-search`，组合同 0.12：`sampleOverCapGlobResults: false`，其余取默认）：名字、
//! 说明、参数、校验、给模型看的文本、tool/result 的 `meta`（搜索卡片）与失败的文字照搬。搜索本身见 [`ripgrep`]，按会话
//! 当前的工作目录，在阻塞线程上跑，执行被丢掉（取消、超时）时停下。
//!
//! - glob：找路径匹配 glob 的文件（含隐藏与被忽略的，不含版本库目录），按修改时间从早到晚，最多给 100 条。
//! - grep：按 ripgrep 的正则搜文件内容（照 .gitignore 等忽略），按文件分组给 `Line N: <行>`，最多 250 处，每行最多 2000 字节。
//! - 超出条数上限时把完整结果存进溢出存储（crate::spill），告诉模型存在哪里；没有存储时说存不下。两个工具都限时 30 秒。

pub mod ripgrep;

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use ftai_ext::{ToolExecution, ToolSchema};
use ftai_framework::{Context, PluginSpec};
use futures::FutureExt;
use futures::future::BoxFuture;
use serde_json::{Value, json};

use self::ripgrep::{Limits, LineMatch, SearchCode, SearchError};
use crate::args;
use crate::registry::{Assemble, TOOLS, Tool, ToolExecutor, ToolResult};
use crate::spill::{SPILL, SpillRef};

/// 一次 glob 最多给模型的路径数（globMaxResults）。
const GLOB_MAX_RESULTS: usize = 100;
/// 一次 grep 最多给模型的匹配数（grepMaxMatches）。
const GREP_MAX_MATCHES: usize = 250;
/// 每行匹配最多给的字节数（grepMaxLineBytes）。
const GREP_MAX_LINE_BYTES: usize = 2000;
/// 搜索卡片 `meta` 序列化后最多的字节数（searchMetaMaxBytes）：`meta` 随会话落盘，溢出策略只截正文不截它。
const SEARCH_META_MAX_BYTES: usize = 65536;
const LIMITS: Limits = Limits {
    raw_output_max_bytes: 20_000_000,
    stderr_max_bytes: 64 * 1024,
};
/// 两个工具的时限（timeoutMs）。
const SEARCH_TIMEOUT: Duration = Duration::from_secs(30);

/// 系统提示段的位置（0.12 的 `system-prompt` 的 TOOL_GLOB、TOOL_GREP）。
const TOOL_GLOB_ORDER: i32 = 1400;
const TOOL_GREP_ORDER: i32 = 1500;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Kind {
    Glob,
    Grep,
}

impl Kind {
    fn schema(self) -> ToolSchema {
        let (name, description, parameters) = match self {
            Kind::Glob => (
                "glob",
                format!(
                    "Find files, not directories, whose paths match a glob pattern, including hidden and ignored files (excluding VCS directories such as .git and .svn). Returns up to {GLOB_MAX_RESULTS} paths sorted oldest-first by modification time; if more match, the newest paths are truncated and the complete list is saved to a file."
                ),
                json!({
                    "type": "object",
                    "properties": {
                        "pattern": { "type": "string", "description": "Glob pattern to match file paths against (e.g. \"**/*.ts\", \"src/**/*.test.js\"). A pattern with no \"/\" matches the basename at any depth, so \"*\" and \"*.ts\" both search the whole tree; include a separator to anchor the depth." },
                        "path": { "type": "string", "description": "Directory to search in. Defaults to the current working directory; a relative path resolves against it." }
                    },
                    "required": ["pattern"]
                }),
            ),
            Kind::Grep => (
                "grep",
                format!(
                    "Search file contents with a single-line ripgrep (Rust) regular expression (case-sensitive by default; use `(?i)` for case-insensitive). Skips hidden, .gitignore/.ignore/.rgignore-ignored, and binary files unless an explicit file `path` is given. Returns matching lines with line numbers, grouped by file (up to {GREP_MAX_MATCHES} matches, {GREP_MAX_LINE_BYTES} bytes per line); a larger result reports where the complete match list was saved."
                ),
                json!({
                    "type": "object",
                    "properties": {
                        "pattern": { "type": "string", "description": "Single-line Rust regular expression to search for (case-sensitive by default; prefix `(?i)` for case-insensitive; no \\n, \\0, backreferences, or look-around)." },
                        "path": { "type": "string", "description": "File or directory to search. Defaults to the current working directory; a relative path resolves against it." },
                        "include": { "type": "string", "description": "One glob filter for which files to search (e.g. \"*.ts\", \"*.{js,jsx}\"). Not a list; negation is not supported." }
                    },
                    "required": ["pattern"]
                }),
            ),
        };
        ToolSchema {
            name: name.into(),
            description,
            parameters,
        }
    }
}

/// 参数的取值不对：普通异常，只有说明（同 0.12 的 parseGlobArgs、parseGrepArgs 抛的 Error）。
fn plain(message: &str) -> ToolResult {
    ToolResult::error(message)
}

/// 可选的 path：给了就不能是空白。
fn optional_path(value: &Value) -> Result<Option<String>, ToolResult> {
    match value.get("path").and_then(Value::as_str) {
        Some(path) if path.trim().is_empty() => {
            Err(plain("path must be a non-empty string when given"))
        }
        path => Ok(path.map(str::to_owned)),
    }
}

/// include 只能是一个不取反的 glob（0.12 的 validateInclude）；花括号里的逗号是一个 glob 的多选，不算列表。
fn check_include(include: &str) -> Result<(), ToolResult> {
    if include.trim().is_empty() {
        return Err(plain("include must be a non-empty glob when given"));
    }
    if include.starts_with('!') {
        return Err(plain(
            "include must be a positive glob filter; negated patterns (\"!…\") are not supported",
        ));
    }
    let mut depth = 0usize;
    for c in include.chars() {
        match c {
            '{' => depth += 1,
            '}' => depth = depth.saturating_sub(1),
            ',' if depth == 0 => {
                return Err(plain(
                    "include must be one glob, not a comma-separated list (use {a,b} alternation instead)",
                ));
            }
            _ => {}
        }
    }
    Ok(())
}

struct SearchTool {
    kind: Kind,
    ctx: Context,
}

impl ToolExecutor for SearchTool {
    fn execute(&self, exec: ToolExecution, cwd: PathBuf) -> BoxFuture<'static, ToolResult> {
        let (kind, ctx) = (self.kind, self.ctx.clone());
        async move {
            let value = args::parse(&exec.arguments);
            let violations = args::violations(&kind.schema().parameters, &value);
            if !violations.is_empty() {
                return ToolResult::failed(
                    &format!("invalid arguments: {}", violations.join("; ")),
                    "ToolArgsError",
                    "INVALID_ARGS",
                );
            }
            let outcome = match kind {
                Kind::Glob => glob(&ctx, &exec, cwd, &value).await,
                Kind::Grep => grep(&ctx, &exec, cwd, &value).await,
            };
            outcome.unwrap_or_else(|failure| failure)
        }
        .boxed()
    }

    fn timeout(&self) -> Option<Duration> {
        Some(SEARCH_TIMEOUT)
    }
}

/// 执行被丢掉时置位，阻塞的搜索随之停下（0.12 的 exec.signal）。
struct CancelOnDrop(Arc<AtomicBool>);

impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        self.0.store(true, Ordering::Relaxed);
    }
}

/// 在阻塞线程上跑一次搜索。
async fn blocking<T: Send + 'static>(
    tool: &'static str,
    run: impl FnOnce(&AtomicBool) -> Result<T, SearchError> + Send + 'static,
) -> Result<T, ToolResult> {
    let cancelled = Arc::new(AtomicBool::new(false));
    let _guard = CancelOnDrop(cancelled.clone());
    let flag = cancelled.clone();
    tokio::task::spawn_blocking(move || run(&flag))
        .await
        .unwrap_or_else(|_| {
            Err(SearchError {
                code: SearchCode::Failed,
                message: format!("{tool} search failed: the search thread panicked"),
            })
        })
        .map_err(|error| ToolResult::failed(&error.message, "SearchError", error.code.as_str()))
}

/// 完整结果存进溢出存储（0.12 的 trySaveFormattedResult）。存不下时记日志、返回 None，搜索照样算成功。
async fn save(
    ctx: &Context,
    exec: &ToolExecution,
    name: &str,
    content: String,
) -> Option<SpillRef> {
    let Some(store) = ctx.get(SPILL) else {
        tracing::warn!(
            "tool-fs-search: no spill store; complete {} result not saved",
            exec.name
        );
        return None;
    };
    match store.save_text(&exec.agent.id, name, content).await {
        Ok(spill) => Some(spill),
        Err(error) => {
            tracing::warn!(
                "tool-fs-search: saving the {} result failed: {error}; complete result not saved",
                exec.name
            );
            None
        }
    }
}

async fn glob(
    ctx: &Context,
    exec: &ToolExecution,
    cwd: PathBuf,
    value: &Value,
) -> Result<ToolResult, ToolResult> {
    let pattern = value["pattern"].as_str().unwrap_or_default().to_owned();
    if pattern.trim().is_empty() {
        return Err(plain("pattern must be a non-empty string"));
    }
    let path = optional_path(value)?;
    let paths = blocking("glob", move |cancelled| {
        ripgrep::list_files(&cwd, &pattern, path.as_deref(), &LIMITS, cancelled).map(|paths| {
            paths
                .into_iter()
                .map(|path| to_workdir_relative(&path, &cwd))
                .collect::<Vec<_>>()
        })
    })
    .await?;
    let page = &paths[..paths.len().min(GLOB_MAX_RESULTS)];
    let truncated = paths.len() > GLOB_MAX_RESULTS;
    let text = if paths.is_empty() {
        "No files found".to_owned()
    } else if !truncated {
        paths.join("\n")
    } else {
        let spill = save(ctx, exec, "glob-results.txt", paths.join("\n")).await;
        let recovery = match &spill {
            Some(spill) => format!(
                "Full sorted result stored at: {}. {}",
                spill.locator, spill.retrieval_hint
            ),
            None => {
                "The complete result could not be saved; narrow pattern or path to see more.".into()
            }
        };
        format!(
            "{}\n\n(Showing {} of {} paths. {recovery})",
            page.join("\n"),
            page.len(),
            paths.len()
        )
    };
    let meta = cap_meta(
        json!({ "shape": "paths", "paths": page, "truncated": truncated, "total": paths.len() }),
        "paths",
    );
    Ok(ToolResult::ok(text).with_meta(meta))
}

async fn grep(
    ctx: &Context,
    exec: &ToolExecution,
    cwd: PathBuf,
    value: &Value,
) -> Result<ToolResult, ToolResult> {
    // 空白是合法的正则，只拒绝空串
    let pattern = value["pattern"].as_str().unwrap_or_default().to_owned();
    if pattern.is_empty() {
        return Err(plain("pattern must be a non-empty string"));
    }
    let path = optional_path(value)?;
    let include = value
        .get("include")
        .and_then(Value::as_str)
        .map(str::to_owned);
    if let Some(include) = &include {
        check_include(include)?;
    }
    let matches = blocking("grep", move |cancelled| {
        ripgrep::search(
            &cwd,
            &pattern,
            path.as_deref(),
            include.as_deref(),
            &LIMITS,
            cancelled,
        )
        .map(|matches| {
            matches
                .into_iter()
                .map(|found| LineMatch {
                    path: to_workdir_relative(&found.path, &cwd),
                    ..found
                })
                .collect::<Vec<_>>()
        })
    })
    .await?;
    let previewed: Vec<LineMatch> = matches
        .iter()
        .map(|found| LineMatch {
            line: preview_line(&found.line),
            ..found.clone()
        })
        .collect();
    let kept = &previewed[..previewed.len().min(GREP_MAX_MATCHES)];
    let truncated = previewed.len() > GREP_MAX_MATCHES;
    let text = if previewed.is_empty() {
        "No matches found".to_owned()
    } else if !truncated {
        format!(
            "Found {} {}\n\n{}",
            previewed.len(),
            match_noun(previewed.len()),
            group_text(kept)
        )
    } else {
        let full = format!(
            "Found {} {}\n\n{}",
            previewed.len(),
            match_noun(previewed.len()),
            group_text(&previewed)
        );
        let spill = save(ctx, exec, "grep-results.txt", full).await;
        let recovery = match &spill {
            Some(spill) => format!("Full grep result stored at: {}. {}", spill.locator, spill.retrieval_hint),
            None => "The complete result could not be saved; narrow pattern, path, or include to see more.".into(),
        };
        format!(
            "Found {} of {} matches\n\n{}\n\n({recovery})",
            kept.len(),
            previewed.len(),
            group_text(kept)
        )
    };
    let files: Vec<Value> = group(kept)
        .into_iter()
        .map(|(path, lines)| {
            let matches: Vec<Value> = lines
                .iter()
                .map(|found| json!({ "lineNumber": found.line_number, "line": found.line }))
                .collect();
            json!({ "path": path, "matches": matches })
        })
        .collect();
    let meta = cap_meta(
        json!({ "shape": "matches", "files": files, "truncated": truncated, "total": previewed.len() }),
        "files",
    );
    Ok(ToolResult::ok(text).with_meta(meta))
}

fn match_noun(count: usize) -> &'static str {
    if count == 1 { "match" } else { "matches" }
}

/// 一行匹配的预览（0.12 的 previewLine）：最多 2000 字节、退到字符边界，截过的标上 ` (line truncated)`。
fn preview_line(line: &str) -> String {
    if line.len() <= GREP_MAX_LINE_BYTES {
        return line.to_owned();
    }
    let mut cut = GREP_MAX_LINE_BYTES;
    while !line.is_char_boundary(cut) {
        cut -= 1;
    }
    format!("{} (line truncated)", &line[..cut])
}

/// 按文件分组，文件按第一次出现的先后（0.12 的 groupMatchesByFile）。
fn group(matches: &[LineMatch]) -> Vec<(&str, Vec<&LineMatch>)> {
    let mut groups: Vec<(&str, Vec<&LineMatch>)> = Vec::new();
    for found in matches {
        match groups.iter_mut().find(|(path, _)| *path == found.path) {
            Some((_, lines)) => lines.push(found),
            None => groups.push((&found.path, vec![found])),
        }
    }
    groups
}

/// 给模型看的分组（0.12 的 formatGrepMatches）：路径一行，下面每处 `Line N: <行>`，文件之间空一行。
fn group_text(matches: &[LineMatch]) -> String {
    group(matches)
        .into_iter()
        .map(|(path, lines)| {
            let lines: Vec<String> = lines
                .iter()
                .map(|found| format!("Line {}: {}", found.line_number, found.line))
                .collect();
            format!("{path}\n{}", lines.join("\n"))
        })
        .collect::<Vec<_>>()
        .join("\n\n")
}

/// `meta` 太大时从尾部去掉文件或路径（至少留一项），并标上截过（0.12 的 capMetaBytes）。
fn cap_meta(mut meta: Value, items: &str) -> Value {
    let size = |meta: &Value| meta.to_string().len();
    if size(&meta) <= SEARCH_META_MAX_BYTES {
        return meta;
    }
    meta["truncated"] = true.into();
    while meta[items].as_array().is_some_and(|list| list.len() > 1)
        && size(&meta) > SEARCH_META_MAX_BYTES
    {
        meta[items].as_array_mut().unwrap().pop();
    }
    meta
}

/// 工作目录里的绝对路径换成相对路径，其余原样（0.12 的 toWorkdirRelative）。前缀的比较同 Node 的 path.relative：
/// Windows 上不分大小写，余下的部分保留原来的写法；其他平台按字面比较（macOS 的文件系统虽不分大小写，Node 也不管）。
fn to_workdir_relative(path: &str, workdir: &Path) -> String {
    relative_to(path, workdir, cfg!(windows))
}

fn relative_to(path: &str, workdir: &Path, ignore_case: bool) -> String {
    let target = Path::new(path);
    if !target.is_absolute() {
        return path.to_owned();
    }
    let (workdir, target) = (normalize(workdir), normalize(target));
    let same = |a: &std::path::Component<'_>, b: &std::path::Component<'_>| {
        if ignore_case {
            a.as_os_str().to_string_lossy().to_lowercase()
                == b.as_os_str().to_string_lossy().to_lowercase()
        } else {
            a == b
        }
    };
    let mut rest = target.components();
    for expected in workdir.components() {
        match rest.next() {
            Some(component) if same(&component, &expected) => {}
            _ => return path.to_owned(),
        }
    }
    let rest = rest.as_path();
    if rest.as_os_str().is_empty() {
        ".".into()
    } else {
        rest.to_string_lossy().into_owned()
    }
}

/// 按字面去掉 `.` 与 `..`（Node 的 path.resolve 对绝对路径的处理）。
fn normalize(path: &Path) -> PathBuf {
    use std::path::Component;
    let mut normalized = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                normalized.pop();
            }
            other => normalized.push(other),
        }
    }
    normalized
}

fn has_tool(input: &Assemble<'_>, name: &str) -> bool {
    input.tools.iter().any(|tool| tool.schema.name == name)
}

fn glob_guidance(input: &Assemble<'_>) -> String {
    if !has_tool(input, "glob") {
        return String::new();
    }
    if has_tool(input, "bash") {
        "Use the glob tool — not shell find — to discover files by path pattern.".into()
    } else if has_tool(input, "pwsh") {
        "Use the glob tool — not shell Get-ChildItem — to discover files by path pattern.".into()
    } else {
        "Use the glob tool to discover files by path pattern.".into()
    }
}

fn grep_guidance(input: &Assemble<'_>) -> String {
    if !has_tool(input, "grep") {
        return String::new();
    }
    let shell_hint = if has_tool(input, "bash") {
        " — not shell grep or rg —"
    } else if has_tool(input, "pwsh") {
        " — not shell Select-String —"
    } else {
        ""
    };
    let read = if has_tool(input, "read") {
        " Use read on a matched file when you need surrounding context."
    } else {
        ""
    };
    format!("Use the grep tool{shell_hint} to search file contents.{read}")
}

/// glob 与 grep（插件名 `tool-fs-search`）与各自的用法段。
pub fn plugin() -> PluginSpec {
    PluginSpec::new("tool-fs-search", |ctx: Context, (): ()| async move {
        let registry = ctx
            .get(TOOLS)
            .ok_or_else(|| anyhow::anyhow!("tool registry is gone"))?;
        for kind in [Kind::Glob, Kind::Grep] {
            registry.register(
                &ctx,
                None,
                Tool {
                    schema: kind.schema(),
                    executor: Arc::new(SearchTool {
                        kind,
                        ctx: ctx.clone(),
                    }),
                    needs_approval: false,
                },
            )?;
        }
        registry.section_with(
            &ctx,
            None,
            "tool:glob",
            TOOL_GLOB_ORDER,
            Arc::new(glob_guidance),
        );
        registry.section_with(
            &ctx,
            None,
            "tool:grep",
            TOOL_GREP_ORDER,
            Arc::new(grep_guidance),
        );
        Ok(())
    })
    .inject(&[TOOLS.name()])
}

#[cfg(test)]
mod tests {
    use super::*;

    fn found(path: &str, line_number: u64, line: &str) -> LineMatch {
        LineMatch {
            path: path.into(),
            line_number,
            line: line.into(),
        }
    }

    #[test]
    fn include_must_be_one_positive_glob() {
        assert!(check_include("*.{ts,tsx}").is_ok());
        assert_eq!(
            check_include("*.ts,*.js").unwrap_err().text(),
            "Error: include must be one glob, not a comma-separated list (use {a,b} alternation instead)"
        );
        assert!(check_include("!*.md").is_err());
        assert!(check_include(" ").is_err());
    }

    #[test]
    fn previews_cut_at_a_char_boundary() {
        assert_eq!(preview_line("short"), "short");
        let long = format!("{}é", "a".repeat(GREP_MAX_LINE_BYTES - 1));
        assert_eq!(
            preview_line(&long),
            format!("{} (line truncated)", "a".repeat(GREP_MAX_LINE_BYTES - 1))
        );
        assert_eq!(
            preview_line(&"b".repeat(GREP_MAX_LINE_BYTES)).len(),
            GREP_MAX_LINE_BYTES
        );
    }

    #[test]
    fn matches_group_by_file_in_first_seen_order() {
        let matches = [
            found("b.rs", 3, "x"),
            found("a.rs", 1, "y"),
            found("b.rs", 9, "z"),
        ];
        assert_eq!(
            group_text(&matches),
            "b.rs\nLine 3: x\nLine 9: z\n\na.rs\nLine 1: y"
        );
    }

    #[test]
    fn oversized_meta_drops_trailing_items() {
        let paths: Vec<String> = (0..100)
            .map(|i| format!("{i}-{}", "p".repeat(1000)))
            .collect();
        let meta = cap_meta(
            json!({ "shape": "paths", "paths": paths, "truncated": false, "total": 100 }),
            "paths",
        );
        let kept = meta["paths"].as_array().unwrap().len();
        assert!(kept < 100 && kept > 1);
        assert_eq!(meta["truncated"], true);
        assert!(meta.to_string().len() <= SEARCH_META_MAX_BYTES);
    }

    #[test]
    fn absolute_paths_inside_the_workdir_become_relative() {
        let workdir = Path::new("/w/x");
        assert_eq!(to_workdir_relative("/w/x/a/b", workdir), "a/b");
        assert_eq!(to_workdir_relative("/w/x/./a/../c", workdir), "c");
        assert_eq!(to_workdir_relative("/w/x", workdir), ".");
        assert_eq!(to_workdir_relative("/w/y/a", workdir), "/w/y/a");
        assert_eq!(to_workdir_relative("src/a", workdir), "src/a");
        // 只差大小写：Windows 上（同 Node 的 win32 path.relative）换成相对路径，余下的保留原来的写法；其他平台不换
        assert_eq!(relative_to("/W/X/Src/A.rs", workdir, true), "Src/A.rs");
        assert_eq!(relative_to("/W/X", workdir, true), ".");
        assert_eq!(relative_to("/W/Xy/a", workdir, true), "/W/Xy/a");
        assert_eq!(relative_to("/W/X/a", workdir, false), "/W/X/a");
    }

    #[cfg(windows)]
    #[test]
    fn windows_paths_differing_only_in_case_become_relative() {
        let workdir = Path::new(r"C:\Users\Me\Proj");
        assert_eq!(
            to_workdir_relative(r"c:\users\me\proj\Src\Main.rs", workdir),
            r"Src\Main.rs"
        );
        assert_eq!(
            to_workdir_relative(r"C:/USERS/me/PROJ/a/b.txt", workdir),
            r"a\b.txt"
        );
        assert_eq!(to_workdir_relative(r"c:\USERS\ME\PROJ", workdir), ".");
        assert_eq!(
            to_workdir_relative(r"D:\Users\Me\Proj\a", workdir),
            r"D:\Users\Me\Proj\a"
        );
    }

    struct StubExecutor;
    impl ToolExecutor for StubExecutor {
        fn execute(&self, _exec: ToolExecution, _cwd: PathBuf) -> BoxFuture<'static, ToolResult> {
            async { ToolResult::ok("") }.boxed()
        }
    }

    #[test]
    fn search_schemas_and_sections_follow_cwd_bounds_and_platform() {
        let glob = Kind::Glob.schema();
        assert!(glob.description.contains("oldest-first"));
        assert!(glob.description.contains("newest paths are truncated"));
        assert!(glob.description.contains(".git and .svn"));
        assert_eq!(
            glob.parameters["properties"]["path"]["description"],
            "Directory to search in. Defaults to the current working directory; a relative path resolves against it."
        );

        let grep = Kind::Grep.schema();
        assert!(grep.description.contains("case-sensitive by default"));
        assert!(grep.description.contains("(?i)"));
        assert!(grep.description.contains("single-line"));
        assert!(
            grep.description
                .contains("unless an explicit file `path` is given")
        );
        assert!(grep.description.contains("2000 bytes per line"));
        assert_eq!(
            grep.parameters["properties"]["path"]["description"],
            "File or directory to search. Defaults to the current working directory; a relative path resolves against it."
        );

        let exec = Arc::new(StubExecutor);
        let mk = |name: &str| Tool {
            schema: ToolSchema {
                name: name.to_owned(),
                description: String::new(),
                parameters: json!({ "type": "object", "properties": {} }),
            },
            executor: exec.clone(),
            needs_approval: false,
        };
        let win_tools = [mk("glob"), mk("grep"), mk("pwsh"), mk("read")];
        let win = Assemble {
            session_id: "s1",
            cwd: Path::new("/w"),
            events: &[],
            tools: &win_tools,
            deferred: &[],
        };
        assert!(glob_guidance(&win).contains("Get-ChildItem"));
        assert!(grep_guidance(&win).contains("Select-String"));
        assert!(grep_guidance(&win).contains("Use read"));
    }
}
