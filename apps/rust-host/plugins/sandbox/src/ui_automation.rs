//! 命令行里操作或查看界面的成分：经 osascript 让 System Events 模拟键鼠或读界面、screencapture 截屏、cliclick 这类模拟
//! 键鼠的命令。这些归电脑操控，bash 工具一律不许做，与权限模式、审批策略、提权申请和用户的允许规则都无关。
//!
//! 纯函数，不读文件：osascript 在命令文本之外要读的脚本由调用方按工作目录找到、读出内容后再交给
//! [`ui_automation_in_script`]。
//!
//! 判定不依赖 shell_words.rs 的 `plain_commands`（它对重定向、命令替换、heredoc 整条放弃），而是自己粗解析一遍：
//! - 找出处在「命令位置」的词：按 `;`、`&&`、`||`、`|`、`&`、换行、子 shell、`$( )`、反引号切段，去掉每段开头的变量赋值、
//!   shell 关键字与包装命令（`env`、`sudo`、`xargs`、`timeout` 等），取第一个词的 basename；`sh -c` / `bash -lc` 等的
//!   脚本、`eval` 的参数、喂给 shell 的 heredoc 递归再判。只在参数里出现（`grep`、`echo` 的参数）的不算。
//! - 点名 System Events 看整条文本（含 heredoc 正文、去掉引号与转义后的词），覆盖 heredoc、先写文件再执行、多个 `-e`
//!   拼起来等写法；只要命令位置上有 osascript / osacompile 且文本点名就拦。脚本里还能跑 shell 命令（`do shell script`），
//!   所以这时文本里按词出现 screencapture、cliclick 也拦。
//! - 解析不求与 bash 完全一致：看不懂的地方宁可多切出命令位置、宁可多拦，但只提到这些名字的命令不拦。

use crate::shell_words::{ShellDialect, is_assignment};

/// 命令里经 shell 操作或查看界面的成分（归电脑操控，命令行不许做）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UiAutomation {
    /// osascript / osacompile 的脚本点名 System Events（名字或包标识）
    SystemEvents,
    /// screencapture
    ScreenCapture,
    /// cliclick 这类专门模拟键鼠的命令
    InputTool,
    /// osascript 要执行的脚本读不出、不是文本、不存在或来源看不出
    UncheckableScript,
}

/// 只看命令文本（含拆不开的写法）。
pub fn ui_automation_in_command(command: &str, dialect: ShellDialect) -> Option<UiAutomation> {
    let findings = Findings::of(command, dialect);
    // 脚本里也能跑 shell 命令（AppleScript 的 `do shell script`、JXA 的 `doShellScript`）：命令位置上有 osascript /
    // osacompile 时，文本里按词出现 screencapture、cliclick 同样算
    let in_script = |name: &str| {
        findings.osascript && findings.texts.iter().any(|text| mentions_word(text, name))
    };
    if findings.osascript && findings.texts.iter().any(|text| names_system_events(text)) {
        return Some(UiAutomation::SystemEvents);
    }
    if findings.screencapture || in_script("screencapture") {
        return Some(UiAutomation::ScreenCapture);
    }
    (findings.cliclick || in_script("cliclick")).then_some(UiAutomation::InputTool)
}

/// osascript / osacompile 在命令文本之外读取的脚本。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ExternalScript {
    /// 从文件读：路径照命令里的写法，相对路径由调用方按工作目录解析
    File(String),
    /// 来源看不出（如 `curl … | osascript`）
    Unknown,
}

/// osascript 在命令文本之外要读的脚本（脚本文件参数、`<` 重定向、`cat 文件 |` 管道），以及 osacompile 要编译的脚本文件；
/// 脚本写在命令里的不算。
pub fn osascript_external_scripts(command: &str, dialect: ShellDialect) -> Vec<ExternalScript> {
    Findings::of(command, dialect).external
}

/// 脚本文件内容的判定：点名 System Events 为 Some(SystemEvents)；按词出现 screencapture 为 Some(ScreenCapture)、出现
/// cliclick 为 Some(InputTool)（脚本经 `do shell script` / `doShellScript` 跑 shell 命令，同命令文本的判法）；几种都有时
/// 依次取前面的。不是文本（如编译过的脚本）为 Some(UncheckableScript)；其余 None。
pub fn ui_automation_in_script(source: &[u8]) -> Option<UiAutomation> {
    // 编译过的脚本带 NUL，UTF-16 存的文本也带；读不懂内容的一律当作看不出（失败关闭）
    if source.contains(&0) {
        return Some(UiAutomation::UncheckableScript);
    }
    let Ok(text) = std::str::from_utf8(source) else {
        return Some(UiAutomation::UncheckableScript);
    };
    if names_system_events(text) {
        return Some(UiAutomation::SystemEvents);
    }
    if mentions_word(text, "screencapture") {
        return Some(UiAutomation::ScreenCapture);
    }
    mentions_word(text, "cliclick").then_some(UiAutomation::InputTool)
}

/// 文本是否点名 System Events：名字（大小写不敏感）或包标识 `com.apple.systemevents`。另认拼接写法
/// （`"System " & "Events"`、`"System" + " Events"`）：相邻的两段字母数字恰好是 system 与 events。
fn names_system_events(text: &str) -> bool {
    let lower = text.to_lowercase();
    if lower.contains("system events") || lower.contains("systemevents") {
        return true;
    }
    let mut previous = "";
    for run in lower
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|run| !run.is_empty())
    {
        if previous == "system" && run == "events" {
            return true;
        }
        previous = run;
    }
    false
}

/// 文本里按词出现 `word`（小写）：前后都不是字母数字，`/usr/sbin/screencapture` 算，`ScreenCaptureKit` 不算。
fn mentions_word(text: &str, word: &str) -> bool {
    text.to_lowercase()
        .split(|c: char| !c.is_ascii_alphanumeric())
        .any(|run| run == word)
}

// ── 判定 ───────────────────────────────────────────────────────────────────────

/// 递归再判内层脚本（`sh -c`、`eval`、`env -S`、喂给 shell 的 heredoc）的层数上限，以及跟着管道往前找脚本来源的步数上限：
/// 正常命令不超过两三层，上限只为防止故意构造的深层嵌套耗尽栈。
const MAX_DEPTH: usize = 16;

