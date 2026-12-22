//! ripgrep 的进程内等价。0.12 的 glob 与 grep 起 ripgrep 15 的子进程（`rg --no-config --files …`、`rg --no-config
//! --json …`），这里直接用 rg 自己的库（ignore、grep-searcher、grep-regex），设置逐项照 rg 15 的默认值
//! （`crates/core/flags/hiargs.rs`）：
//!
//! - 遍历：列文件时 `--no-ignore --hidden`，搜内容时按默认读 .gitignore（仅限 git 仓库）、.ignore、.rgignore、git 的
//!   全局排除与 `info/exclude`、上级目录里的忽略文件，跳过隐藏文件；都不跟随符号链接。`--glob` 照 rg 以工作目录为根。
//!   只处理普通文件；直接给出的不是目录的路径照样处理（rg 的 explicit）。
//! - 路径照 rg 打印：不给 path 时相对工作目录、不带 `./`；给相对路径时以它开头；给绝对路径时是绝对路径。
//! - 搜内容：Rust 正则、区分大小写、按行匹配；文件编码按 BOM 识别（UTF-16 转成 UTF-8）；遍历到的文件遇到 NUL 就当
//!   二进制停下，直接给出的文件把 NUL 换成换行接着搜。
//! - 失败照 rg 的退出码：遍历或读文件出错、不给 path 时一个文件也没搜到，都算出错（退出码 2），哪怕已经找到结果；诊断
//!   照 rg 写到 stderr 的样子（`rg: ` 开头），交给 0.12 同样的分类与文字。
//!
//! 与 rg 不同的地方：不用内存映射。rg 在 Linux 与 Windows 上搜单个文件时用它（macOS 上从不用），映射之后取消不了，只能等
//! 整个文件搜完；普通读取在每次读之前看取消标志，三个平台的结果也一致。
//!
//! 与 0.12 不同的地方：rg 多线程搜内容时文件的先后不定，这里按路径排好；原始输出的上限（20 MB）按 rg 的输出估算：
//! 列文件是确切的字节数，搜内容按路径与匹配行的字节数计（rg 的 JSON 还有字段开销，实际更早触顶）。

use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Mutex, PoisonError};
use std::time::SystemTime;

use grep_matcher::LineTerminator;
use grep_regex::{RegexMatcher, RegexMatcherBuilder};
use grep_searcher::{BinaryDetection, Searcher, SearcherBuilder, Sink, SinkMatch};
use ignore::overrides::{Override, OverrideBuilder};
use ignore::{DirEntry, WalkBuilder, WalkState};

/// 搜索失败的分类（0.12 的 `tool-fs-search` 的 SearchErrorCode）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SearchCode {
    InvalidPattern,
    Failed,
    RawOutputOverflow,
    Aborted,
}

impl SearchCode {
    pub fn as_str(self) -> &'static str {
        match self {
            SearchCode::InvalidPattern => "SEARCH_INVALID_PATTERN",
            SearchCode::Failed => "SEARCH_FAILED",
            SearchCode::RawOutputOverflow => "SEARCH_RAW_OUTPUT_OVERFLOW",
            SearchCode::Aborted => "SEARCH_ABORTED",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SearchError {
    pub code: SearchCode,
    pub message: String,
}

impl SearchError {
    fn new(code: SearchCode, message: String) -> SearchError {
        SearchError { code, message }
    }
}

/// 一次搜索的上限（0.12 的 `tool-fs-search` 的配置，取默认值）。
pub struct Limits {
    pub raw_output_max_bytes: usize,
    pub stderr_max_bytes: usize,
}

/// 一处匹配：rg 打印的路径、行号与这一行（去掉行尾的换行）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LineMatch {
    pub path: String,
    pub line_number: u64,
    pub line: String,
}

/// 列文件时排除的版本库目录（0.12 的 GLOB_VCS_EXCLUDES）。每个名字两条：任意深度的目录本身（遍历时剪掉），以及其中
/// 的内容（path 本身就在这种目录里时，前一条匹配不到）。
const VCS_EXCLUDES: [&str; 6] = [".git", ".svn", ".hg", ".bzr", ".jj", ".sl"];

/// 搜索的范围：遍历哪里、路径怎么打印、`--glob` 以哪里为根。
struct Scope {
    walk: PathBuf,
    /// 给了相对路径：遍历到的路径把 `walk` 这段换回模型给的写法。
    given: Option<(String, String)>,
    /// 没给 path：rg 搜 `./`，打印时去掉 `./`。
    implicit: bool,
    workdir: PathBuf,
    /// rg 的当前目录（子进程的工作目录，getcwd 给的是解析过链接的路径）。
    cwd: PathBuf,
}

impl Scope {
    fn new(workdir: &Path, path: Option<&str>) -> Scope {
        let cwd = dunce::canonicalize(workdir).unwrap_or_else(|_| workdir.to_path_buf());
        match path {
            None => Scope {
                walk: workdir.to_path_buf(),
                given: None,
                implicit: true,
                workdir: workdir.to_path_buf(),
                cwd,
            },
            Some(path) => {
                let walk = workdir.join(path);
                let given = (!Path::new(path).is_absolute())
                    .then(|| (walk.to_string_lossy().into_owned(), path.to_owned()));
                Scope {
                    walk,
                    given,
                    implicit: false,
                    workdir: workdir.to_path_buf(),
                    cwd,
                }
            }
        }
    }

