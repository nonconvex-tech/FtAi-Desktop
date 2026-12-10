//! 命令行里操作或查看界面的成分：经 osascript 让 System Events 模拟键鼠或读界面、screencapture 截屏、cliclick 这类模拟
//! 键鼠的命令，以及脚本与解释器的内联代码里做同样事的调用。这些归电脑操控，bash 工具一律不许做，与权限模式、审批策略、
//! 提权申请和用户的允许规则都无关。
//!
//! 纯函数，不读文件：osascript 在命令文本之外要读的脚本由调用方按工作目录找到、读出内容后再交给
//! [`ui_automation_in_script`]。
//!
//! 判定不依赖 shell_words.rs 的 `plain_commands`（它对重定向、命令替换、heredoc 整条放弃），而是自己粗解析一遍：
//! - 找出处在「命令位置」的词：按 `;`、`&&`、`||`、`|`、`&`、换行、子 shell、`$( )`、反引号切段，去掉每段开头的变量赋值、
//!   shell 关键字（含 `function 名`、`coproc`）与包装命令（`env`、`sudo`、`xargs`、`timeout`、`taskpolicy`、
//!   `launchctl asuser` 等），取第一个词的 basename；`sh -c` / `bash -lc` 等的脚本、`eval` 的参数、喂给 shell 的
//!   heredoc、`tmux` / `screen` 的参数递归再判。只在参数里出现（`grep`、`echo` 的参数）的不算；case 的模式与 `(( … ))`
//!   里的算术也不是命令。
//! - osascript / osacompile 的正文（`-e`、heredoc、here-string、管道前 echo / printf 的参数）与脚本文件内容，以及
//!   python、perl、ruby、node、php 的内联代码（按本条命令里的赋值展开变量），按同一套判法看（[`ui_automation_in_code`]）。
//!   命令位置上有 osascript 时，整条文本（含先写进文件再执行的脚本）也这样看。
//! - 看不出的从严：程序名要到执行时才知道（变量、命令替换、通配，含 `sh -c`、`eval` 的脚本里带展开）或嵌套、步数超过
//!   上限时，整条文本里出现被拦的命令就拦；osascript 的脚本来源看不出（下载、读入、继承来的标准输入、换过目录之后的
//!   相对路径）时交给调用方按看不出处理。
//! - 解析不求与 bash 完全一致：看不懂的地方宁可多切出命令位置、宁可多拦，但只提到这些名字的命令不拦。跟着管道找来源
//!   按段记忆、总步数有上限，刻意构造的长命令也很快判完。

use std::cell::{Cell, RefCell};
use std::collections::{HashMap, HashSet};
use std::rc::Rc;

use crate::shell_words::ShellDialect;

/// 命令里经 shell 操作或查看界面的成分（归电脑操控，命令行不许做）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UiAutomation {
    /// osascript / osacompile 的脚本点名 System Events（名字、包标识或四字符签名）
    SystemEvents,
    /// screencapture，或经脚本、解释器调用截屏、录屏
    ScreenCapture,
    /// cliclick 这类专门模拟键鼠的命令，或经脚本、解释器调用发键鼠事件的接口
    InputTool,
    /// osascript 要执行的脚本读不出、不是文本、不存在、来源看不出或再加载别的脚本；Automator 工作流
    UncheckableScript,
}

/// 只看命令文本（含拆不开的写法）。几种成分都有时依次取 System Events、截屏、模拟键鼠、看不出里靠前的。
pub fn ui_automation_in_command(command: &str, dialect: ShellDialect) -> Option<UiAutomation> {
    Findings::of(command, dialect).verdict()
}

/// osascript / osacompile 在命令文本之外读取的脚本。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ExternalScript {
    /// 从文件读：路径照命令里的写法，相对路径由调用方按工作目录解析
    File(String),
    /// 来源看不出（如 `curl … | osascript`）
    Unknown,
}

/// osascript 在命令文本之外要读的脚本（脚本文件参数、`<` 重定向、`cat 文件 |` 管道、正文里的 `$(cat 文件)`，以及来源看不出
/// 的），以及 osacompile 要编译的脚本文件；脚本写在命令里的不算。
pub fn osascript_external_scripts(command: &str, dialect: ShellDialect) -> Vec<ExternalScript> {
    Findings::of(command, dialect).external
}

/// 脚本文件内容的判定，同 osascript 写在命令里的正文（见 [`ui_automation_in_code`]）。不是文本（如编译过的脚本）为
/// Some(UncheckableScript)。
pub fn ui_automation_in_script(source: &[u8]) -> Option<UiAutomation> {
    // 编译过的脚本带 NUL，UTF-16 存的文本也带；读不懂内容的一律当作看不出（失败关闭）
    if source.contains(&0) {
        return Some(UiAutomation::UncheckableScript);
    }
    let Ok(text) = std::str::from_utf8(source) else {
        return Some(UiAutomation::UncheckableScript);
    };
    ui_automation_in_code(text, CodeKind::Script)
}

// ── 正文的判法 ─────────────────────────────────────────────────────────────────

/// 发键鼠事件的 CoreGraphics 接口（小写，按词比）。
const INPUT_APIS: &[&str] = &[
    "cgeventpost",
    "cgeventposttopid",
    "cgeventposttopsn",
    "cgeventcreatekeyboardevent",
    "cgeventcreatemouseevent",
    "cgeventcreatescrollwheelevent",
    "cgeventcreatescrollwheelevent2",
    "cgpostkeyboardevent",
    "cgpostmouseevent",
    "cgwarpmousecursorposition",
];

/// 模拟键鼠的 Python 库（小写，按词比）。
const INPUT_LIBRARIES: &[&str] = &["pyautogui", "pynput"];

/// 截屏、录屏的接口（小写，按词比）。
const SCREEN_APIS: &[&str] = &["scscreenshotmanager", "avcapturescreeninput"];

/// 截屏接口的名字前缀（小写）：`CGDisplayCreateImageForRect`、`CGWindowListCreateImageFromArray` 这类变体都算。
const SCREEN_API_PREFIXES: &[&str] = &["cgdisplaycreateimage", "cgwindowlistcreateimage"];

/// 截屏的 Python 库（小写，按词比；PIL 的 `ImageGrab` 是模块名）。
const SCREEN_LIBRARIES: &[&str] = &["imagegrab", "pyscreeze"];

/// 一段代码是谁要执行的：决定怎样算点名 System Events，以及再加载别的脚本算不算看不出。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CodeKind {
    /// osascript / osacompile 的正文与脚本文件内容
    Script,
    /// 命令位置上有 osascript 时整条命令的其余文字（可能先写进文件再执行）：点名的认法同 Script，不看再加载
    Around,
    /// 解释器的内联代码与喂给解释器的代码：标识符、数据键里拼出的 system events 不算点名
    Program,
}

/// 一段要执行的代码（osascript 的正文与脚本文件内容、解释器的内联代码）里的成分，几种都有时依次取靠前的：
/// - 点名 System Events → SystemEvents；
/// - 按词出现 screencapture、截屏接口与库，或让 QuickTime Player 开始录屏 → ScreenCapture；
/// - 按词出现 cliclick、发键鼠事件的接口与库 → InputTool（代码能经 `do shell script`、`subprocess` 等跑 shell 命令）；
/// - osascript 的正文与脚本文件另把再加载别的脚本（`run script`、`load script`、脚本库 `use script` / `tell script`、
///   JXA 的 `Library(…)`，或经 shell 再调 osascript / osacompile）当作看不出：真正执行的内容不在这段里。
fn ui_automation_in_code(text: &str, kind: CodeKind) -> Option<UiAutomation> {
    let lower = text.to_lowercase();
    let words = word_spans(&lower);
    let has = |word: &str| words.iter().any(|span| span.text == word);
    let has_any = |names: &[&str]| names.iter().any(|&name| has(name));
    let has_sequence = |sequence: &[&str]| {
        words.windows(sequence.len()).any(|window| {
            window
                .iter()
                .zip(sequence)
                .all(|(span, expected)| span.text == *expected)
        })
    };
    let names = match kind {
        CodeKind::Script | CodeKind::Around => names_system_events(&lower, &words),
        CodeKind::Program => names_system_events_plainly(&lower, &words),
    };
    if names {
        return Some(UiAutomation::SystemEvents);
    }
    let quicktime =
        has_sequence(&["quicktime", "player"]) || lower.contains("com.apple.quicktimeplayerx");
    let records_screen =
        quicktime && (has_sequence(&["new", "screen", "recording"]) || has("newscreenrecording"));
    let screen_api = words.iter().any(|span| {
        SCREEN_API_PREFIXES
            .iter()
            .any(|prefix| span.text.starts_with(prefix))
    });
    if has("screencapture")
        || has_any(SCREEN_APIS)
        || screen_api
        || has_any(SCREEN_LIBRARIES)
        || records_screen
    {
        return Some(UiAutomation::ScreenCapture);
    }
    if has("cliclick") || has_any(INPUT_APIS) || has_any(INPUT_LIBRARIES) {
        return Some(UiAutomation::InputTool);
    }
    if kind != CodeKind::Script {
        return None;
    }
    // JXA 的 `Library("名")` 加载脚本库
    let library = words
        .iter()
        .any(|span| span.text == "library" && lower[span.end..].trim_start().starts_with('('));
    let loads_other_scripts = has("osascript")
        || has("osacompile")
        || has_sequence(&["run", "script"])
        || has_sequence(&["load", "script"])
        || has_sequence(&["use", "script"])
        || has_sequence(&["tell", "script"])
        || library;
    loads_other_scripts.then_some(UiAutomation::UncheckableScript)
}

/// 文本里的一个词与它的字节位置。
struct Span<'t> {
    text: &'t str,
    start: usize,
    end: usize,
}

/// 小写文本里按非字母数字切开的词：`/usr/sbin/screencapture` 里有 screencapture，`ScreenCaptureKit` 里没有。
fn word_spans(lower: &str) -> Vec<Span<'_>> {
    let mut spans = Vec::new();
    let mut start = None;
    // 只按 ASCII 字母数字切：切点都落在 ASCII 字符上，是合法的字符边界
    for (at, byte) in lower.bytes().enumerate() {
        match (byte.is_ascii_alphanumeric(), start) {
            (true, None) => start = Some(at),
            (false, Some(from)) => {
                spans.push(Span {
                    text: &lower[from..at],
                    start: from,
                    end: at,
                });
                start = None;
            }
            _ => {}
        }
    }
    if let Some(from) = start {
        spans.push(Span {
            text: &lower[from..],
            start: from,
            end: lower.len(),
        });
    }
    spans
}