/// 会把 `-c` 后的字符串或标准输入当脚本执行的 shell。
const SHELLS: [&str; 5] = ["sh", "bash", "zsh", "dash", "ksh"];

/// 只引出后面那条命令、本身不执行程序的 shell 关键字。
const KEYWORDS: [&str; 9] = [
    "if", "then", "else", "elif", "do", "while", "until", "!", "{",
];

/// 一条命令文本里找到的东西（含它递归展开的内层脚本）。
#[derive(Default)]
struct Findings {
    /// 命令位置上出现过 osascript 或 osacompile
    osascript: bool,
    screencapture: bool,
    cliclick: bool,
    /// 找 System Events 的文本：命令全文、内层脚本、heredoc 正文与去掉引号和转义后的词
    texts: Vec<String>,
    /// osascript / osacompile 在命令文本之外要读的脚本
    external: Vec<ExternalScript>,
}

impl Findings {
    fn of(command: &str, dialect: ShellDialect) -> Findings {
        let mut findings = Findings::default();
        findings.scan(command, dialect, &Base::Here, 0);
        findings
    }

    /// 判一段命令文本：整条命令，或 `sh -c` 的脚本这类内层文本（`base` 是它开始时的目录）。
    fn scan(&mut self, text: &str, dialect: ShellDialect, base: &Base, depth: usize) {
        if depth > MAX_DEPTH {
            return;
        }
        self.texts.push(text.to_owned());
        let chars: Vec<char> = text.chars().collect();
        let parsed = Parser::parse(&chars, dialect);
        self.texts.extend(parsed.texts.iter().cloned());
        // 按在文本里出现的先后处理：`cd` 改变同一层与内层里它之后的命令的相对路径
        let mut order: Vec<usize> = (0..parsed.simples.len()).collect();
        order.sort_by_key(|&index| parsed.simples[index].start);
        let mut bases: Vec<Option<Base>> = vec![None; parsed.parents.len()];
        for index in order {
            let simple = &parsed.simples[index];
            let here = current_base(&bases, &parsed.parents, simple.scope, base);
            let mut invocations = Vec::new();
            let mut scripts = Vec::new();
            resolve(&simple.words, false, &mut invocations, &mut scripts, 0);
            for script in scripts {
                self.scan(&script, dialect, &here, depth + 1);
            }
            for invocation in invocations {
                match invocation.name.as_str() {
                    "osascript" | "osacompile" => {
                        self.osascript = true;
                        let scripts = script_files(&parsed, index, &invocation, &here);
                        self.external.extend(scripts);
                    }
                    "screencapture" => self.screencapture = true,
                    "cliclick" => self.cliclick = true,
                    "cd" | "pushd" | "popd" => {
                        bases[simple.scope] =
                            Some(change_directory(&here, &invocation.name, invocation.args));
                    }
                    "eval" => self.scan(&joined(invocation.args), dialect, &here, depth + 1),
                    name if SHELLS.contains(&name) => match shell_script(invocation.args) {
                        ShellScript::Inline(script) => self.scan(script, dialect, &here, depth + 1),
                        ShellScript::Stdin => {
                            for script in stdin_scripts(&parsed, index) {
                                self.scan(&script, dialect, &here, depth + 1);
                            }
                        }
                        ShellScript::File => {}
                    },
                    _ => {}
                }
            }
        }
    }
}

/// 一次实际执行的程序：小写的 basename 与它的参数。
struct Invocation<'w> {
    name: String,
    args: &'w [Word],
    /// 经 `xargs` 执行：参数还要从标准输入补上
    via_xargs: bool,
}

/// 一段命令实际执行的程序：去掉变量赋值、shell 关键字与包装命令后的第一个词；`find -exec` 里的命令另算一个。包装命令
/// 把命令写成一个字符串的（`env -S`、`su -c`、`watch`）放进 `scripts` 再判。程序名含变量、看不出时没有。
fn resolve<'w>(
    words: &'w [Word],
    via_xargs: bool,
    invocations: &mut Vec<Invocation<'w>>,
    scripts: &mut Vec<String>,
    depth: usize,
) {
    if depth > MAX_DEPTH {
        return;
    }
    let mut rest = skip_assignments(words);
    let mut via_xargs = via_xargs;
    loop {
        let Some((first, args)) = rest.split_first() else {
            return;
        };
        if first.opaque {
            return;
        }
        let name = program_name(&first.text);
        if KEYWORDS.contains(&name.as_str()) {
            rest = args;
            continue;
        }
        match unwrap(&name, args) {
            Unwrapped::Command(inner) => {
                via_xargs |= name == "xargs";
                rest = skip_assignments(inner);
            }
            Unwrapped::Script(script) => {
                scripts.push(script);
                return;
            }
            Unwrapped::Nothing => return,
            Unwrapped::Program => {
                let found = name == "find";
                invocations.push(Invocation {
                    name,
                    args,
                    via_xargs,
                });
                if found {
                    for inner in find_exec_commands(args) {
                        resolve(inner, via_xargs, invocations, scripts, depth + 1);
                    }
                }
                return;
            }
        }
    }
}

/// 去掉开头的变量赋值（`FOO=bar cmd`）。
fn skip_assignments(words: &[Word]) -> &[Word] {
    let count = words
        .iter()
        .take_while(|word| is_assignment(&word.text))
        .count();
    &words[count..]
}

/// 程序名：路径的最后一段，小写（macOS 的文件系统默认不分大小写，`ScreenCapture` 同样找得到）。
fn program_name(text: &str) -> String {
    let trimmed = text.trim_end_matches(['/', '\\']);
    trimmed
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(trimmed)
        .to_lowercase()
}

/// 包装命令拆开后的样子。
enum Unwrapped<'w> {
    /// 不是包装命令，它自己就是程序
    Program,
    /// 包着的命令（从程序名起）
    Command(&'w [Word]),
    /// 包着的命令写成一个字符串
    Script(String),
    /// 不执行命令（`command -v`、只有选项的 `sudo -i` 等）
    Nothing,
}