    /// rg 遍历时看到的路径（诊断里用它）：不给 path 时是 `./` 开头的相对路径。
    fn raw(&self, path: &Path) -> String {
        let text = path.to_string_lossy();
        if self.implicit {
            return match path.strip_prefix(&self.workdir) {
                Ok(rest) if rest.as_os_str().is_empty() => "./".into(),
                Ok(rest) => format!("./{}", rest.to_string_lossy()),
                Err(_) => text.into_owned(),
            };
        }
        match &self.given {
            Some((walk, given)) => match text.strip_prefix(walk.as_str()) {
                Some(rest) => format!("{given}{rest}"),
                None => text.into_owned(),
            },
            None => text.into_owned(),
        }
    }

    /// rg 打印的路径：不给 path 时去掉开头的 `./`（rg 的 strip_dot_prefix）。
    fn display(&self, path: &Path) -> String {
        if self.implicit {
            if let Ok(rest) = path.strip_prefix(&self.workdir) {
                return rest.to_string_lossy().into_owned();
            }
        }
        self.raw(path)
    }

    /// `--glob` 的匹配器。rg 以当前目录为根：遍历到的相对路径直接比，绝对路径先去掉当前目录。这里遍历的都是绝对路径，
    /// 给的是相对路径（或不给）时以未解析的工作目录为根，去掉的正好是 rg 看到的相对路径之前那一段。
    fn overrides(&self, globs: &[String]) -> Result<Override, ignore::Error> {
        if globs.is_empty() {
            return Ok(Override::empty());
        }
        let root = if self.given.is_none() && !self.implicit {
            &self.cwd
        } else {
            &self.workdir
        };
        let mut builder = OverrideBuilder::new(root);
        for glob in globs {
            builder.add(glob)?;
        }
        builder.build()
    }

    /// 这个遍历项是不是要处理的文件（rg 的 HaystackBuilder::build）：直接给出的不是目录的路径，或普通文件。
    fn haystack(&self, entry: &DirEntry) -> Option<Haystack> {
        let is_dir = entry.file_type().is_some_and(|kind| kind.is_dir())
            || (entry.path_is_symlink() && entry.path().is_dir());
        let explicit = entry.depth() == 0 && !is_dir;
        let is_file = entry.file_type().is_some_and(|kind| kind.is_file());
        (explicit || is_file).then(|| Haystack {
            path: entry.path().to_path_buf(),
            explicit,
        })
    }
}

struct Haystack {
    path: PathBuf,
    explicit: bool,
}

/// 写到 stderr 的诊断与「出过错」的标记（rg 的 err_message）。
#[derive(Default)]
struct Diagnostics {
    lines: Mutex<Vec<String>>,
}

impl Diagnostics {
    fn error(&self, message: String) {
        self.lines
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .push(format!("rg: {message}"));
    }