/// osascript 的正文是否点名 System Events：名字（含拼接写法 `"System " & "Events"`：相邻两个词恰好是 system 与 events）、
/// 包标识 `com.apple.systemevents`，或四字符签名（`application id "sevs"`）。
fn names_system_events(lower: &str, words: &[Span]) -> bool {
    lower.contains("systemevents")
        || words.windows(2).any(|pair| {
            matches!(
                (pair[0].text, pair[1].text),
                ("system", "events") | ("id", "sevs")
            )
        })
}

/// 解释器代码是否点名 System Events：只认用空白隔开的名字、包标识 `com.apple.systemevents` 与 `id "sevs"`（中间只有空白、
/// 引号与转义）。`system_events`、`systemEvents`、`["system"]["events"]` 这类标识符与数据键是代码自己的名字，不是在点名应用。
fn names_system_events_plainly(lower: &str, words: &[Span]) -> bool {
    lower.contains("com.apple.systemevents")
        || words.windows(2).any(|pair| {
            let gap = &lower[pair[0].end..pair[1].start];
            match (pair[0].text, pair[1].text) {
                ("system", "events") => gap.chars().all(char::is_whitespace),
                ("id", "sevs") => {
                    gap.contains(['"', '\''])
                        && gap
                            .chars()
                            .all(|c| c.is_whitespace() || matches!(c, '"' | '\'' | '\\'))
                }
                _ => false,
            }
        })
}

/// 文本里按词出现 `word`（小写）。
fn mentions_word(text: &str, word: &str) -> bool {
    word_spans(&text.to_lowercase())
        .iter()
        .any(|span| span.text == word)
}

/// 几种成分同时出现时的先后：点名 System Events 最先，看不出最后。
fn rank(found: UiAutomation) -> u8 {
    match found {
        UiAutomation::SystemEvents => 0,
        UiAutomation::ScreenCapture => 1,
        UiAutomation::InputTool => 2,
        UiAutomation::UncheckableScript => 3,
    }
}

// ── 判定 ───────────────────────────────────────────────────────────────────────

/// 递归再判内层脚本（`sh -c`、`eval`、`env -S`、喂给 shell 的 heredoc）的层数上限，以及跟着管道、命令替换找脚本来源的
/// 层数上限：正常命令不超过两三层，上限只为防止故意构造的深层嵌套耗尽栈。超过时按看不出处理。
const MAX_DEPTH: usize = 16;

/// 一次判定里再判内层脚本、跟着管道与命令替换找来源的总步数上限（整条命令连同内层脚本一起算）：正常命令只用几十步，上限
/// 只为让刻意构造的写法也很快判完。用完后来源按看不出处理，程序名按看不出兜底。
const MAX_STEPS: usize = 10_000;

/// 与被拦程序无关的普通程序名：程序名的通配模式连它们也能匹配时（如 `*`、`[a-z]*`）模式太宽，不当作点名了哪个被拦程序，
/// 只按看不出的程序名兜底。
const UNRELATED_PROGRAMS: [&str; 6] = ["a", "ls", "cat", "make", "true", "python3"];

/// 会把 `-c` 后的字符串或标准输入当脚本执行的 shell。
const SHELLS: [&str; 8] = ["sh", "bash", "zsh", "dash", "ksh", "csh", "tcsh", "fish"];

/// 只引出后面那条命令、本身不执行程序的 shell 关键字。
const KEYWORDS: [&str; 9] = [
    "if", "then", "else", "elif", "do", "while", "until", "!", "{",
];

/// 被拦的程序：程序名是通配模式时拿它们去匹配。
const BLOCKED_PROGRAMS: [&str; 5] = [
    "screencapture",
    "cliclick",
    "osascript",
    "osacompile",
    "automator",
];

/// 只输出短文本的命令：正文里的 `$(date)` 这类命令替换照常当作写在命令里。
const SHORT_OUTPUT: [&str; 9] = [
    "date", "pwd", "whoami", "id", "hostname", "uname", "basename", "dirname", "sw_vers",
];

/// 脚本正文之外的一个来源。
#[derive(Debug, Clone)]
enum Origin {
    Script(ExternalScript),
    /// 变量：整条命令扫完后按本条命令里的赋值展开
    Variable(String),
}

/// 一段代码写在命令里的正文，以及正文之外的来源。
#[derive(Debug, Clone, Default)]
struct Sources {
    bodies: Vec<String>,
    /// 正文里的命令替换与变量、要读的文件、看不出的来源
    origins: Vec<Origin>,
}

impl Sources {
    fn script(script: ExternalScript) -> Sources {
        Sources {
            bodies: Vec::new(),
            origins: vec![Origin::Script(script)],
        }
    }

    fn unknown() -> Sources {
        Sources::script(ExternalScript::Unknown)
    }

    fn extend(&mut self, other: Sources) {
        self.bodies.extend(other.bodies);
        self.origins.extend(other.origins);
    }
}

/// 一条命令文本里找到的东西（含它递归展开的内层脚本）。
struct Findings {
    dialect: ShellDialect,
    /// 整条判定剩下的步数（见 [`MAX_STEPS`]），各层文本的 [`Trace`] 共用
    budget: Rc<Cell<usize>>,
    /// 命令位置上出现过 osascript 或 osacompile
    osascript: bool,
    screencapture: bool,
    cliclick: bool,
    automator: bool,
    /// 有程序名要到执行时才知道（变量、命令替换、通配、zsh 的 `=命令`、脚本里带展开），或扫描、嵌套、步数超过上限
    hidden: bool,
    /// 命令全文、内层脚本、heredoc 正文与去掉引号和转义后的词
    texts: Vec<String>,
    /// osascript / osacompile 写在命令里的正文
    scripts: Vec<String>,
    /// 解释器的内联代码与喂给解释器的代码
    code: Vec<String>,
    /// osascript / osacompile 正文之外的来源，变量在 [`Findings::settle`] 里展开
    origins: Vec<Origin>,
    /// 解释器代码里引用的变量等来源，在 [`Findings::settle`] 里展开（只取字面值，不读文件）
    code_origins: Vec<Origin>,
    /// 本条命令里赋过值的变量：赋的字面值与值里的来源（`read`、循环变量、数组的值看不出）
    variables: HashMap<String, Sources>,
    /// osascript / osacompile 在命令文本之外要读的脚本
    external: Vec<ExternalScript>,
}

/// 解析出的一段命令文本。
#[derive(Clone, Copy)]
struct Context<'p, 'a> {
    parsed: &'p Parser<'a>,
    trace: &'p Trace,
    /// 是内层脚本（`sh -c` 的脚本、`eval` 的参数等）：位置参数来自外层，看不出
    inner: bool,
}

/// 一段命令文本里找来源时的记忆与步数。
struct Trace {
    /// 每段命令（按换没换过目录分开）从标准输入读到的东西：管道里同一段只往前找一次
    stdin: RefCell<HashMap<(usize, bool), Sources>>,
    budget: Rc<Cell<usize>>,
}

impl Trace {
    /// 走一步；步数用完时为 false。
    fn step(&self) -> bool {
        step(&self.budget)
    }
}

/// 从剩下的步数里扣一步；已经用完时为 false。
fn step(budget: &Cell<usize>) -> bool {
    let left = budget.get();
    if left == 0 {
        return false;
    }
    budget.set(left - 1);
    true
}

impl Findings {
    fn of(command: &str, dialect: ShellDialect) -> Findings {
        let mut findings = Findings {
            dialect,
            budget: Rc::new(Cell::new(MAX_STEPS)),
            osascript: false,
            screencapture: false,
            cliclick: false,
            automator: false,
            hidden: false,
            texts: Vec::new(),
            scripts: Vec::new(),
            code: Vec::new(),
            origins: Vec::new(),
            code_origins: Vec::new(),
            variables: HashMap::new(),
            external: Vec::new(),
        };
        findings.scan(command, false, 0);
        findings.settle();
        // 步数用完时有的地方没有跟进去：程序名一并按看不出兜底
        findings.hidden |= findings.budget.get() == 0;
        findings
    }