/// 包着的命令；只剩选项时不执行任何命令。
fn command(rest: &[Word]) -> Unwrapped<'_> {
    if rest.is_empty() {
        Unwrapped::Nothing
    } else {
        Unwrapped::Command(rest)
    }
}

/// 认得的包装命令：跳过它们的选项（带值的选项连值一起跳），取后面的命令。
fn unwrap<'w>(name: &str, args: &'w [Word]) -> Unwrapped<'w> {
    match name {
        "builtin" | "nohup" | "noglob" | "nocorrect" => command(after_options(args, "", &[])),
        "exec" => command(after_options(args, "a", &[])),
        // `command -v` / `-V` 只查找命令、不执行
        "command" => {
            let looks_up = args
                .iter()
                .take_while(|word| word.text.starts_with('-') && word.text != "--")
                .any(|word| word.text.contains(['v', 'V']));
            if looks_up {
                Unwrapped::Nothing
            } else {
                command(after_options(args, "", &[]))
            }
        }
        "time" => command(after_options(args, "fo", &["--format", "--output"])),
        "nice" => command(after_options(args, "n", &["--adjustment"])),
        // 选项之后的第一个参数是时限
        "timeout" | "gtimeout" => command(
            after_options(args, "ks", &["--kill-after", "--signal"])
                .get(1..)
                .unwrap_or_default(),
        ),
        "sudo" => command(after_options(
            args,
            "CDghprRtTuU",
            &[
                "--chdir",
                "--chroot",
                "--close-from",
                "--command-timeout",
                "--group",
                "--host",
                "--other-user",
                "--prompt",
                "--role",
                "--type",
                "--user",
            ],
        )),
        "doas" => command(after_options(args, "Cu", &[])),
        "xargs" => command(after_options(
            args,
            "adEIJLnPRsS",
            &[
                "--arg-file",
                "--delimiter",
                "--max-args",
                "--max-chars",
                "--max-procs",
                "--process-slot-var",
            ],
        )),
        "caffeinate" => command(after_options(args, "tw", &[])),
        "stdbuf" => command(after_options(
            args,
            "eio",
            &["--error", "--input", "--output"],
        )),
        // `script [选项] 文件 命令…`：选项之后先是记录文件
        "script" => command(after_options(args, "Ft", &[]).get(1..).unwrap_or_default()),
        // watch 把其余参数拼成一条交给 `sh -c`
        "watch" => {
            let rest = after_options(args, "n", &["--interval"]);
            if rest.is_empty() {
                Unwrapped::Nothing
            } else {
                Unwrapped::Script(joined(rest))
            }
        }
        "env" => env_command(args),
        "arch" => arch_command(args),
        "su" => su_command(args),
        _ => Unwrapped::Program,
    }
}

/// 跳过开头的选项，返回其后的参数。`short_values` 是带值的短选项字母：在一簇短选项里遇到它时，后面还有字符就是连写的
/// 值，否则下一个词是值；`long_values` 是不用 `=` 时下一个词是值的长选项。`--` 结束选项。
fn after_options<'w>(args: &'w [Word], short_values: &str, long_values: &[&str]) -> &'w [Word] {
    let mut i = 0;
    while let Some(word) = args.get(i) {
        let text = word.text.as_str();
        if text == "--" {
            i += 1;
            break;
        }
        if text.starts_with("--") {
            i += if long_values.contains(&text) { 2 } else { 1 };
            continue;
        }
        let Some(cluster) = text.strip_prefix('-').filter(|cluster| !cluster.is_empty()) else {
            break;
        };
        i += 1;
        if let Some((at, letter)) = cluster
            .char_indices()
            .find(|(_, letter)| short_values.contains(*letter))
            && at + letter.len_utf8() == cluster.len()
        {
            i += 1;
        }
    }
    args.get(i..).unwrap_or_default()
}

/// `env [选项] [名=值…] 命令…`；`-S` / `--split-string` 把一个字符串拆成命令，当作脚本再判。
fn env_command(args: &[Word]) -> Unwrapped<'_> {
    let split =
        |script: &str, rest: &[Word]| Unwrapped::Script(format!("{script} {}", joined(rest)));
    let mut i = 0;
    while let Some(word) = args.get(i) {
        let text = word.text.as_str();
        if text == "--" {
            i += 1;
            break;
        }
        if let Some(script) = text.strip_prefix("--split-string=") {
            return split(script, &args[i + 1..]);
        }
        if text == "--split-string" {
            let script = args.get(i + 1).map_or("", |word| word.text.as_str());
            return split(script, args.get(i + 2..).unwrap_or_default());
        }
        if text.starts_with("--") {
            i += if matches!(text, "--unset" | "--chdir") {
                2
            } else {
                1
            };
            continue;
        }
        // 单独的 `-` 同 `-i`
        if text == "-" || is_assignment(text) {
            i += 1;
            continue;
        }
        let Some(cluster) = text.strip_prefix('-') else {
            break;
        };
        i += 1;
        for (at, letter) in cluster.char_indices() {
            let attached = &cluster[at + letter.len_utf8()..];
            match letter {
                'S' if attached.is_empty() => {
                    let script = args.get(i).map_or("", |word| word.text.as_str());
                    return split(script, args.get(i + 1..).unwrap_or_default());
                }
                'S' => return split(attached, &args[i..]),
                'u' | 'C' | 'P' => {
                    if attached.is_empty() {
                        i += 1;
                    }
                    break;
                }
                _ => {}
            }
        }
    }
    command(args.get(i..).unwrap_or_default())
}

/// macOS 的 `arch [-arch 名|-x86_64|-arm64…] [-d 名] [-e 名=值] 命令…`：选项是整词，不成簇。
fn arch_command(args: &[Word]) -> Unwrapped<'_> {
    let mut i = 0;
    while let Some(word) = args.get(i) {
        match word.text.as_str() {
            "-arch" | "-d" | "-e" => i += 2,
            "--" => {
                i += 1;
                break;
            }
            text if text.len() > 1 && text.starts_with('-') => i += 1,
            _ => break,
        }
    }
    command(args.get(i..).unwrap_or_default())
}