    /// 有诊断时按退出码 2 分类（0.12 的 classifyRunFailure）。多线程时先后不定，排好再拼。
    fn failure(self, tool: &str, limits: &Limits) -> Option<SearchError> {
        let mut lines = self
            .lines
            .into_inner()
            .unwrap_or_else(PoisonError::into_inner);
        if lines.is_empty() {
            return None;
        }
        lines.sort();
        let stderr = excerpt(&lines.join("\n"), limits.stderr_max_bytes);
        let lowered = stderr.to_lowercase();
        Some(
            if lowered.contains("regex parse error") || lowered.contains("error parsing glob") {
                SearchError::new(
                    SearchCode::InvalidPattern,
                    format!("{tool} pattern rejected by ripgrep: {stderr}"),
                )
            } else {
                SearchError::new(
                    SearchCode::Failed,
                    format!("{tool} search failed (exit 2): {stderr}"),
                )
            },
        )
    }
}

/// stderr 的摘录（0.12 的 stderrExcerpt）：子进程只留最后 `max` 个字节，丢过的标上 `[stderr truncated]`。
fn excerpt(text: &str, max: usize) -> String {
    let text = text.trim();
    if text.len() <= max {
        return text.to_owned();
    }
    let mut start = text.len() - max;
    while !text.is_char_boundary(start) {
        start += 1;
    }
    format!("{} [stderr truncated]", text[start..].trim())
}

/// 遍历出错的说明（ignore::Error 的 Display），其中的路径换成 rg 看到的写法。
fn describe(error: &ignore::Error, scope: &Scope) -> String {
    use ignore::Error;
    match error {
        Error::Partial(errors) => errors
            .iter()
            .map(|error| describe(error, scope))
            .collect::<Vec<_>>()
            .join("\n"),
        Error::WithLineNumber { line, err } => format!("line {line}: {}", describe(err, scope)),
        Error::WithPath { path, err } => format!("{}: {}", scope.raw(path), describe(err, scope)),
        Error::WithDepth { err, .. } => describe(err, scope),
        Error::Loop { ancestor, child } => format!(
            "File system loop found: {} points to an ancestor {}",
            scope.raw(child),
            scope.raw(ancestor)
        ),
        // 单线程遍历的错误来自 walkdir，它的说明里又带一遍路径
        Error::Io(io) => match io
            .get_ref()
            .and_then(|inner| inner.downcast_ref::<walkdir::Error>())
        {
            Some(walk) => match (walk.path(), walk.io_error()) {
                (Some(path), Some(inner)) => {
                    format!("IO error for operation on {}: {inner}", scope.raw(path))
                }
                _ => walk.to_string(),
            },
            None => io.to_string(),
        },
        other => other.to_string(),
    }
}

fn aborted(tool: &str) -> SearchError {
    SearchError::new(
        SearchCode::Aborted,
        format!("{tool} was aborted before completion (tool timeout or caller cancellation)"),
    )
}

/// 原始输出超过上限：按实际工具可用参数给出缩小范围的提示（`glob` 没有 `include` 参数）。
fn overflow(tool: &str, limits: &Limits) -> SearchError {
    let scope = if tool == "glob" {
        "pattern or path"
    } else {
        "pattern, path, or include"
    };
    SearchError::new(
        SearchCode::RawOutputOverflow,
        format!(
            "{tool} produced more output than the {}-byte limit allows; narrow {scope} and retry",
            limits.raw_output_max_bytes
        ),
    )
}

/// `rg --files --glob=<pattern> --sort=modified --no-ignore --hidden <版本库排除> [-- path]`：找到的文件按修改时间从早到晚
/// （取不到时间的排在最后，同一时间的保持遍历的先后）。没有结果时返回空表。
pub fn list_files(
    workdir: &Path,
    pattern: &str,
    path: Option<&str>,
    limits: &Limits,
    cancelled: &AtomicBool,
) -> Result<Vec<String>, SearchError> {
    let scope = Scope::new(workdir, path);
    let mut globs = vec![pattern.to_owned()];
    for name in VCS_EXCLUDES {
        globs.push(format!("!**/{name}"));
        globs.push(format!("!**/{name}/**"));
    }
    let diagnostics = Diagnostics::default();
    let overrides = match scope.overrides(&globs) {
        Ok(overrides) => overrides,
        Err(error) => {
            diagnostics.error(describe(&error, &scope));
            return Err(diagnostics.failure("glob", limits).unwrap());
        }
    };
    let mut builder = WalkBuilder::new(&scope.walk);
    builder
        .hidden(false)
        .parents(false)
        .ignore(false)
        .git_global(false)
        .git_ignore(false)
        .git_exclude(false)
        .overrides(overrides)
        .current_dir(&scope.cwd);
    // 按修改时间排序时 rg 单线程遍历
    let mut found = Vec::new();
    let mut raw_bytes = 0;
    for entry in builder.build() {
        if cancelled.load(Ordering::Relaxed) {
            return Err(aborted("glob"));
        }
        let entry = match entry {
            Ok(entry) => entry,
            Err(error) => {
                diagnostics.error(describe(&error, &scope));
                continue;
            }
        };
        let Some(haystack) = scope.haystack(&entry) else {
            continue;
        };
        let display = scope.display(&haystack.path);
        // rg 每行打印一个路径
        raw_bytes += display.len() + 1;
        let modified = haystack
            .path
            .metadata()
            .and_then(|metadata| metadata.modified())
            .ok();
        found.push((display, modified));
    }
    if let Some(failure) = diagnostics.failure("glob", limits) {
        return Err(failure);
    }
    if raw_bytes > limits.raw_output_max_bytes {
        return Err(overflow("glob", limits));
    }
    found.sort_by(|(_, a), (_, b)| match (a, b) {
        (Some(a), Some(b)) => a.cmp(b),
        (Some(_), None) => std::cmp::Ordering::Less,
        (None, Some(_)) => std::cmp::Ordering::Greater,
        (None, None) => std::cmp::Ordering::Equal,
    });
    Ok(found
        .into_iter()
        .map(|(path, _): (String, Option<SystemTime>)| path)
        .collect())
}

/// rg 搜内容时的正则（hiargs 的 matcher_rust 在默认参数下的设置）。构建失败的说明照 rg 补上提示。
fn matcher(pattern: &str) -> Result<RegexMatcher, String> {
    let mut builder = RegexMatcherBuilder::new();
    builder
        .multi_line(true)
        .unicode(true)
        .octal(false)
        .fixed_strings(false)
        .case_insensitive(false)
        .line_terminator(Some(b'\n'))
        .dot_matches_new_line(false)
        // 开着二进制检测时模式里不许有 NUL
        .ban_byte(Some(b'\x00'));
    builder.build_many(&[pattern]).map_err(|error| {
        let mut message = error.to_string();
        // 不建议不存在的 rg 命令行开关，直接说明 grep 工具的单行 Rust 正则约束。
        if message.contains("the literal") && message.contains("not allowed") {
            message.push_str("\n\ngrep searches one line at a time using single-line Rust regular expressions and cannot match newline characters (\\n).");
        }
        if message.contains("pattern contains \"\\0\"") {
            message.push_str("\n\ngrep does not allow NUL bytes (\\0) in regex patterns; rewrite the pattern without \\0.");
        }
        if message.contains("backreferences") || message.contains("look-around") {
            message.push_str("\n\ngrep uses Rust regular expressions, which do not support backreferences or look-around assertions (such as (?=...) or (?!...)); rewrite the pattern without them.");
        }
        message
    })
}

/// 取消后当作读到末尾（结果随后整个丢掉）。Sink 只在有匹配时才被调用，没有匹配的大文件要靠这里停下。
struct UntilCancelled<'a, R> {
    inner: R,
    cancelled: &'a AtomicBool,
}