    /// 判一段命令文本：整条命令，或 `sh -c` 的脚本这类内层文本（`changed` 是它开始前有没有换过目录）。返回这段文本里有没有
    /// 换目录（`eval` 的参数换了目录，外层之后的命令也受影响）；没有判完时按换过算。
    fn scan(&mut self, text: &str, changed: bool, depth: usize) -> bool {
        self.texts.push(text.to_owned());
        if depth > MAX_DEPTH || !step(&self.budget) {
            self.hidden = true;
            return true;
        }
        let chars: Vec<char> = text.chars().collect();
        let parsed = Parser::parse(&chars, self.dialect);
        self.hidden |= parsed.overflow;
        self.texts.extend(parsed.texts.iter().cloned());
        let trace = Trace {
            stdin: RefCell::new(HashMap::new()),
            budget: Rc::clone(&self.budget),
        };
        let cx = Context {
            parsed: &parsed,
            trace: &trace,
            inner: depth > 0,
        };
        // 按在文本里出现的先后处理：`cd` 影响同一层与内层里它之后的命令
        let mut order: Vec<usize> = (0..parsed.simples.len()).collect();
        order.sort_by_key(|&index| parsed.simples[index].start);
        let mut changed_in: Vec<bool> = vec![false; parsed.parents.len()];
        for index in order {
            let simple = &parsed.simples[index];
            let here = changed_directory(&changed_in, &parsed.parents, simple.scope, changed);
            for word in assignments(&simple.words) {
                self.assign(cx, word, here);
            }
            let resolved = resolved(&simple.words);
            self.hidden |= resolved.hidden;
            for (script, chdir) in &resolved.scripts {
                self.scan(script, here || *chdir, depth + 1);
            }
            for invocation in &resolved.invocations {
                let args = invocation.args;
                // `env -C`、`sudo -D` 只让它包着的这条命令换目录
                let here = here || invocation.chdir;
                match invocation.name.as_str() {
                    "osascript" | "osacompile" => {
                        self.osascript = true;
                        self.osascript_sources(cx, index, invocation, here);
                    }
                    "screencapture" => self.screencapture = true,
                    "cliclick" => self.cliclick = true,
                    "automator" => self.automator = true,
                    "cd" | "pushd" | "popd" => changed_in[simple.scope] = true,
                    "eval" => {
                        // 参数里有展开时，要执行的程序到执行时才知道
                        self.hidden |= args.iter().any(|word| word.opaque);
                        // eval 在当前 shell 里执行：里面的 cd 对之后的命令同样生效
                        if self.scan(&joined(args), here, depth + 1) {
                            changed_in[simple.scope] = true;
                        }
                    }
                    "export" | "local" | "declare" | "typeset" | "readonly" => {
                        for word in args.iter().filter(|word| assignment(&word.text).is_some()) {
                            self.assign(cx, word, here);
                        }
                    }
                    "read" | "mapfile" | "readarray" => {
                        let default = if invocation.name == "read" {
                            "REPLY"
                        } else {
                            "MAPFILE"
                        };
                        self.read_into(default);
                        for word in args.iter().filter(|word| is_name(&word.text)) {
                            self.read_into(&word.text);
                        }
                    }
                    "for" | "select" => {
                        if let Some(variable) = args.first() {
                            self.read_into(&variable.text);
                        }
                    }
                    "printf" => {
                        if let Some(variable) = printf_variable(args) {
                            self.read_into(variable);
                        }
                    }
                    name if SHELLS.contains(&name) => {
                        let script = shell_script(name, args);
                        for (text, word) in script.inline {
                            // 脚本里有展开时，要执行的程序到执行时才知道
                            self.hidden |= word.opaque;
                            self.scan(text, here, depth + 1);
                        }
                        if script.stdin {
                            for body in stdin_text(cx, index, here, 0).bodies {
                                self.scan(&body, here, depth + 1);
                            }
                        }
                    }
                    name => {
                        if let Some(options) = interpreter(name) {
                            self.interpreter_code(cx, index, invocation, options, here);
                        }
                    }
                }
            }
        }
        changed_in.contains(&true)
    }

    /// 记下一个变量赋值（`名=值`、`名+=值`）：值的字面部分当作正文，值里的命令替换与变量另看来源。数组元素 `名[下标]=值`
    /// 的值看不出；数组赋值 `名=(…)` 在解析时已标成看不出。
    fn assign(&mut self, cx: Context, word: &Word, changed: bool) {
        let Some(assignment) = assignment(&word.text) else {
            return;
        };
        let sources = if assignment.element {
            Sources::unknown()
        } else {
            let mut sources = expansion_sources(cx, &word.expansions, changed, 0);
            sources.bodies.push(assignment.value.to_owned());
            sources
        };
        self.variables
            .entry(assignment.name.to_owned())
            .or_default()
            .extend(sources);
    }

    /// 变量的值执行时才读到（`read`、`for` 循环变量等），看不出。
    fn read_into(&mut self, name: &str) {
        self.variables
            .entry(name.to_owned())
            .or_default()
            .extend(Sources::unknown());
    }

    /// 一次 osascript / osacompile 要执行或编译的脚本：写在命令里的正文，以及正文之外的来源。
    fn osascript_sources(
        &mut self,
        cx: Context,
        index: usize,
        invocation: &Invocation,
        changed: bool,
    ) {
        let source = script_source(invocation.args, invocation.name == "osacompile");
        if !source.inline.is_empty() {
            let lines: Vec<&str> = source.inline.iter().map(|(text, _)| *text).collect();
            self.scripts.push(lines.join("\n"));
            for (_, word) in &source.inline {
                let sources = expansion_sources(cx, &word.expansions, changed, 0);
                self.scripts.extend(sources.bodies);
                self.origins.extend(sources.origins);
            }
        }
        // 经 xargs 时参数还要从标准输入补上，标准输入也给了 xargs：看不出
        if invocation.via_xargs {
            self.origins.push(Origin::Script(ExternalScript::Unknown));
            return;
        }
        let mut stdin = source.inline.is_empty() && source.files.is_empty();
        for word in source.files {
            if word.text == "-" {
                stdin = true;
            } else {
                self.origins.push(Origin::Script(locate(word, changed)));
            }
        }
        if stdin {
            let sources = stdin_text(cx, index, changed, 0);
            self.scripts.extend(sources.bodies);
            self.origins.extend(sources.origins);
        }
    }

    /// 解释器的内联代码：`-c`、`-e` 这类选项的值，或从 heredoc、here-string、echo / printf 管道读进来的代码；其中引用的
    /// 变量留到 [`Findings::settle`] 按本条命令里的赋值展开。
    fn interpreter_code(
        &mut self,
        cx: Context,
        index: usize,
        invocation: &Invocation,
        options: &InterpreterOptions,
        changed: bool,
    ) {
        let sources = match inline_code(invocation.args, options) {
            InlineCode::Code(code) => {
                let mut sources = Sources::default();
                for (text, word) in code {
                    sources.bodies.push(text.to_owned());
                    sources.extend(expansion_sources(cx, &word.expansions, changed, 0));
                }
                sources
            }
            // 经 xargs 时标准输入给了 xargs
            InlineCode::Stdin if !invocation.via_xargs => stdin_text(cx, index, changed, 0),
            _ => return,
        };
        self.code.extend(sources.bodies);
        self.code_origins.extend(sources.origins);
    }

    /// 扫完整条命令后展开正文里引用的变量：本条命令里赋过值的按赋值处理（字面值当正文，值里的来源照算），没赋过值的是
    /// 宿主环境里的值（每次 bash 调用都是新 shell），当普通文本。解释器代码只取展开出的字面值。
    fn settle(&mut self) {
        let origins = std::mem::take(&mut self.origins);
        let (scripts, external) = self.expand(origins);
        self.scripts.extend(scripts);
        // 本条命令给 HOME 赋过值时，`~` 展开成什么要看执行时
        let home_assigned = self.variables.contains_key("HOME");
        self.external
            .extend(external.into_iter().map(|script| match script {
                ExternalScript::File(path) if home_assigned && path.starts_with('~') => {
                    ExternalScript::Unknown
                }
                script => script,
            }));
        let origins = std::mem::take(&mut self.code_origins);
        let (code, _) = self.expand(origins);
        self.code.extend(code);
    }

    /// 展开一组来源里的变量，返回展开出的字面值与正文之外的脚本来源。每个变量只展开一次，自引用（`S="$S …"`）不会打转。
    fn expand(&self, origins: Vec<Origin>) -> (Vec<String>, Vec<ExternalScript>) {
        let mut pending = origins;
        let mut bodies = Vec::new();
        let mut scripts = Vec::new();
        let mut expanded: HashSet<String> = HashSet::new();
        let mut next = 0;
        while let Some(origin) = pending.get(next).cloned() {
            next += 1;
            match origin {
                Origin::Script(script) => scripts.push(script),
                Origin::Variable(name) => {
                    if !expanded.insert(name.clone()) {
                        continue;
                    }
                    if let Some(sources) = self.variables.get(&name) {
                        bodies.extend(sources.bodies.iter().cloned());
                        pending.extend(sources.origins.iter().cloned());
                    }
                }
            }
        }
        (bodies, scripts)
    }

    fn verdict(&self) -> Option<UiAutomation> {
        let mut found = Vec::new();
        if self.screencapture {
            found.push(UiAutomation::ScreenCapture);
        }
        if self.cliclick {
            found.push(UiAutomation::InputTool);
        }
        // Automator 工作流里的动作从命令文本看不出
        if self.automator {
            found.push(UiAutomation::UncheckableScript);
        }
        // 命令位置上有 osascript 时，正文之外的文字也看（先写进文件再执行、多处拼起来的脚本）
        if self.osascript {
            found.extend(
                self.texts
                    .iter()
                    .filter_map(|text| ui_automation_in_code(text, CodeKind::Around)),
            );
        }
        found.extend(
            self.scripts
                .iter()
                .filter_map(|script| ui_automation_in_code(script, CodeKind::Script)),
        );
        found.extend(
            self.code
                .iter()
                .filter_map(|code| ui_automation_in_code(code, CodeKind::Program)),
        );
        if self.hidden {
            found.extend(self.hidden_program());
        }
        found.into_iter().min_by_key(|&found| rank(found))
    }

    /// 程序名看不出时的兜底：整条文本里按词出现被拦的命令就按它判（osascript 还要点名 System Events），没有这些词的照常放行。
    fn hidden_program(&self) -> Option<UiAutomation> {
        let mentions = |word: &str| self.texts.iter().any(|text| mentions_word(text, word));
        let names_system_events = self.texts.iter().any(|text| {
            let lower = text.to_lowercase();
            names_system_events(&lower, &word_spans(&lower))
        });
        if (mentions("osascript") || mentions("osacompile")) && names_system_events {
            return Some(UiAutomation::SystemEvents);
        }
        if mentions("screencapture") {
            return Some(UiAutomation::ScreenCapture);
        }
        mentions("cliclick").then_some(UiAutomation::InputTool)
    }
}

/// 一个作用域里此刻有没有换过目录：自己或上层换过，最外层看 `outer`。
fn changed_directory(
    changed_in: &[bool],
    parents: &[Option<usize>],
    scope: usize,
    outer: bool,
) -> bool {
    let mut scope = Some(scope);
    while let Some(current) = scope {
        if changed_in[current] {
            return true;
        }
        scope = parents[current];
    }
    outer
}

/// 一段命令是否刚读到 `case 词 in`（前面可以有 `if`、`do` 这类关键字）。只在最后一个词是 `in` 时才往前看，整段仍是线性的。
fn opens_case(words: &[Word]) -> bool {
    let unquoted = |word: &Word, text: &str| !word.quoted && word.text == text;
    let [.., case, _, keyword] = words else {
        return false;
    };
    if !unquoted(keyword, "in") || !unquoted(case, "case") {
        return false;
    }
    words[..words.len() - 3]
        .iter()
        .all(|word| !word.quoted && KEYWORDS.contains(&word.text.as_str()))
}