/// `su … -c 命令`：命令是一个字符串。没有 `-c` 时开的是交互 shell，不执行命令。
fn su_command(args: &[Word]) -> Unwrapped<'_> {
    for (i, word) in args.iter().enumerate() {
        if let Some(script) = word.text.strip_prefix("--command=") {
            return Unwrapped::Script(script.to_owned());
        }
        if matches!(word.text.as_str(), "-c" | "--command") {
            return args.get(i + 1).map_or(Unwrapped::Nothing, |word| {
                Unwrapped::Script(word.text.clone())
            });
        }
    }
    Unwrapped::Nothing
}

/// `find … -exec 命令 … ;`（及 `-execdir`、`-ok`、`-okdir`）里的命令。
fn find_exec_commands(args: &[Word]) -> Vec<&[Word]> {
    let mut commands = Vec::new();
    let mut i = 0;
    while i < args.len() {
        if !matches!(
            args[i].text.as_str(),
            "-exec" | "-execdir" | "-ok" | "-okdir"
        ) {
            i += 1;
            continue;
        }
        let start = i + 1;
        let end = args[start..]
            .iter()
            .position(|word| matches!(word.text.as_str(), ";" | "+"))
            .map_or(args.len(), |offset| start + offset);
        commands.push(&args[start..end]);
        i = end + 1;
    }
    commands
}

/// 参数拼回一条命令文本（`eval`、`watch`、`env -S` 的做法）。
fn joined(words: &[Word]) -> String {
    words
        .iter()
        .map(|word| word.text.as_str())
        .collect::<Vec<_>>()
        .join(" ")
}

/// shell 这次执行的脚本从哪来。
enum ShellScript<'w> {
    /// `-c` 后的字符串
    Inline(&'w str),
    /// 标准输入（没有脚本参数，或 `-s`）
    Stdin,
    /// 脚本文件（不在本模块的范围里）
    File,
}

/// `sh` / `bash` 等的参数：`-c`（可与别的字母成簇，如 `-lc`）之后的第一个参数是脚本；没有 `-c` 时第一个参数是脚本文件，
/// 没有参数或带 `-s` 时从标准输入读。
fn shell_script(args: &[Word]) -> ShellScript<'_> {
    let (mut inline, mut stdin) = (false, false);
    let mut i = 0;
    while let Some(word) = args.get(i) {
        let text = word.text.as_str();
        if text == "--" || text == "-" {
            i += 1;
            break;
        }
        if matches!(text, "-o" | "+o" | "-O" | "+O" | "--rcfile" | "--init-file") {
            i += 2;
            continue;
        }
        if text.starts_with("--") {
            i += 1;
            continue;
        }
        if text.len() > 1 && (text.starts_with('-') || text.starts_with('+')) {
            if text.starts_with('-') {
                inline |= text.contains('c');
                stdin |= text.contains('s');
            }
            i += 1;
            continue;
        }
        break;
    }
    match args.get(i) {
        Some(script) if inline => ShellScript::Inline(&script.text),
        _ if inline => ShellScript::File,
        _ if stdin => ShellScript::Stdin,
        Some(_) => ShellScript::File,
        None => ShellScript::Stdin,
    }
}

/// 从标准输入读脚本的 shell 读到的内容：heredoc 与 `<<<` 的正文，或管道前一段 `echo` / `printf` 的参数。其他来源
/// （文件、别的程序）不在本模块的范围里。
fn stdin_scripts(parsed: &Parser, index: usize) -> Vec<String> {
    let simple = &parsed.simples[index];
    match (&simple.input, simple.piped_from) {
        (Some(Input::Inline(body)), _) => vec![body.clone()],
        (None, Some(previous)) => {
            let mut invocations = Vec::new();
            resolve(
                &parsed.simples[previous].words,
                false,
                &mut invocations,
                &mut Vec::new(),
                0,
            );
            match invocations.first() {
                Some(echo) if echo.name == "echo" => {
                    let options = echo
                        .args
                        .iter()
                        .take_while(|word| {
                            word.text.len() > 1
                                && word.text.starts_with('-')
                                && word.text[1..].chars().all(|c| matches!(c, 'n' | 'e' | 'E'))
                        })
                        .count();
                    vec![joined(&echo.args[options..])]
                }
                // printf 的格式本身可能就是命令，其余参数常是一行一条
                Some(printf) if printf.name == "printf" => {
                    let lines: Vec<&str> =
                        printf.args.iter().map(|word| word.text.as_str()).collect();
                    match lines.split_first() {
                        Some((format, rest)) => vec![(*format).to_owned(), rest.join("\n")],
                        None => Vec::new(),
                    }
                }
                _ => Vec::new(),
            }
        }
        _ => Vec::new(),
    }
}

/// osascript / osacompile 这次执行或编译的脚本从哪来。
enum Source<'w> {
    /// `-e` 写在命令里
    Inline,
    /// 脚本文件参数（`-` 表示标准输入）
    Files(&'w [Word]),
    /// 没有脚本参数：读标准输入
    Stdin,
}

/// 脚本从哪来，两者有 `-e` 时脚本都在命令里：
/// - `osascript [-l 语言] [-i] [-s 标志] [-e 语句 … | 脚本文件 | -] [参数 …]`：第一个非选项参数是脚本文件，其后的是传给
///   脚本的参数；
/// - `osacompile [-l 语言] [-e 语句 …] [-o 输出] [-r 类型:id] [-t 类型] [-c 创建者] [-a 架构] [-i] [-d] [-x] [-s] [-u]
///   [文件 …]`：其余参数都是要编译的脚本文件。
fn script_source(args: &[Word], compile: bool) -> Source<'_> {
    // 带一个值的选项字母（值连写在后面，或是下一个词）
    let with_value = if compile { "aclort" } else { "ls" };
    let mut i = 0;
    while let Some(word) = args.get(i) {
        let text = word.text.as_str();
        if text == "--" {
            i += 1;
            break;
        }
        let Some(cluster) = text.strip_prefix('-').filter(|cluster| !cluster.is_empty()) else {
            break;
        };
        i += 1;
        for (at, letter) in cluster.char_indices() {
            if letter == 'e' {
                return Source::Inline;
            }
            if with_value.contains(letter) {
                if at + letter.len_utf8() == cluster.len() {
                    i += 1;
                }
                break;
            }
        }
    }
    let files = args.get(i..).unwrap_or_default();
    match files {
        [] => Source::Stdin,
        _ if compile => Source::Files(files),
        _ => Source::Files(&files[..1]),
    }
}