impl<R: Read> Read for UntilCancelled<'_, R> {
    fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
        if self.cancelled.load(Ordering::Relaxed) {
            return Ok(0);
        }
        self.inner.read(buffer)
    }
}

/// 收下一个文件里的匹配行（rg 的 JSON 打印每个 `match` 记录就是一行）。
struct Collect<'a> {
    lines: Vec<(u64, Vec<u8>)>,
    cancelled: &'a AtomicBool,
    raw_bytes: &'a AtomicUsize,
    max_bytes: usize,
}

impl Sink for Collect<'_> {
    type Error = std::io::Error;

    fn matched(&mut self, _: &Searcher, found: &SinkMatch<'_>) -> Result<bool, std::io::Error> {
        if self.cancelled.load(Ordering::Relaxed) {
            return Ok(false);
        }
        let bytes = found.bytes();
        let total = self.raw_bytes.fetch_add(bytes.len(), Ordering::Relaxed) + bytes.len();
        self.lines
            .push((found.line_number().unwrap_or(0), bytes.to_vec()));
        Ok(total <= self.max_bytes)
    }
}

/// 一行匹配的文字（0.12 的 parseRecord）：去掉行尾的 `\n` 或 `\r\n`；不是合法 UTF-8 时 rg 给的是 base64，0.12 换成占位。
fn line_text(bytes: Vec<u8>) -> String {
    match String::from_utf8(bytes) {
        Ok(mut line) => {
            if line.ends_with('\n') {
                line.pop();
                if line.ends_with('\r') {
                    line.pop();
                }
            }
            line
        }
        Err(_) => "(line is not valid UTF-8)".into(),
    }
}