/// 变量名：字母或下划线开头，其后是字母、数字、下划线。
fn is_name(text: &str) -> bool {
    let mut chars = text.chars();
    chars
        .next()
        .is_some_and(|first| first.is_ascii_alphabetic() || first == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// 一个变量赋值。
struct Assignment<'t> {
    name: &'t str,
    value: &'t str,
    /// 数组元素 `名[下标]=值`
    element: bool,
}

/// 变量赋值：`名=值`、追加 `名+=值`、数组元素 `名[下标]=值`（`名=(…)` 的数组在这里只看到 `名=`）。
fn assignment(text: &str) -> Option<Assignment<'_>> {
    let (left, value) = text.split_once('=')?;
    let left = left.strip_suffix('+').unwrap_or(left);
    let (name, element) = match left.split_once('[') {
        Some((name, subscript)) => (name, subscript.ends_with(']')),
        None => (left, false),
    };
    if left.contains('[') && !element {
        return None;
    }
    is_name(name).then_some(Assignment {
        name,
        value,
        element,
    })
}

/// `printf -v 名 …` 写入的变量。
fn printf_variable(args: &[Word]) -> Option<&str> {
    for (i, word) in args.iter().enumerate() {
        let text = word.text.as_str();
        if text == "--" || !text.starts_with('-') {
            return None;
        }
        if text == "-v" {
            return args.get(i + 1).map(|word| word.text.as_str());
        }
        if let Some(name) = text.strip_prefix("-v") {
            return Some(name);
        }
    }
    None
}

// ── 命令位置 ───────────────────────────────────────────────────────────────────

/// 一次实际执行的程序：小写的 basename 与它的参数。
struct Invocation<'w> {
    name: String,
    args: &'w [Word],
    /// 经 `xargs` 执行：参数还要从标准输入补上
    via_xargs: bool,
    /// 包装命令让它换到别的目录执行（`env -C`、`sudo -D`）
    chdir: bool,
}

/// 包着一条命令的那些包装命令带来的影响。
#[derive(Clone, Copy, Default)]
struct Wrapping {
    xargs: bool,
    chdir: bool,
}

/// 一段命令实际执行的东西。
#[derive(Default)]
struct Resolved<'w> {
    invocations: Vec<Invocation<'w>>,
    /// 包装命令把命令写成字符串的（`env -S`、`su -c`、`watch`、`tmux`、`screen`、`launchctl submit -p`）：当作脚本再判；
    /// 另记执行前有没有换目录
    scripts: Vec<(String, bool)>,
    /// 程序名要到执行时才知道，或包装层数超过上限
    hidden: bool,
}

/// 一段命令实际执行的程序（见 [`resolve`]）。
fn resolved(words: &[Word]) -> Resolved<'_> {
    let mut resolved = Resolved::default();
    resolve(words, Wrapping::default(), &mut resolved, 0);
    resolved
}

/// 一段命令实际执行的程序：去掉变量赋值、shell 关键字与包装命令后的第一个词；`find -exec` 里的命令另算一个。程序名看不出时
/// 记为 hidden；它是通配模式时按模式匹配被拦的程序名，匹配上（且模式没有宽到连无关的程序名也匹配）就按那个程序算。
fn resolve<'w>(words: &'w [Word], wrapping: Wrapping, resolved: &mut Resolved<'w>, depth: usize) {
    if depth > MAX_DEPTH {
        resolved.hidden = true;
        return;
    }
    let mut rest = skip_assignments(words);
    let mut wrapping = wrapping;
    loop {
        let Some((first, args)) = rest.split_first() else {
            return;
        };
        if is_hidden(first) {
            resolved.hidden = true;
            if first.pattern {
                let pattern = program_name(&first.text);
                let loose = UNRELATED_PROGRAMS
                    .iter()
                    .any(|name| glob_matches(&pattern, name));
                let blocked = BLOCKED_PROGRAMS
                    .iter()
                    .find(|blocked| glob_matches(&pattern, blocked));
                if let Some(blocked) = blocked.filter(|_| !loose) {
                    resolved.invocations.push(Invocation {
                        name: (*blocked).to_owned(),
                        args,
                        via_xargs: wrapping.xargs,
                        chdir: wrapping.chdir,
                    });
                }
            }
            return;
        }
        let name = program_name(&first.text);
        if KEYWORDS.contains(&name.as_str()) {
            rest = args;
            continue;
        }
        match name.as_str() {
            // `function 名 { … }`：函数体就是要执行的命令（带 `()` 的写法里 `(` 已把名字切成了另一段）
            "function" => {
                rest = args.get(1..).unwrap_or_default();
                continue;
            }
            // `coproc [名] 命令`：带名字时后面是复合命令
            "coproc" => {
                rest = match args {
                    [_, open, ..] if open.text == "{" => &args[1..],
                    _ => args,
                };
                continue;
            }
            _ => {}
        }
        match unwrap(&name, args) {
            Unwrapped::Command(inner) => {
                wrapping.xargs |= name == "xargs";
                // 包着的命令是参数的尾部，前面的是包装命令自己的选项
                wrapping.chdir |= changes_directory(&name, &args[..args.len() - inner.len()]);
                rest = skip_assignments(inner);
            }
            Unwrapped::Scripts(scripts) => {
                // 写成字符串的命令里有展开时，要执行的程序到执行时才知道
                resolved.hidden |= args.iter().any(|word| word.opaque);
                let chdir = wrapping.chdir || changes_directory(&name, args);
                resolved
                    .scripts
                    .extend(scripts.into_iter().map(|script| (script, chdir)));
                return;
            }
            Unwrapped::Nothing => return,
            Unwrapped::Program => {
                let find = name == "find";
                resolved.invocations.push(Invocation {
                    name,
                    args,
                    via_xargs: wrapping.xargs,
                    chdir: wrapping.chdir,
                });
                if find {
                    for inner in find_exec_commands(args) {
                        resolve(inner, wrapping, resolved, depth + 1);
                    }
                }
                return;
            }
        }
    }
}

/// 包装命令的选项是否让它包着的命令换到别的目录执行：`env -C 目录` / `--chdir`、`sudo -D 目录` / `--chdir`。短选项成簇时
/// 只要簇里有这个字母就算（宁可多算）。
fn changes_directory(name: &str, options: &[Word]) -> bool {
    let letter = match name {
        "env" => 'C',
        "sudo" => 'D',
        _ => return false,
    };
    options.iter().any(|word| {
        let text = word.text.as_str();
        let short = text.len() > 1 && text.starts_with('-') && !text.starts_with("--");
        text == "--chdir" || text.starts_with("--chdir=") || (short && text.contains(letter))
    })
}

/// 程序名要到执行时才知道：含变量或命令替换、不加引号的通配或花括号展开（`[`、`[[` 是 test 命令，除外），或 zsh 的
/// `=命令`（展开成它的路径）。
fn is_hidden(word: &Word) -> bool {
    word.opaque
        || word.text.starts_with('=')
        || (word.pattern && !matches!(word.text.as_str(), "[" | "[["))
}

/// 开头的变量赋值（`FOO=bar cmd`）。
fn assignments(words: &[Word]) -> &[Word] {
    let count = words
        .iter()
        .take_while(|word| assignment(&word.text).is_some())
        .count();
    &words[..count]
}