/// 一次 osascript / osacompile 在命令文本之外读的脚本。
fn script_files(
    parsed: &Parser,
    index: usize,
    invocation: &Invocation,
    base: &Base,
) -> Vec<ExternalScript> {
    // 读标准输入：经 xargs 时脚本文件名从标准输入补上，看不出
    let from_stdin = || {
        if invocation.via_xargs {
            vec![ExternalScript::Unknown]
        } else {
            stdin_files(parsed, index, base, 0)
        }
    };
    match script_source(invocation.args, invocation.name == "osacompile") {
        Source::Inline => Vec::new(),
        Source::Files(files) => files
            .iter()
            .flat_map(|word| {
                if word.text == "-" {
                    from_stdin()
                } else {
                    vec![locate(word, base)]
                }
            })
            .collect(),
        Source::Stdin => from_stdin(),
    }
}

/// 一段命令的标准输入来自哪些文件：`< 文件`；heredoc 与 `<<<` 写在命令里，不算；管道前一段是 `cat 文件…` 时是那些文件，
/// `echo` / `printf` 写在命令里，不算，其他程序看不出。段首直接执行、没有任何输入来源时读的是工具给的空输入，不算。
fn stdin_files(parsed: &Parser, index: usize, base: &Base, depth: usize) -> Vec<ExternalScript> {
    if depth > MAX_DEPTH {
        return vec![ExternalScript::Unknown];
    }
    let simple = &parsed.simples[index];
    match (&simple.input, simple.piped_from) {
        (Some(Input::File(word)), _) => vec![locate(word, base)],
        (Some(Input::Inline(_)), _) => Vec::new(),
        (Some(Input::Unknown), _) => vec![ExternalScript::Unknown],
        (None, None) => Vec::new(),
        (None, Some(previous)) => producer_files(parsed, previous, base, depth + 1),
    }
}

/// 管道里前一段输出的是哪些文件的内容（见 [`stdin_files`]）。
fn producer_files(parsed: &Parser, index: usize, base: &Base, depth: usize) -> Vec<ExternalScript> {
    let simple = &parsed.simples[index];
    let mut invocations = Vec::new();
    let mut scripts = Vec::new();
    resolve(&simple.words, false, &mut invocations, &mut scripts, 0);
    let main = invocations
        .first()
        .filter(|_| !simple.group && scripts.is_empty());
    match main.map(|invocation| (invocation.name.as_str(), invocation.args)) {
        Some(("echo" | "printf", _)) => Vec::new(),
        Some(("cat", args)) => {
            // cat 的选项都不带值；没有文件参数或 `-` 时读它自己的标准输入
            let files: Vec<&Word> = args
                .iter()
                .filter(|word| !(word.text.len() > 1 && word.text.starts_with('-')))
                .collect();
            if files.is_empty() {
                return stdin_files(parsed, index, base, depth);
            }
            files
                .into_iter()
                .flat_map(|word| {
                    if word.text == "-" {
                        stdin_files(parsed, index, base, depth)
                    } else {
                        vec![locate(word, base)]
                    }
                })
                .collect()
        }
        _ => vec![ExternalScript::Unknown],
    }
}

/// 相对路径的基准：命令里的 `cd` 会改变它。
#[derive(Debug, Clone)]
enum Base {
    /// 命令开始时的工作目录
    Here,
    /// 相对工作目录的目录（也可能是绝对路径或 `~` 开头）
    Dir(String),
    /// 看不出（`cd -`、`cd "$X"`、`popd`）
    Unknown,
}

/// 一个作用域里此刻的基准：自己记下的，没有时随上一层，最外层是 `base`。
fn current_base(
    bases: &[Option<Base>],
    parents: &[Option<usize>],
    scope: usize,
    base: &Base,
) -> Base {
    let mut scope = Some(scope);
    while let Some(current) = scope {
        if let Some(found) = &bases[current] {
            return found.clone();
        }
        scope = parents[current];
    }
    base.clone()
}

/// `cd` / `pushd` / `popd` 之后的基准。
fn change_directory(base: &Base, name: &str, args: &[Word]) -> Base {
    if name == "popd" {
        return Base::Unknown;
    }
    let args = after_options(args, "", &[]);
    let Some(target) = args.first() else {
        // `cd` 回主目录；`pushd` 不带参数是交换栈顶
        return if name == "cd" {
            Base::Dir("~".into())
        } else {
            Base::Unknown
        };
    };
    if target.opaque || target.text == "-" || target.text.starts_with('+') {
        return Base::Unknown;
    }
    if is_rooted(&target.text) {
        return Base::Dir(target.text.clone());
    }
    match base {
        Base::Here => Base::Dir(target.text.clone()),
        Base::Dir(dir) => Base::Dir(format!("{}/{}", dir.trim_end_matches('/'), target.text)),
        Base::Unknown => Base::Unknown,
    }
}

/// 绝对路径，或从主目录起的路径（由调用方展开 `~`）。
fn is_rooted(path: &str) -> bool {
    path.starts_with('/') || path == "~" || path.starts_with("~/")
}

/// 命令里写的脚本路径按基准定位；含变量等看不出的为 Unknown。
fn locate(word: &Word, base: &Base) -> ExternalScript {
    if word.opaque {
        return ExternalScript::Unknown;
    }
    let path = &word.text;
    if is_rooted(path) {
        return ExternalScript::File(path.clone());
    }
    match base {
        Base::Here => ExternalScript::File(path.clone()),
        Base::Dir(dir) => ExternalScript::File(format!("{}/{path}", dir.trim_end_matches('/'))),
        Base::Unknown => ExternalScript::Unknown,
    }
}

// ── 粗解析 ─────────────────────────────────────────────────────────────────────