/// `rg --json --regexp=<pattern> [--glob=<include>] [-- path]`：按路径排好的匹配行。没有结果时返回空表。
pub fn search(
    workdir: &Path,
    pattern: &str,
    path: Option<&str>,
    include: Option<&str>,
    limits: &Limits,
    cancelled: &AtomicBool,
) -> Result<Vec<LineMatch>, SearchError> {
    let scope = Scope::new(workdir, path);
    let diagnostics = Diagnostics::default();
    // 同 rg：先建 glob，再建正则
    let globs: Vec<String> = include.map(str::to_owned).into_iter().collect();
    let overrides = match scope.overrides(&globs) {
        Ok(overrides) => overrides,
        Err(error) => {
            diagnostics.error(describe(&error, &scope));
            return Err(diagnostics.failure("grep", limits).unwrap());
        }
    };
    let matcher = match matcher(pattern) {
        Ok(matcher) => matcher,
        Err(message) => {
            diagnostics.error(message);
            return Err(diagnostics.failure("grep", limits).unwrap());
        }
    };
    // 同 rg：只搜一个文件时单线程，否则最多 12 个线程
    let one_file = path.is_some() && !scope.walk.is_dir();
    let threads = if one_file {
        1
    } else {
        std::thread::available_parallelism()
            .map_or(1, |n| n.get())
            .min(12)
    };
    let searcher = SearcherBuilder::new()
        .line_terminator(LineTerminator::byte(b'\n'))
        .line_number(true)
        .multi_line(false)
        .build();
    let mut builder = WalkBuilder::new(&scope.walk);
    builder
        .add_custom_ignore_filename(".rgignore")
        .overrides(overrides)
        .threads(threads)
        .current_dir(&scope.cwd);

    let found = Mutex::new(Vec::<(PathBuf, String, Vec<(u64, Vec<u8>)>)>::new());
    let searched = AtomicBool::new(false);
    let raw_bytes = AtomicUsize::new(0);
    let visit = |searcher: &mut Searcher, entry: Result<DirEntry, ignore::Error>| {
        if cancelled.load(Ordering::Relaxed)
            || raw_bytes.load(Ordering::Relaxed) > limits.raw_output_max_bytes
        {
            return WalkState::Quit;
        }
        let entry = match entry {
            Ok(entry) => entry,
            Err(error) => {
                diagnostics.error(describe(&error, &scope));
                return WalkState::Continue;
            }
        };
        let Some(haystack) = scope.haystack(&entry) else {
            return WalkState::Continue;
        };
        searched.store(true, Ordering::Relaxed);
        // 直接给出的文件遇到 NUL 换成换行接着搜，遍历到的遇到 NUL 就停
        searcher.set_binary_detection(if haystack.explicit {
            BinaryDetection::convert(b'\x00')
        } else {
            BinaryDetection::quit(b'\x00')
        });
        let display = scope.display(&haystack.path);
        let mut sink = Collect {
            lines: Vec::new(),
            cancelled,
            raw_bytes: &raw_bytes,
            max_bytes: limits.raw_output_max_bytes,
        };
        raw_bytes.fetch_add(display.len(), Ordering::Relaxed);
        let outcome = File::open(&haystack.path).and_then(|file| {
            let reader = UntilCancelled {
                inner: file,
                cancelled,
            };
            searcher.search_reader(&matcher, reader, &mut sink)
        });
        if let Err(error) = outcome {
            diagnostics.error(format!("{display}: {error}"));
            return WalkState::Continue;
        }
        if !sink.lines.is_empty() {
            found.lock().unwrap_or_else(PoisonError::into_inner).push((
                haystack.path,
                display,
                sink.lines,
            ));
        }
        WalkState::Continue
    };
    // 单线程时 rg 用顺序遍历（出错的说明也随之不同，见 describe）
    if threads == 1 {
        let mut searcher = searcher.clone();
        for entry in builder.build() {
            if matches!(visit(&mut searcher, entry), WalkState::Quit) {
                break;
            }
        }
    } else {
        builder.build_parallel().run(|| {
            let (mut searcher, visit) = (searcher.clone(), &visit);
            Box::new(move |entry| visit(&mut searcher, entry))
        });
    }
    if cancelled.load(Ordering::Relaxed) {
        return Err(aborted("grep"));
    }
    if scope.implicit && !searched.load(Ordering::Relaxed) {
        diagnostics.error(
            "No files were searched because every candidate file was skipped by `include`, `.gitignore`/`.ignore`/`.rgignore`, or hidden-file filtering. Broaden or omit `include`, or pass an explicit file or directory in `path`."
                .into(),
        );
    }
    if let Some(failure) = diagnostics.failure("grep", limits) {
        return Err(failure);
    }
    if raw_bytes.load(Ordering::Relaxed) > limits.raw_output_max_bytes {
        return Err(overflow("grep", limits));
    }
    let mut found = found.into_inner().unwrap_or_else(PoisonError::into_inner);
    found.sort_by(|(a, ..), (b, ..)| a.cmp(b));
    let mut matches = Vec::new();
    for (path, display, lines) in found {
        // rg 的 JSON 里不是合法 UTF-8 的路径给的是 base64，0.12 当作输出损坏
        if path.to_str().is_none() {
            return Err(SearchError::new(
                SearchCode::Failed,
                "grep received malformed ripgrep --json output (a match record has no path text)"
                    .into(),
            ));
        }
        for (line_number, bytes) in lines {
            matches.push(LineMatch {
                path: display.clone(),
                line_number,
                line: line_text(bytes),
            });
        }
    }
    Ok(matches)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths_are_printed_like_rg() {
        let workdir = Path::new("/w");
        let implicit = Scope::new(workdir, None);
        assert_eq!(implicit.display(Path::new("/w/src/a.rs")), "src/a.rs");
        assert_eq!(implicit.raw(Path::new("/w/src")), "./src");
        assert_eq!(implicit.raw(Path::new("/w")), "./");
        let relative = Scope::new(workdir, Some("./src/"));
        assert_eq!(relative.walk, Path::new("/w/./src/"));
        assert_eq!(relative.display(Path::new("/w/./src/a.rs")), "./src/a.rs");
        let parent = Scope::new(workdir, Some("../x"));
        assert_eq!(parent.display(Path::new("/w/../x/b")), "../x/b");
        let absolute = Scope::new(workdir, Some("/elsewhere"));
        assert_eq!(absolute.display(Path::new("/elsewhere/c")), "/elsewhere/c");
    }

    #[test]
    fn cancelling_stops_in_the_middle_of_a_file_without_matches() {
        /// 永远读不完、也没有匹配的文件；读到第三次时取消。
        struct Endless<'a>(usize, &'a AtomicBool);
        impl Read for Endless<'_> {
            fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
                self.0 += 1;
                if self.0 == 3 {
                    self.1.store(true, Ordering::Relaxed);
                }
                buffer.fill(b'\n');
                Ok(buffer.len())
            }
        }
        let cancelled = AtomicBool::new(false);
        let mut endless = Endless(0, &cancelled);
        let mut sink = Collect {
            lines: Vec::new(),
            cancelled: &cancelled,
            raw_bytes: &AtomicUsize::new(0),
            max_bytes: usize::MAX,
        };
        let reader = UntilCancelled {
            inner: &mut endless,
            cancelled: &cancelled,
        };
        SearcherBuilder::new()
            .build()
            .search_reader(matcher("needle").unwrap(), reader, &mut sink)
            .unwrap();
        assert_eq!((endless.0, sink.lines.len()), (3, 0));
    }

    #[test]
    fn a_file_given_directly_is_searched_past_nul_bytes() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a.bin"), b"one needle\n\0\0\ntwo needle\n").unwrap();
        let limits = Limits {
            raw_output_max_bytes: 1024,
            stderr_max_bytes: 1024,
        };
        let lines = |path| {
            search(
                dir.path(),
                "needle",
                path,
                None,
                &limits,
                &AtomicBool::new(false),
            )
            .unwrap()
            .into_iter()
            .map(|found| found.line)
            .collect::<Vec<_>>()
        };
        assert_eq!(lines(Some("a.bin")), ["one needle", "two needle"]);
    }
}