/// 去掉开头的变量赋值。
fn skip_assignments(words: &[Word]) -> &[Word] {
    &words[assignments(words).len()..]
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

/// 参与通配匹配的程序名长度上限：被拦的程序名都很短，超长的模式不值得逐个匹配（这时仍按看不出的程序名兜底）。
const MAX_PATTERN_CHARS: usize = 1024;

/// 通配模式（`*`、`?`、`[…]`）是否匹配整个 `name`。按位置递推，不回溯：模式里有很多 `*` 也不会变慢。
fn glob_matches(pattern: &str, name: &str) -> bool {
    let pattern: Vec<char> = pattern.chars().collect();
    if pattern.len() > MAX_PATTERN_CHARS {
        return false;
    }
    let name: Vec<char> = name.chars().collect();
    // reachable[j]：模式已读的部分恰好匹配 name 的前 j 个字符
    let mut reachable = vec![false; name.len() + 1];
    reachable[0] = true;
    let mut i = 0;
    while i < pattern.len() {
        let mut next = vec![false; name.len() + 1];
        if pattern[i] == '*' {
            let mut seen = false;
            for j in 0..=name.len() {
                seen |= reachable[j];
                next[j] = seen;
            }
            i += 1;
        } else {
            let (item, width) = glob_item(&pattern[i..]);
            for j in 0..name.len() {
                if reachable[j] && item.matches(name[j]) {
                    next[j + 1] = true;
                }
            }
            i += width;
        }
        reachable = next;
    }
    reachable[name.len()]
}

/// 通配模式里匹配一个字符的一项。
enum GlobItem {
    /// `?`
    Any,
    /// `[…]`、`[!…]`
    Set {
        negated: bool,
        ranges: Vec<(char, char)>,
    },
    Char(char),
}

impl GlobItem {
    fn matches(&self, c: char) -> bool {
        match self {
            GlobItem::Any => true,
            GlobItem::Set { negated, ranges } => {
                ranges.iter().any(|&(low, high)| low <= c && c <= high) != *negated
            }
            GlobItem::Char(expected) => *expected == c,
        }
    }
}

/// 读模式开头的一项（模式非空、开头不是 `*`），返回它与占的字符数。`[` 没有配对的 `]` 时按普通字符。
fn glob_item(pattern: &[char]) -> (GlobItem, usize) {
    match pattern[0] {
        '?' => (GlobItem::Any, 1),
        '[' => {
            let mut i = 1;
            let negated = matches!(pattern.get(i), Some('!' | '^'));
            if negated {
                i += 1;
            }
            let mut ranges = Vec::new();
            let mut first = true;
            while let Some(&c) = pattern.get(i) {
                // 紧跟在 `[`、`[!` 之后的 `]` 是普通字符
                if c == ']' && !first {
                    return (GlobItem::Set { negated, ranges }, i + 1);
                }
                first = false;
                match (pattern.get(i + 1), pattern.get(i + 2)) {
                    (Some('-'), Some(&high)) if high != ']' => {
                        ranges.push((c, high));
                        i += 3;
                    }
                    _ => {
                        ranges.push((c, c));
                        i += 1;
                    }
                }
            }
            (GlobItem::Char('['), 1)
        }
        c => (GlobItem::Char(c), 1),
    }
}

/// 包装命令拆开后的样子。
enum Unwrapped<'w> {
    /// 不是包装命令，它自己就是程序
    Program,
    /// 包着的命令（从程序名起）
    Command(&'w [Word]),
    /// 包着的命令写成字符串
    Scripts(Vec<String>),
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
        // macOS 的 `taskpolicy [选项] 程序 …`（`-p pid` 改已有进程，不执行命令）
        "taskpolicy" => command(after_options(args, "cdglpt", &[])),
        "sandbox-exec" => command(after_options(args, "Dfnp", &[])),
        "launchctl" => launchctl_command(args),
        // `script [选项] 文件 命令…`：选项之后先是记录文件
        "script" => command(after_options(args, "Ft", &[]).get(1..).unwrap_or_default()),
        // watch 把其余参数拼成一条交给 `sh -c`
        "watch" => {
            let rest = after_options(args, "n", &["--interval"]);
            if rest.is_empty() {
                Unwrapped::Nothing
            } else {
                Unwrapped::Scripts(vec![joined(rest)])
            }
        }
        // 参数在 tmux / screen 里还会当作 shell 命令执行（`tmux new 'cmd'`、`send-keys`、`screen -dm cmd`）：每个参数再判
        "tmux" | "screen" => {
            Unwrapped::Scripts(args.iter().map(|word| word.text.clone()).collect())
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

/// `launchctl asuser UID 命令…`、`launchctl bsexec PID 命令…`、`launchctl submit … -- 命令…`；其他子命令不执行命令行
/// 给的程序。`submit -p 程序` 时执行的是 `-p` 给的程序，`--` 之后从 argv[0] 起，第一个只是进程名：拼成一条命令再判。
fn launchctl_command(args: &[Word]) -> Unwrapped<'_> {
    match args.first().map(|word| word.text.as_str()) {
        Some("asuser" | "bsexec") => command(args.get(2..).unwrap_or_default()),
        Some("submit") => {
            let end = args.iter().position(|word| word.text == "--");
            let options = &args[..end.unwrap_or(args.len())];
            let program = options
                .iter()
                .position(|word| word.text == "-p")
                .and_then(|at| options.get(at + 1));
            match (program, end) {
                (Some(program), Some(at)) => {
                    let argv = args.get(at + 2..).unwrap_or_default();
                    Unwrapped::Scripts(vec![format!("{} {}", program.text, joined(argv))])
                }
                (Some(program), None) => Unwrapped::Scripts(vec![program.text.clone()]),
                (None, Some(at)) => command(&args[at + 1..]),
                (None, None) => Unwrapped::Nothing,
            }
        }
        _ => Unwrapped::Program,
    }
}

/// `env [选项] [名=值…] 命令…`；`-S` / `--split-string` 把一个字符串拆成命令，当作脚本再判。
fn env_command(args: &[Word]) -> Unwrapped<'_> {
    let split = |script: &str, rest: &[Word]| {
        Unwrapped::Scripts(vec![format!("{script} {}", joined(rest))])
    };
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
        if text == "-" || assignment(text).is_some() {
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
            return Unwrapped::Scripts(vec![script.to_owned()]);
        }
        if matches!(word.text.as_str(), "-c" | "--command") {
            return args.get(i + 1).map_or(Unwrapped::Nothing, |word| {
                Unwrapped::Scripts(vec![word.text.clone()])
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

/// shell 这次执行的脚本从哪来；都不是时执行的是脚本文件（不在本模块的范围里）。
struct ShellScript<'w> {
    /// `-c` 后的字符串与 fish 的 `-C` 启动命令（连写在选项里的是词的一部分），与它所在的词
    inline: Vec<(&'w str, &'w Word)>,
    /// 从标准输入读脚本（没有脚本参数，或 `-s`、`-`）
    stdin: bool,
}

/// `sh` / `bash` 等的参数：`-c`（可与别的字母成簇，如 `-lc`）之后的第一个参数是脚本；没有 `-c` 时第一个参数是脚本文件，
/// 没有参数或带 `-s` 时从标准输入读。选项簇里每个 `o` / `O` 各带一个值（`-o pipefail`、`-euo pipefail`）。fish 的
/// `-C` / `--init-command` 是启动时先执行的命令。
fn shell_script<'w>(name: &str, args: &'w [Word]) -> ShellScript<'w> {
    let fish = name == "fish";
    let mut inline = Vec::new();
    let (mut command, mut stdin) = (false, false);
    let mut i = 0;
    while let Some(word) = args.get(i) {
        let text = word.text.as_str();
        if text == "--" {
            i += 1;
            break;
        }
        if text == "-" {
            stdin = true;
            i += 1;
            break;
        }
        // fish 的长写法
        if let Some(script) = text.strip_prefix("--command=") {
            inline.push((script, word));
            return ShellScript {
                inline,
                stdin: false,
            };
        }
        if text == "--command" {
            command = true;
            i += 1;
            break;
        }
        if fish && let Some(script) = text.strip_prefix("--init-command=") {
            inline.push((script, word));
            i += 1;
            continue;
        }
        if fish && text == "--init-command" {
            if let Some(next) = args.get(i + 1) {
                inline.push((next.text.as_str(), next));
            }
            i += 2;
            continue;
        }
        if matches!(text, "--rcfile" | "--init-file") {
            i += 2;
            continue;
        }
        if text.starts_with("--") {
            i += 1;
            continue;
        }
        if text.len() > 1 && (text.starts_with('-') || text.starts_with('+')) {
            i += 1;
            if let Some(cluster) = text.strip_prefix('-') {
                command |= cluster.contains('c');
                stdin |= cluster.contains('s');
                if fish && let Some(at) = cluster.find('C') {
                    let attached = &cluster[at + 1..];
                    if !attached.is_empty() {
                        inline.push((attached, word));
                    } else if let Some(next) = args.get(i) {
                        inline.push((next.text.as_str(), next));
                        i += 1;
                    }
                    continue;
                }
            }
            i += text.chars().filter(|c| matches!(c, 'o' | 'O')).count();
            continue;
        }
        break;
    }
    if command {
        if let Some(script) = args.get(i) {
            inline.push((script.text.as_str(), script));
        }
        return ShellScript {
            inline,
            stdin: false,
        };
    }
    ShellScript {
        inline,
        stdin: stdin || args.get(i).is_none(),
    }
}

// ── 解释器的内联代码 ───────────────────────────────────────────────────────────

/// 会执行内联代码的解释器的选项写法（短选项可以成簇，如 `perl -lne`）。
struct InterpreterOptions {
    /// 后面跟内联代码的短选项：代码连写在后面，或是下一个词
    code: &'static str,
    /// 代码选项不连写代码：簇里有它们时代码是下一个词（node 的 `-pe`、`-ep` 是 `-p` 与 `-e` 连写）
    code_next: bool,
    /// 带值的短选项：值连写在后面，或是下一个词
    value: &'static str,
    /// 簇里它之后的字符都是它的值（可以没有）
    attached: &'static str,
    /// 后面只跟数字的短选项（perl 的 `-0777`、`-l`）
    digits: &'static str,
    /// 之后执行的是模块、文件或服务、不读内联代码与标准输入的短选项
    elsewhere: &'static str,
    /// 后面跟内联代码的长选项（不带 `--`；`--名=代码` 或 `--名 代码`）
    long_code: &'static [&'static str],
    /// 不用 `=` 时下一个词是值的长选项（不带 `--`）
    long_value: &'static [&'static str],
}

static PYTHON: InterpreterOptions = InterpreterOptions {
    code: "c",
    code_next: false,
    value: "WX",
    attached: "",
    digits: "",
    elsewhere: "m",
    long_code: &[],
    long_value: &["check-hash-based-pycs"],
};

static PERL: InterpreterOptions = InterpreterOptions {
    code: "eE",
    code_next: false,
    value: "I",
    attached: "CDdFiMmVx",
    digits: "0l",
    elsewhere: "",
    long_code: &[],
    long_value: &[],
};

static RUBY: InterpreterOptions = InterpreterOptions {
    // ruby 的 `-E` 是编码，当作代码看也只会多看一段文字
    code: "eE",
    code_next: false,
    value: "CIr",
    attached: "FiKTWx",
    digits: "0",
    elsewhere: "",
    long_code: &[],
    long_value: &[],
};

static NODE: InterpreterOptions = InterpreterOptions {
    code: "ep",
    code_next: true,
    value: "Cr",
    attached: "",
    digits: "",
    elsewhere: "",
    long_code: &["eval", "print"],
    long_value: &[
        "require",
        "import",
        "loader",
        "experimental-loader",
        "input-type",
        "conditions",
        "title",
    ],
};

static PHP: InterpreterOptions = InterpreterOptions {
    // `-B`、`-R`、`-E` 也是逐行处理时执行的代码
    code: "BERr",
    code_next: false,
    value: "cdtz",
    attached: "",
    digits: "",
    elsewhere: "fFS",
    long_code: &[],
    long_value: &[],
};

/// 会执行内联代码的解释器：python、python3、python3.12 这类带版本号的写法也算。
fn interpreter(name: &str) -> Option<&'static InterpreterOptions> {
    let versioned = |base: &str| {
        name.strip_prefix(base)
            .is_some_and(|version| version.chars().all(|c| c.is_ascii_digit() || c == '.'))
    };
    if versioned("python") {
        Some(&PYTHON)
    } else if versioned("perl") {
        Some(&PERL)
    } else if versioned("ruby") {
        Some(&RUBY)
    } else if versioned("php") {
        Some(&PHP)
    } else if matches!(name, "node" | "nodejs") {
        Some(&NODE)
    } else {
        None
    }
}

/// 解释器这次执行的代码从哪来。
enum InlineCode<'w> {
    /// 写在选项里的代码（连写在选项后的是词的一部分）与它所在的词
    Code(Vec<(&'w str, &'w Word)>),
    /// 标准输入（没有脚本参数，或脚本参数是 `-`）
    Stdin,
    /// 脚本文件、模块等（不读）
    Elsewhere,
}