/// 子 shell、命令替换嵌套的层数上限：超过后不再进入内层，里面的内容按外层的词接着解析（防止故意构造的深层嵌套耗尽栈）。
const MAX_NESTING: usize = 64;

/// 一个词：去掉引号与转义后的文本。
#[derive(Debug, Clone, Default)]
struct Word {
    /// 去掉引号与转义后的文本；变量原样留着，命令替换不留
    text: String,
    /// 含变量、命令替换等执行时才知道的展开
    opaque: bool,
    /// 有引号或转义（heredoc 的结束标记带了它们时正文不展开）
    quoted: bool,
}

/// 一段命令的标准输入。
#[derive(Debug, Clone)]
enum Input {
    /// `< 文件`
    File(Word),
    /// heredoc 或 `<<<`：内容写在命令里
    Inline(String),
    /// `<&3` 这类看不出来源的
    Unknown,
}

/// 一段简单命令。
#[derive(Debug, Default)]
struct Simple {
    words: Vec<Word>,
    /// 标准输入的重定向（最后一个生效）
    input: Option<Input>,
    /// 子 shell `( … )`：输出来自里面的命令
    group: bool,
    /// 管道里的前一段：标准输入来自它的输出
    piped_from: Option<usize>,
    /// 在文本里开始的位置
    start: usize,
    /// 所在的作用域（最外层、每个子 shell 与命令替换各一个）
    scope: usize,
}

impl Simple {
    fn is_empty(&self) -> bool {
        self.words.is_empty() && self.input.is_none() && !self.group
    }
}

/// 一串命令到哪里结束。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum End {
    /// 文本末尾
    Text,
    /// `)`：子 shell、`$( )`、进程替换
    Paren,
    /// 反引号命令替换
    Backtick,
}

/// 等换行之后读正文的 heredoc。
struct Heredoc {
    simple: usize,
    delimiter: String,
    /// `<<-`：去掉每行开头的制表符再比结束标记
    strip_tabs: bool,
    /// 结束标记没有引号：正文里的命令替换会执行
    expands: bool,
    /// 是标准输入的重定向（不是 `3<<EOF` 这类）
    stdin: bool,
}

/// 命令文本的粗解析：词、操作符、引号、转义、命令替换、子 shell、重定向与 heredoc。
struct Parser<'a> {
    chars: &'a [char],
    pos: usize,
    /// 解析不超过这里（heredoc 正文里的命令替换不越过正文）
    limit: usize,
    /// 转义字符：bash 是 `\`，PowerShell 是反引号（那里反引号不是命令替换）
    escape: char,
    nesting: usize,
    simples: Vec<Simple>,
    /// 每个作用域的上一层
    parents: Vec<Option<usize>>,
    /// 去掉引号与转义后的词与 heredoc 正文
    texts: Vec<String>,
}