fn inline_code<'w>(args: &'w [Word], options: &InterpreterOptions) -> InlineCode<'w> {
    let mut code = Vec::new();
    let mut elsewhere = false;
    let mut i = 0;
    'options: while let Some(word) = args.get(i) {
        let text = word.text.as_str();
        if text == "--" {
            i += 1;
            break;
        }
        if let Some(long) = text.strip_prefix("--") {
            i += 1;
            let (name, value) = match long.split_once('=') {
                Some((name, value)) => (name, Some(value)),
                None => (long, None),
            };
            if options.long_code.contains(&name) {
                match value {
                    Some(value) => code.push((value, word)),
                    None => {
                        if let Some(next) = args.get(i) {
                            code.push((next.text.as_str(), next));
                            i += 1;
                        }
                    }
                }
            } else if value.is_none() && options.long_value.contains(&name) {
                i += 1;
            }
            continue;
        }
        let Some(cluster) = text.strip_prefix('-').filter(|cluster| !cluster.is_empty()) else {
            break;
        };
        i += 1;
        // 跳到这里之前的字符是上一个选项的数字值
        let mut skip_to = 0;
        // 簇里有不连写代码的代码选项：簇读完后下一个词是代码
        let mut code_next = false;
        for (at, letter) in cluster.char_indices() {
            if at < skip_to {
                continue;
            }
            let rest = &cluster[at + letter.len_utf8()..];
            if options.code.contains(letter) && options.code_next {
                code_next = true;
                continue;
            }
            if options.code.contains(letter) {
                if !rest.is_empty() {
                    code.push((rest, word));
                } else if let Some(next) = args.get(i) {
                    code.push((next.text.as_str(), next));
                    i += 1;
                }
                break;
            }
            if options.value.contains(letter) {
                if rest.is_empty() {
                    i += 1;
                }
                break;
            }
            if options.attached.contains(letter) {
                break;
            }
            if options.elsewhere.contains(letter) {
                elsewhere = true;
                break 'options;
            }
            if options.digits.contains(letter) {
                let digits = rest.chars().take_while(|c| c.is_ascii_digit()).count();
                skip_to = at + letter.len_utf8() + digits;
            }
        }
        if code_next && let Some(next) = args.get(i) {
            code.push((next.text.as_str(), next));
            i += 1;
        }
    }
    if !code.is_empty() {
        return InlineCode::Code(code);
    }
    if elsewhere {
        return InlineCode::Elsewhere;
    }
    match args.get(i) {
        None => InlineCode::Stdin,
        Some(word) if word.text == "-" => InlineCode::Stdin,
        Some(_) => InlineCode::Elsewhere,
    }
}

// ── osascript 的脚本来源 ───────────────────────────────────────────────────────

/// osascript / osacompile 这次执行或编译的脚本从哪来。
struct ScriptSource<'w> {
    /// `-e` 的值（连写在选项后的是词的一部分）与它所在的词
    inline: Vec<(&'w str, &'w Word)>,
    /// 脚本文件参数（`-` 表示标准输入）
    files: &'w [Word],
}

/// 脚本从哪来：
/// - `osascript [-l 语言] [-i] [-s 标志] [-e 语句 … | 脚本文件 | -] [参数 …]`：有 `-e` 时其余参数都传给脚本；没有时第一个
///   非选项参数是脚本文件，其后的传给脚本；都没有时读标准输入；
/// - `osacompile [-l 语言] [-e 语句 …] [-o 输出] [-r 类型:id] [-t 类型] [-c 创建者] [-a 架构] [-i] [-d] [-x] [-s] [-u]
///   [文件 …]`：其余参数都是要编译的脚本文件。
fn script_source(args: &[Word], compile: bool) -> ScriptSource<'_> {
    // 带一个值的选项字母（值连写在后面，或是下一个词）
    let with_value = if compile { "aclort" } else { "ls" };
    let mut inline = Vec::new();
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
            let rest = &cluster[at + letter.len_utf8()..];
            if letter == 'e' {
                if !rest.is_empty() {
                    inline.push((rest, word));
                } else if let Some(value) = args.get(i) {
                    inline.push((value.text.as_str(), value));
                    i += 1;
                }
                break;
            }
            if with_value.contains(letter) {
                if rest.is_empty() {
                    i += 1;
                }
                break;
            }
        }
    }
    let rest = args.get(i..).unwrap_or_default();
    let files: &[Word] = if compile {
        rest
    } else if !inline.is_empty() || rest.is_empty() {
        &[]
    } else {
        &rest[..1]
    };
    ScriptSource { inline, files }
}

/// 一段命令从标准输入读到的代码：heredoc 与 `<<<` 的正文、`< 文件`、管道前一段的输出。段首直接读、没有任何来源时，标准
/// 输入是从外面继承来的（子 shell、命令组、内层脚本、工具给的输入），看不出。每段只往前找一次（记在 [`Trace`] 里）。
fn stdin_text(cx: Context, index: usize, changed: bool, depth: usize) -> Sources {
    let key = (index, changed);
    if let Some(sources) = cx.trace.stdin.borrow().get(&key) {
        return sources.clone();
    }
    let sources = if depth > MAX_DEPTH || !cx.trace.step() {
        Sources::unknown()
    } else {
        let simple = &cx.parsed.simples[index];
        match (&simple.input, simple.piped_from) {
            (Some(Input::File(word)), _) => Sources::script(locate(word, changed)),
            (Some(Input::Inline { text, expansions }), _) => {
                let mut sources = expansion_sources(cx, expansions, changed, depth);
                sources.bodies.push(text.clone());
                sources
            }
            (Some(Input::Unknown), _) | (None, None) => Sources::unknown(),
            (None, Some(previous)) => producer_text(cx, previous, changed, depth + 1),
        }
    };
    cx.trace.stdin.borrow_mut().insert(key, sources.clone());
    sources
}

/// 管道里前一段输出的代码：`echo` / `printf` 的参数写在命令里（参数里的展开另看来源）；`cat 文件…` 是那些文件；其他程序
/// 看不出。
fn producer_text(cx: Context, index: usize, changed: bool, depth: usize) -> Sources {
    let simple = &cx.parsed.simples[index];
    let resolved = resolved(&simple.words);
    let main = match &resolved.invocations[..] {
        [main] if !simple.group && !resolved.hidden && resolved.scripts.is_empty() => main,
        _ => return Sources::unknown(),
    };
    let args = main.args;
    match main.name.as_str() {
        "echo" => {
            let options = args
                .iter()
                .take_while(|word| {
                    word.text.len() > 1
                        && word.text.starts_with('-')
                        && word.text[1..].chars().all(|c| matches!(c, 'n' | 'e' | 'E'))
                })
                .count();
            let printed = &args[options..];
            let mut sources = words_sources(cx, printed, changed, depth);
            sources.bodies.push(joined(printed));
            sources
        }
        // printf 的格式本身可能就是代码，其余参数常是一行一条
        "printf" => {
            let mut sources = words_sources(cx, args, changed, depth);
            if let Some((format, rest)) = args.split_first() {
                let lines: Vec<&str> = rest.iter().map(|word| word.text.as_str()).collect();
                sources.bodies.push(format.text.clone());
                sources.bodies.push(lines.join("\n"));
            }
            sources
        }
        "cat" => cat_sources(cx, index, args, changed, depth),
        _ => Sources::unknown(),
    }
}

/// `cat` 输出的文件；cat 的选项都不带值，没有文件参数或是 `-` 时读它自己的标准输入。有好几个 `-` 时只有第一个读到标准
/// 输入的内容，之后的读到的已是结尾。
fn cat_sources(cx: Context, index: usize, args: &[Word], changed: bool, depth: usize) -> Sources {
    let files: Vec<&Word> = args
        .iter()
        .filter(|word| !(word.text.len() > 1 && word.text.starts_with('-')))
        .collect();
    if files.is_empty() {
        return stdin_text(cx, index, changed, depth);
    }
    let mut sources = Sources::default();
    let mut stdin_read = false;
    for word in files {
        if word.text != "-" {
            sources.origins.push(Origin::Script(locate(word, changed)));
        } else if !stdin_read {
            stdin_read = true;
            sources.extend(stdin_text(cx, index, changed, depth));
        }
    }
    sources
}

/// 几个词里的命令替换与变量。
fn words_sources(cx: Context, words: &[Word], changed: bool, depth: usize) -> Sources {
    let mut sources = Sources::default();
    for word in words {
        sources.extend(expansion_sources(cx, &word.expansions, changed, depth));
    }
    sources
}

/// 一段文字里执行时才展开的部分从哪来：命令替换见 [`substitution_sources`]；变量留到 [`Findings::settle`] 按赋值展开；
/// 位置参数在最外层的命令里是空的，在内层脚本里来自外层的参数，看不出；跟不进去的（间接引用、数组赋值、嵌套太深）看不出。
fn expansion_sources(cx: Context, expansions: &Expansions, changed: bool, depth: usize) -> Sources {
    let mut sources = Sources::default();
    if expansions.unknown {
        sources.extend(Sources::unknown());
    }
    for &scope in &expansions.substitutions {
        sources.extend(substitution_sources(cx, scope, changed, depth + 1));
    }
    for name in &expansions.variables {
        if name.starts_with(|c: char| c.is_ascii_digit() || c == '@' || c == '*') {
            if cx.inner {
                sources.extend(Sources::unknown());
            }
        } else {
            sources.origins.push(Origin::Variable(name.clone()));
        }
    }
    sources
}

/// 一个命令替换输出的东西从哪来：内层只有一条命令时，`cat 文件…` 是那些文件，echo / printf 与只输出短文本的命令看参数里
/// 的展开（echo / printf 的参数也算正文）；其他程序（下载、读入、管道、多条命令等）看不出。
fn substitution_sources(cx: Context, scope: usize, changed: bool, depth: usize) -> Sources {
    if depth > MAX_DEPTH || !cx.trace.step() {
        return Sources::unknown();
    }
    let parsed = cx.parsed;
    let mut simples = parsed.scopes[scope]
        .iter()
        .map(|&index| (index, &parsed.simples[index]))
        .filter(|(_, simple)| !simple.is_empty());
    let (Some((index, simple)), None) = (simples.next(), simples.next()) else {
        return Sources::unknown();
    };
    let resolved = resolved(&simple.words);
    let main = match &resolved.invocations[..] {
        [main] if !simple.group && !resolved.hidden && resolved.scripts.is_empty() => main,
        _ => return Sources::unknown(),
    };
    let args = main.args;
    match main.name.as_str() {
        "cat" => cat_sources(cx, index, args, changed, depth),
        "echo" | "printf" => {
            let mut sources = words_sources(cx, args, changed, depth);
            sources.bodies.push(joined(args));
            sources
        }
        name if SHORT_OUTPUT.contains(&name) => words_sources(cx, args, changed, depth),
        _ => Sources::unknown(),
    }
}