impl<'a> Parser<'a> {
    fn parse(chars: &'a [char], dialect: ShellDialect) -> Parser<'a> {
        let mut parser = Parser {
            chars,
            pos: 0,
            limit: chars.len(),
            escape: match dialect {
                ShellDialect::Bash => '\\',
                ShellDialect::Pwsh => '`',
            },
            nesting: 0,
            simples: Vec::new(),
            parents: vec![None],
            texts: Vec::new(),
        };
        parser.list(0, End::Text);
        parser
    }

    fn peek(&self, offset: usize) -> Option<char> {
        let at = self.pos + offset;
        if at < self.limit {
            self.chars.get(at).copied()
        } else {
            None
        }
    }

    fn advance(&mut self, count: usize) {
        self.pos = (self.pos + count).min(self.limit);
    }

    /// 开一段新命令。
    fn begin(&mut self, scope: usize, piped_from: Option<usize>) -> usize {
        self.simples.push(Simple {
            start: self.pos,
            scope,
            piped_from,
            ..Simple::default()
        });
        self.simples.len() - 1
    }

    /// 上一段结束、开下一段：上一段是空的（如管道符或 `&&` 后换行）就接着用它，保留它与前一段的管道关系。
    fn next(&mut self, current: usize, scope: usize, piped: bool) -> usize {
        if !piped && self.simples[current].is_empty() {
            return current;
        }
        self.begin(scope, piped.then_some(current))
    }

    /// 进入一层子 shell 或命令替换（`pos` 已在开头符号之后）。嵌套太深时不进入，内容留给外层接着解析。
    fn nested(&mut self, scope: usize, end: End) {
        if self.nesting >= MAX_NESTING {
            return;
        }
        self.parents.push(Some(scope));
        let inner = self.parents.len() - 1;
        self.nesting += 1;
        self.list(inner, end);
        self.nesting -= 1;
    }

    /// 解析一串命令，直到 `end`（结束符一并读掉）。
    fn list(&mut self, scope: usize, end: End) {
        let mut current = self.begin(scope, None);
        let mut heredocs: Vec<Heredoc> = Vec::new();
        while let Some(c) = self.peek(0) {
            match c {
                ' ' | '\t' | '\r' => self.pos += 1,
                '\n' => {
                    self.pos += 1;
                    self.read_heredocs(&mut heredocs);
                    current = self.next(current, scope, false);
                }
                // 含 `;;`、`;&` 等 case 分支的结尾
                ';' => {
                    self.pos += 1;
                    while matches!(self.peek(0), Some(';' | '&')) {
                        self.pos += 1;
                    }
                    current = self.next(current, scope, false);
                }
                '&' if self.peek(1) == Some('>') => {
                    self.redirect(current, scope, end, true, &mut heredocs);
                }
                '&' => {
                    self.advance(if self.peek(1) == Some('&') { 2 } else { 1 });
                    current = self.next(current, scope, false);
                }
                // `||` 不连管道；`|`、`|&` 把这一段的输出接到下一段
                '|' => {
                    let (width, piped) = match self.peek(1) {
                        Some('|') => (2, false),
                        Some('&') => (2, true),
                        _ => (1, true),
                    };
                    self.advance(width);
                    current = self.next(current, scope, piped);
                }
                // 子 shell：自成一段（`f() { … }` 里 `()` 之后的 `{` 也从新的一段开始）
                '(' => {
                    if !self.simples[current].is_empty() {
                        current = self.next(current, scope, false);
                    }
                    self.simples[current].group = true;
                    self.pos += 1;
                    self.nested(scope, End::Paren);
                }
                ')' => {
                    self.pos += 1;
                    if end == End::Paren {
                        break;
                    }
                    // 多出来的 `)`（如 case 的模式）当作分隔
                    current = self.next(current, scope, false);
                }
                '`' if end == End::Backtick => {
                    self.pos += 1;
                    break;
                }
                '<' | '>' => self.redirect(current, scope, end, true, &mut heredocs),
                // 词首的 `#` 起到行尾是注释
                '#' => {
                    while self.peek(0).is_some_and(|c| c != '\n') {
                        self.pos += 1;
                    }
                }
                _ => {
                    // 紧贴 `<`、`>` 的数字是文件描述符：只有 0 是标准输入
                    let digits = (0..)
                        .take_while(|&offset| self.peek(offset).is_some_and(|c| c.is_ascii_digit()))
                        .count();
                    if digits > 0 && matches!(self.peek(digits), Some('<' | '>')) {
                        let stdin = (0..digits).all(|offset| self.peek(offset) == Some('0'));
                        self.pos += digits;
                        self.redirect(current, scope, end, stdin, &mut heredocs);
                        continue;
                    }
                    let word = self.word(scope, end);
                    self.simples[current].words.push(word);
                }
            }
        }
    }

    /// 读一个重定向（`pos` 在 `<`、`>` 或 `&>` 上）。目标里的命令替换照常解析。
    fn redirect(
        &mut self,
        current: usize,
        scope: usize,
        end: End,
        stdin: bool,
        heredocs: &mut Vec<Heredoc>,
    ) {
        match (self.peek(0), self.peek(1), self.peek(2)) {
            // here-string
            (Some('<'), Some('<'), Some('<')) => {
                self.pos += 3;
                let word = self.target(scope, end);
                if stdin {
                    self.simples[current].input = Some(Input::Inline(word.text));
                }
            }
            (Some('<'), Some('<'), _) => {
                self.pos += 2;
                let strip_tabs = self.peek(0) == Some('-');
                if strip_tabs {
                    self.pos += 1;
                }
                let word = self.target(scope, end);
                if stdin {
                    self.simples[current].input = Some(Input::Inline(String::new()));
                }
                heredocs.push(Heredoc {
                    simple: current,
                    delimiter: word.text,
                    strip_tabs,
                    expands: !word.quoted,
                    stdin,
                });
            }
            // 进程替换：里面的命令照常判，外面当作一个看不出的参数
            (Some('<' | '>'), Some('('), _) => {
                self.pos += 2;
                self.nested(scope, End::Paren);
                self.simples[current].words.push(Word {
                    opaque: true,
                    ..Word::default()
                });
            }
            (Some('<'), Some('&'), _) => {
                self.pos += 2;
                self.target(scope, end);
                if stdin {
                    self.simples[current].input = Some(Input::Unknown);
                }
            }
            (Some('<'), next, _) => {
                self.pos += if next == Some('>') { 2 } else { 1 };
                let word = self.target(scope, end);
                if stdin {
                    self.simples[current].input = Some(Input::File(word));
                }
            }
            // `&>`、`&>>`
            (Some('&'), _, third) => {
                self.advance(if third == Some('>') { 3 } else { 2 });
                self.target(scope, end);
            }
            // `>`、`>>`、`>|`、`>&`
            (_, next, _) => {
                self.advance(if matches!(next, Some('>' | '|' | '&')) {
                    2
                } else {
                    1
                });
                self.target(scope, end);
            }
        }
    }

    /// 重定向的目标：跳过空白读一个词。
    fn target(&mut self, scope: usize, end: End) -> Word {
        while matches!(self.peek(0), Some(' ' | '\t')) {
            self.pos += 1;
        }
        self.word(scope, end)
    }

    /// 换行之后依次读出等着的 heredoc 正文：读到与结束标记相同的那一行为止，没有结束标记时读到文本末尾。
    fn read_heredocs(&mut self, heredocs: &mut Vec<Heredoc>) {
        for heredoc in heredocs.drain(..) {
            let body_start = self.pos;
            let mut body_end = self.limit;
            while self.pos < self.limit {
                let line_start = self.pos;
                let line_end = self.chars[line_start..self.limit]
                    .iter()
                    .position(|&c| c == '\n')
                    .map_or(self.limit, |offset| line_start + offset);
                let line: String = self.chars[line_start..line_end].iter().collect();
                let line = if heredoc.strip_tabs {
                    line.trim_start_matches('\t')
                } else {
                    line.as_str()
                };
                self.pos = (line_end + 1).min(self.limit);
                if line.trim_end_matches('\r') == heredoc.delimiter {
                    body_end = line_start;
                    break;
                }
            }
            let body: String = self.chars[body_start..body_end].iter().collect();
            if heredoc.expands {
                let scope = self.simples[heredoc.simple].scope;
                self.expansions(body_start, body_end, scope);
            }
            self.texts.push(body.clone());
            if heredoc.stdin {
                self.simples[heredoc.simple].input = Some(Input::Inline(body));
            }
        }
    }

    /// 不加引号的 heredoc 正文里的命令替换（`$( )`、反引号）会执行：解析出里面的命令，不越过正文。
    fn expansions(&mut self, start: usize, end: usize, scope: usize) {
        let (resume, limit) = (self.pos, self.limit);
        self.pos = start;
        self.limit = end;
        while let Some(c) = self.peek(0) {
            if c == self.escape {
                self.advance(2);
            } else if c == '$' && self.peek(1) == Some('(') {
                self.pos += 2;
                self.nested(scope, End::Paren);
            } else if c == '`' {
                self.pos += 1;
                self.nested(scope, End::Backtick);
            } else {
                self.pos += 1;
            }
        }
        self.pos = resume;
        self.limit = limit;
    }

    /// 读一个词：相邻的引号段与普通段拼成一个词，遇到空白或操作符为止。
    fn word(&mut self, scope: usize, end: End) -> Word {
        let mut word = Word::default();
        while let Some(c) = self.peek(0) {
            match c {
                ' ' | '\t' | '\r' | '\n' | ';' | '&' | '|' | '(' | ')' | '<' | '>' => break,
                c if c == self.escape => {
                    word.quoted = true;
                    // 转义后的换行是续行
                    if let Some(next) = self.peek(1).filter(|&next| next != '\n') {
                        word.text.push(next);
                    }
                    self.advance(2);
                }
                '`' => {
                    if end == End::Backtick {
                        break;
                    }
                    self.pos += 1;
                    self.nested(scope, End::Backtick);
                    word.opaque = true;
                }
                '\'' => {
                    word.quoted = true;
                    self.pos += 1;
                    while let Some(c) = self.peek(0) {
                        self.pos += 1;
                        if c == '\'' {
                            break;
                        }
                        word.text.push(c);
                    }
                }
                '"' => {
                    word.quoted = true;
                    self.pos += 1;
                    self.double_quoted(&mut word, scope);
                }
                '$' => self.dollar(&mut word, scope, false),
                _ => {
                    word.text.push(c);
                    self.pos += 1;
                }
            }
        }
        if !word.text.is_empty() {
            self.texts.push(word.text.clone());
        }
        word
    }

    /// 双引号里（`pos` 在开头的引号之后）：转义只对 `$`、反引号、`"`、`\` 与换行有效，命令替换与变量照常展开。
    fn double_quoted(&mut self, word: &mut Word, scope: usize) {
        while let Some(c) = self.peek(0) {
            match c {
                '"' => {
                    self.pos += 1;
                    return;
                }
                c if c == self.escape => {
                    match self.peek(1) {
                        Some('\n') => {}
                        Some(next)
                            if self.escape == '`' || matches!(next, '$' | '`' | '"' | '\\') =>
                        {
                            word.text.push(next);
                        }
                        Some(next) => {
                            word.text.push(c);
                            word.text.push(next);
                        }
                        None => word.text.push(c),
                    }
                    self.advance(2);
                }
                '`' => {
                    self.pos += 1;
                    self.nested(scope, End::Backtick);
                    word.opaque = true;
                }
                '$' => self.dollar(word, scope, true),
                _ => {
                    word.text.push(c);
                    self.pos += 1;
                }
            }
        }
    }

    /// `$` 开头的展开（`pos` 在 `$` 上）：命令替换解析出里面的命令；变量原样留在文本里并把词标为看不出；`$'…'` 按 ANSI-C
    /// 转义解码。
    fn dollar(&mut self, word: &mut Word, scope: usize, in_double: bool) {
        match self.peek(1) {
            Some('(') => {
                self.pos += 2;
                self.nested(scope, End::Paren);
                word.opaque = true;
            }
            Some('{') => {
                self.pos += 2;
                word.opaque = true;
                let mut depth = 1;
                while let Some(c) = self.peek(0) {
                    if c == self.escape {
                        self.advance(2);
                    } else if c == '$' && self.peek(1) == Some('(') {
                        self.pos += 2;
                        self.nested(scope, End::Paren);
                    } else if c == '`' {
                        self.pos += 1;
                        self.nested(scope, End::Backtick);
                    } else {
                        self.pos += 1;
                        if c == '{' {
                            depth += 1;
                        } else if c == '}' {
                            depth -= 1;
                            if depth == 0 {
                                break;
                            }
                        }
                    }
                }
            }
            Some('\'') if !in_double && self.escape == '\\' => {
                self.pos += 2;
                word.quoted = true;
                self.ansi_c(word);
            }
            Some('"') if !in_double => {
                self.pos += 2;
                word.quoted = true;
                self.double_quoted(word, scope);
            }
            Some(c) if c.is_ascii_alphanumeric() || c == '_' => {
                word.text.push('$');
                self.pos += 1;
                while let Some(c) = self
                    .peek(0)
                    .filter(|c| c.is_ascii_alphanumeric() || *c == '_')
                {
                    word.text.push(c);
                    self.pos += 1;
                }
                word.opaque = true;
            }
            Some(c) if "@*#?$!-".contains(c) => {
                word.text.push('$');
                word.text.push(c);
                self.pos += 2;
                word.opaque = true;
            }
            _ => {
                word.text.push('$');
                self.pos += 1;
            }
        }
    }

    /// `$'…'` 的内容（`pos` 在开头的引号之后），解码常见的转义。
    fn ansi_c(&mut self, word: &mut Word) {
        while let Some(c) = self.peek(0) {
            self.pos += 1;
            match c {
                '\'' => return,
                '\\' => {
                    let Some(next) = self.peek(0) else {
                        word.text.push('\\');
                        return;
                    };
                    self.pos += 1;
                    match next {
                        'n' => word.text.push('\n'),
                        't' => word.text.push('\t'),
                        'r' => word.text.push('\r'),
                        'a' => word.text.push('\u{7}'),
                        'b' => word.text.push('\u{8}'),
                        'e' | 'E' => word.text.push('\u{1b}'),
                        'f' => word.text.push('\u{c}'),
                        'v' => word.text.push('\u{b}'),
                        'x' => self.code_point(word, 16, 2),
                        'u' => self.code_point(word, 16, 4),
                        'U' => self.code_point(word, 16, 8),
                        '0'..='7' => {
                            self.pos -= 1;
                            self.code_point(word, 8, 3);
                        }
                        other => word.text.push(other),
                    }
                }
                c => word.text.push(c),
            }
        }
    }

    /// 读至多 `max` 位 `radix` 进制数字，按码点写进词里。
    fn code_point(&mut self, word: &mut Word, radix: u32, max: usize) {
        let mut value: u32 = 0;
        let mut digits = 0;
        while digits < max {
            let Some(digit) = self.peek(0).and_then(|c| c.to_digit(radix)) else {
                break;
            };
            value = value.saturating_mul(radix).saturating_add(digit);
            digits += 1;
            self.pos += 1;
        }
        if digits > 0
            && let Some(c) = char::from_u32(value)
        {
            word.text.push(c);
        }
    }
}