/// 命令里写的脚本路径。看不出的情形：含变量等展开（含 `$HOME`）或通配；带引号的 `~`（不展开）与 `~用户`；`/dev/` 下的文件
/// 描述符与设备（读到的不是按路径找得到的那个文件）；同一作用域里换过目录之后的相对路径（跟着 `cd` 推算容易与真正执行时
/// 对不上：管道里的 cd 不生效，前一条失败时 cd 不执行）。本条命令给 HOME 赋过值时的 `~` 在 [`Findings::settle`] 里改判。
fn locate(word: &Word, changed: bool) -> ExternalScript {
    if word.opaque || word.pattern {
        return ExternalScript::Unknown;
    }
    let path = &word.text;
    if let Some(rest) = path.strip_prefix('~') {
        let home = word.tilde && (rest.is_empty() || rest.starts_with('/'));
        return if home {
            ExternalScript::File(path.clone())
        } else {
            ExternalScript::Unknown
        };
    }
    if path.starts_with('/') {
        let device = path
            .split('/')
            .find(|segment| !segment.is_empty() && *segment != ".")
            == Some("dev");
        return if device {
            ExternalScript::Unknown
        } else {
            ExternalScript::File(path.clone())
        };
    }
    if changed {
        ExternalScript::Unknown
    } else {
        ExternalScript::File(path.clone())
    }
}

// ── 粗解析 ─────────────────────────────────────────────────────────────────────

/// 子 shell、命令替换嵌套的层数上限：超过后不再进入内层，里面的内容按外层的词接着解析，并记为嵌套超限（防止故意构造的
/// 深层嵌套耗尽栈）。
const MAX_NESTING: usize = 64;

/// 一段文字里执行时才展开的部分。
#[derive(Debug, Clone, Default)]
struct Expansions {
    /// 命令替换：解析出的内层作用域
    substitutions: Vec<usize>,
    /// 引用的变量名（位置参数是数字、`@`、`*`）
    variables: Vec<String>,
    /// 有跟不进去的展开：间接引用 `${!名}`、数组赋值 `名=(…)` 的元素、嵌套太深没有解析的命令替换
    unknown: bool,
}

impl Expansions {
    fn absorb(&mut self, other: Expansions) {
        self.substitutions.extend(other.substitutions);
        self.variables.extend(other.variables);
        self.unknown |= other.unknown;
    }
}

/// 一个词：去掉引号与转义后的文本。
#[derive(Debug, Clone, Default)]
struct Word {
    /// 去掉引号与转义后的文本；变量原样留着，命令替换不留
    text: String,
    /// 含变量、命令替换等执行时才知道的展开
    opaque: bool,
    /// 有引号或转义（heredoc 的结束标记带了它们时正文不展开）
    quoted: bool,
    /// 有不加引号的通配符（`*`、`?`、`[`）或花括号展开
    pattern: bool,
    /// 以不加引号的 `~` 开头，到第一个 `/` 之前都没有引号：执行时按主目录展开
    tilde: bool,
    /// 还在开头的 `~` 之后、第一个不加引号的 `/` 之前
    tilde_open: bool,
    expansions: Expansions,
}

impl Word {
    /// 接下来的一段带引号或转义。
    fn quote(&mut self) {
        self.quoted = true;
        // `~` 之后、第一个 `/` 之前出现引号时不按主目录展开。只看标记，不在每段引号处重新扫一遍词
        if self.tilde_open {
            self.tilde = false;
            self.tilde_open = false;
        }
    }

    /// 还什么都没读到（`~` 只有在词首才展开）。
    fn is_blank(&self) -> bool {
        self.text.is_empty() && !self.quoted && !self.opaque
    }
}

/// 一段命令的标准输入。
#[derive(Debug, Clone)]
enum Input {
    /// `< 文件`
    File(Word),
    /// heredoc 或 `<<<`：内容写在命令里，`expansions` 是其中执行时才展开的部分
    Inline {
        text: String,
        expansions: Expansions,
    },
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
    /// 结束标记没有引号：正文里的命令替换与变量会展开
    expands: bool,
    /// 是标准输入的重定向（不是 `3<<EOF` 这类）
    stdin: bool,
}

/// 命令文本的粗解析：词、操作符、引号、转义、续行、命令替换、子 shell、重定向与 heredoc。
struct Parser<'a> {
    chars: &'a [char],
    pos: usize,
    /// 解析不超过这里（heredoc 正文里的命令替换不越过正文）
    limit: usize,
    /// 转义字符：bash 是 `\`，PowerShell 是反引号（那里反引号不是命令替换）
    escape: char,
    nesting: usize,
    /// 嵌套超过上限、有内层没有进去
    overflow: bool,
    simples: Vec<Simple>,
    /// 每个作用域的上一层
    parents: Vec<Option<usize>>,
    /// 每个作用域里的命令段（解析完后按 `simples` 建）
    scopes: Vec<Vec<usize>>,
    /// 去掉引号与转义后的词与 heredoc 正文
    texts: Vec<String>,
    /// 往前看 `((` 是不是算术时还能看的字符数：用完后一律不当算术（按子 shell、命令替换解析，只会多切出命令），整段解析
    /// 仍是线性的
    lookahead: usize,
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
            overflow: false,
            simples: Vec::new(),
            parents: vec![None],
            scopes: Vec::new(),
            texts: Vec::new(),
            lookahead: chars.len().saturating_mul(2).saturating_add(1024),
        };
        parser.list(0, End::Text);
        let mut scopes = vec![Vec::new(); parser.parents.len()];
        for (index, simple) in parser.simples.iter().enumerate() {
            scopes[simple.scope].push(index);
        }
        parser.scopes = scopes;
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

    /// 进入一层子 shell 或命令替换（`pos` 已在开头符号之后），返回内层的作用域。嵌套太深时不进入，内容留给外层接着解析。
    fn nested(&mut self, scope: usize, end: End) -> Option<usize> {
        if self.nesting >= MAX_NESTING {
            self.overflow = true;
            return None;
        }
        self.parents.push(Some(scope));
        let inner = self.parents.len() - 1;
        self.nesting += 1;
        self.list(inner, end);
        self.nesting -= 1;
        Some(inner)
    }

    /// 进入一层命令替换，把它的作用域记进 `expansions`；进不去时记为没有解析。
    fn substitution(&mut self, expansions: &mut Expansions, scope: usize, end: End) {
        match self.nested(scope, end) {
            Some(inner) => expansions.substitutions.push(inner),
            None => expansions.unknown = true,
        }
    }

    /// 解析一串命令，直到 `end`（结束符一并读掉）。
    fn list(&mut self, scope: usize, end: End) {
        let mut current = self.begin(scope, None);
        let mut heredocs: Vec<Heredoc> = Vec::new();
        // 这一串里读过 `case … in`、还没读到 `esac` 的 case 个数
        let mut cases = 0usize;
        while let Some(c) = self.peek(0) {
            match c {
                // 续行：行末的转义字符连同换行一起去掉，等于空白
                c if c == self.escape && self.peek(1) == Some('\n') => self.advance(2),
                ' ' | '\t' | '\r' => self.pos += 1,
                '\n' => {
                    self.pos += 1;
                    self.read_heredocs(&mut heredocs);
                    current = self.next(current, scope, false);
                }
                // `;;`、`;&`、`;;&` 是 case 分支的结尾，之后又是模式
                ';' => {
                    self.pos += 1;
                    let branch_end = matches!(self.peek(0), Some(';' | '&'));
                    while matches!(self.peek(0), Some(';' | '&')) {
                        self.pos += 1;
                    }
                    current = self.next(current, scope, false);
                    if branch_end && cases > 0 && self.case_patterns(scope, end, &mut heredocs) {
                        cases -= 1;
                    }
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
                    // `((…))` 是算术命令（`if ((n > 1))`、`for ((i = 0; …))`），不是两层子 shell
                    if self.peek(1) == Some('(') {
                        let start = self.pos + 2;
                        if let Some(close) = self.arithmetic_end(start) {
                            if !self.simples[current].is_empty() {
                                current = self.next(current, scope, false);
                            }
                            self.arithmetic(start, close, scope);
                            continue;
                        }
                    }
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
                    let mut word = self.word(scope, end);
                    if word.is_blank() {
                        continue;
                    }
                    // 数组赋值 `名=(…)`：括号里是元素，不是子 shell
                    if self.peek(0) == Some('(')
                        && word.text.ends_with('=')
                        && assignment(&word.text).is_some()
                    {
                        self.array(&mut word, scope);
                    }
                    let words = &mut self.simples[current].words;
                    // 命令位置上的 `esac` 结束最近的 case
                    if cases > 0 && words.is_empty() && !word.quoted && word.text == "esac" {
                        cases -= 1;
                    }
                    words.push(word);
                    // `case 词 in` 之后到 `)` 是模式，不是命令
                    if opens_case(&self.simples[current].words) {
                        current = self.next(current, scope, false);
                        if !self.case_patterns(scope, end, &mut heredocs) {
                            cases += 1;
                        }
                    }
                }
            }
        }
    }

    /// case 的模式（`pos` 在 `in` 或分支结尾 `;;` 之后）：读掉开头可有的 `(`、各个模式与 `|`，到 `)` 为止。模式不是命令，
    /// 里面的命令替换照常解析。遇到 `esac` 时读掉它并返回 true；遇到不是模式的字符（`;`、`&`、`<` 等）时停下，交回外层。
    fn case_patterns(&mut self, scope: usize, end: End, heredocs: &mut Vec<Heredoc>) -> bool {
        let mut first = true;
        while let Some(c) = self.peek(0) {
            match c {
                c if c == self.escape && self.peek(1) == Some('\n') => self.advance(2),
                ' ' | '\t' | '\r' => self.pos += 1,
                '\n' => {
                    self.pos += 1;
                    self.read_heredocs(heredocs);
                }
                '#' => {
                    while self.peek(0).is_some_and(|c| c != '\n') {
                        self.pos += 1;
                    }
                }
                '(' if first => {
                    self.pos += 1;
                    first = false;
                }
                '|' => {
                    self.pos += 1;
                    first = false;
                }
                ')' => {
                    self.pos += 1;
                    return false;
                }
                _ => {
                    let start = self.pos;
                    let word = self.word(scope, end);
                    if self.pos == start {
                        return false;
                    }
                    if first && !word.quoted && word.text == "esac" {
                        return true;
                    }
                    first = false;
                }
            }
        }
        false
    }

    /// `((` 之后（`start`）的算术是否在 `))` 处结束：返回结尾第一个 `)` 的位置。括号配不上（`((a) b)` 是两层子 shell）或往前
    /// 看的预算用完时为 None。
    fn arithmetic_end(&mut self, start: usize) -> Option<usize> {
        let mut depth = 0usize;
        let mut at = start;
        while at < self.limit {
            if self.lookahead == 0 {
                return None;
            }
            self.lookahead -= 1;
            match self.chars[at] {
                c if c == self.escape => at += 1,
                '(' => depth += 1,
                ')' if depth > 0 => depth -= 1,
                ')' => return (at + 1 < self.limit && self.chars[at + 1] == ')').then_some(at),
                _ => {}
            }
            at += 1;
        }
        None
    }

    /// 算术 `(( … ))` 的内容（`start..close`）：不是命令，只解析里面的命令替换（照常判；算术的结果只是数字，不当正文）。`pos`
    /// 移到结尾的 `))` 之后。
    fn arithmetic(&mut self, start: usize, close: usize, scope: usize) {
        if self.nesting >= MAX_NESTING {
            self.overflow = true;
        } else {
            self.nesting += 1;
            self.expansions(start, close, scope);
            self.nesting -= 1;
        }
        self.pos = (close + 2).min(self.limit);
    }

    /// 数组赋值 `名=(…)` 的元素（`pos` 在 `(` 上）：读成词，里面的命令替换照常解析；元素的值执行时才定，记为跟不进去。
    fn array(&mut self, word: &mut Word, scope: usize) {
        self.pos += 1;
        while let Some(c) = self.peek(0) {
            match c {
                ')' => {
                    self.pos += 1;
                    break;
                }
                c if c == self.escape && self.peek(1) == Some('\n') => self.advance(2),
                ' ' | '\t' | '\r' | '\n' => self.pos += 1,
                _ => {
                    let start = self.pos;
                    let element = self.word(scope, End::Paren);
                    word.expansions.absorb(element.expansions);
                    // `;`、`|` 这类不成词的字符：跳过，免得原地打转
                    if self.pos == start {
                        self.pos += 1;
                    }
                }
            }
        }
        word.expansions.unknown = true;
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
                    self.simples[current].input = Some(Input::Inline {
                        text: word.text,
                        expansions: word.expansions,
                    });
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
                    self.simples[current].input = Some(Input::Inline {
                        text: String::new(),
                        expansions: Expansions::default(),
                    });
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

    /// 重定向的目标：跳过空白（含续行）读一个词。
    fn target(&mut self, scope: usize, end: End) -> Word {
        loop {
            match self.peek(0) {
                Some(' ' | '\t') => self.pos += 1,
                Some(c) if c == self.escape && self.peek(1) == Some('\n') => self.advance(2),
                _ => break,
            }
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
            let expansions = if heredoc.expands {
                let scope = self.simples[heredoc.simple].scope;
                self.expansions(body_start, body_end, scope)
            } else {
                Expansions::default()
            };
            self.texts.push(body.clone());
            if heredoc.stdin {
                self.simples[heredoc.simple].input = Some(Input::Inline {
                    text: body,
                    expansions,
                });
            }
        }
    }

    /// 不加引号的 heredoc 正文里会展开的部分：命令替换（`$( )`、反引号）解析出里面的命令，不越过正文；变量记下名字。
    fn expansions(&mut self, start: usize, end: usize, scope: usize) -> Expansions {
        let (resume, limit) = (self.pos, self.limit);
        self.pos = start;
        self.limit = end;
        let mut expansions = Expansions::default();
        while let Some(c) = self.peek(0) {
            if c == self.escape {
                self.advance(2);
            } else if c == '$' {
                let mut word = Word::default();
                self.dollar(&mut word, scope, true);
                expansions.absorb(word.expansions);
            } else if c == '`' {
                self.pos += 1;
                self.substitution(&mut expansions, scope, End::Backtick);
            } else {
                self.pos += 1;
            }
        }
        self.pos = resume;
        self.limit = limit;
        expansions
    }

    /// 读一个词：相邻的引号段与普通段拼成一个词，遇到空白或操作符为止。
    fn word(&mut self, scope: usize, end: End) -> Word {
        let mut word = Word::default();
        // 读到过不加引号的 `{`，之后再有 `}` 就是花括号展开
        let mut open_brace = false;
        while let Some(c) = self.peek(0) {
            match c {
                ' ' | '\t' | '\r' | '\n' | ';' | '&' | '|' | '(' | ')' | '<' | '>' => break,
                c if c == self.escape => {
                    // 词中间的续行：两个字符都去掉，词照常接着读，不算引号
                    if self.peek(1) == Some('\n') {
                        self.advance(2);
                        continue;
                    }
                    word.quote();
                    if let Some(next) = self.peek(1) {
                        word.text.push(next);
                    }
                    self.advance(2);
                }
                '`' => {
                    if end == End::Backtick {
                        break;
                    }
                    self.pos += 1;
                    self.substitution(&mut word.expansions, scope, End::Backtick);
                    word.opaque = true;
                }
                '\'' => {
                    word.quote();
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
                    word.quote();
                    self.pos += 1;
                    self.double_quoted(&mut word, scope);
                }
                '$' => self.dollar(&mut word, scope, false),
                _ => {
                    if c == '~' && word.is_blank() {
                        word.tilde = true;
                        word.tilde_open = true;
                    }
                    match c {
                        '/' => word.tilde_open = false,
                        '*' | '?' | '[' => word.pattern = true,
                        '{' => open_brace = true,
                        '}' if open_brace => word.pattern = true,
                        _ => {}
                    }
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
                    self.substitution(&mut word.expansions, scope, End::Backtick);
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

    /// `$` 开头的展开（`pos` 在 `$` 上）：命令替换解析出里面的命令；变量原样留在文本里、记下名字并把词标为看不出；`$'…'`
    /// 按 ANSI-C 转义解码。
    fn dollar(&mut self, word: &mut Word, scope: usize, in_double: bool) {
        match self.peek(1) {
            // `$((…))` 是算术展开：结果是数字，只解析里面的命令替换；括号配不上时（`$((a) b)`）是命令替换里套子 shell
            Some('(') if self.peek(2) == Some('(') => {
                let start = self.pos + 3;
                match self.arithmetic_end(start) {
                    Some(close) => self.arithmetic(start, close, scope),
                    None => {
                        self.pos += 2;
                        self.substitution(&mut word.expansions, scope, End::Paren);
                    }
                }
                word.opaque = true;
            }
            Some('(') => {
                self.pos += 2;
                self.substitution(&mut word.expansions, scope, End::Paren);
                word.opaque = true;
            }
            Some('{') => {
                self.pos += 2;
                word.opaque = true;
                // 间接引用 `${!名}` 取的是另一个变量，执行时才知道是哪个
                if self.peek(0) == Some('!') {
                    word.expansions.unknown = true;
                }
                // 变量名在开头（`${#名}` 也按这个名字算）
                let mut offset = usize::from(matches!(self.peek(0), Some('!' | '#')));
                let mut name = String::new();
                while let Some(c) = self
                    .peek(offset)
                    .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '@' | '*'))
                {
                    name.push(c);
                    offset += 1;
                }
                if !name.is_empty() {
                    word.expansions.variables.push(name);
                }
                let mut depth = 1;
                while let Some(c) = self.peek(0) {
                    if c == self.escape {
                        self.advance(2);
                    } else if c == '$' && self.peek(1) == Some('(') {
                        self.pos += 2;
                        self.substitution(&mut word.expansions, scope, End::Paren);
                    } else if c == '`' {
                        self.pos += 1;
                        self.substitution(&mut word.expansions, scope, End::Backtick);
                    } else {
                        self.pos += 1;
                        if c == '{' {
                            depth += 1;
                        } else if c == '}' {
                            depth -= 1;
                            if depth == 0 {
                                break;
                            }
                        } else if c == '$' {
                            // `${A:-$B}` 里的变量
                            let mut inner = String::new();
                            while let Some(c) = self
                                .peek(0)
                                .filter(|c| c.is_ascii_alphanumeric() || *c == '_')
                            {
                                inner.push(c);
                                self.pos += 1;
                            }
                            if !inner.is_empty() {
                                word.expansions.variables.push(inner);
                            }
                        }
                    }
                }
            }
            Some('\'') if !in_double && self.escape == '\\' => {
                self.pos += 2;
                word.quote();
                self.ansi_c(word);
            }
            Some('"') if !in_double => {
                self.pos += 2;
                word.quote();
                self.double_quoted(word, scope);
            }
            Some(c) if c.is_ascii_alphanumeric() || c == '_' => {
                self.pos += 1;
                // 位置参数只有一位数字（`$10` 是 `$1` 后跟 0）
                let mut name = String::new();
                if c.is_ascii_digit() {
                    name.push(c);
                    self.pos += 1;
                } else {
                    while let Some(c) = self
                        .peek(0)
                        .filter(|c| c.is_ascii_alphanumeric() || *c == '_')
                    {
                        name.push(c);
                        self.pos += 1;
                    }
                }
                word.text.push('$');
                word.text.push_str(&name);
                word.expansions.variables.push(name);
                word.opaque = true;
            }
            Some(c) if "@*#?$!-".contains(c) => {
                word.text.push('$');
                word.text.push(c);
                self.pos += 2;
                word.opaque = true;
                if matches!(c, '@' | '*') {
                    word.expansions.variables.push(c.to_string());
                }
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
