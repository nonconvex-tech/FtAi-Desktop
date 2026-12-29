//! 终端 Tab 命令补全：支持 `bash`、`zsh`、`fish` 三种 Shell，并提供一键安装（`ftai completion install`）
//! 与毫秒级无副作用动态补全（`ftai __complete`）。
//!
//! 设计要点：
//! - 静态候选用 [`crate::help::COMMANDS`] 作为单一事实来源，命令与选项说明与 `--help` 永久同步；
//! - 动态候选（模型、来源、推理强度、已配对设备）只经 [`crate::host::find`] 连接已在跑的后台服务，
//!   绝不拉起服务，且总耗时严格限制在 150ms 内，超时或未运行时静默退回静态候选；
//! - `zsh` 使用 `_describe -V`、`fish` 使用 `value\tdescription`，按 Tab 直接显示中/英文说明。

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::time::Duration;

use anyhow::Context as _;

use crate::flow::{self, PAIRING_NONE, PAIRING_REQUIRED, remote};
use crate::help::{self, CommandHelp, OptionHelp};
use crate::host::{self, Client, Launched};
use crate::messages::{Lang, Text};
use crate::models;
use crate::style::Tone;

const DIR_MARKER: &str = "__FTAI_DIR__";
const FILE_MARKER: &str = "__FTAI_FILE__";
/// 动态补全的硬超时上限：避免网络或 IPC 抖动拖慢用户按 Tab 的手感。
const DYNAMIC_TIMEOUT: Duration = Duration::from_millis(150);

const BLOCK_START: &str = "# >>> ftai completion >>>";
const BLOCK_END: &str = "# <<< ftai completion <<<";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Shell {
    Bash,
    Zsh,
    Fish,
}

impl Shell {
    pub fn parse(value: &str) -> Option<Shell> {
        match value.trim().to_ascii_lowercase().as_str() {
            "bash" => Some(Shell::Bash),
            "zsh" => Some(Shell::Zsh),
            "fish" => Some(Shell::Fish),
            _ => None,
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Shell::Bash => "bash",
            Shell::Zsh => "zsh",
            Shell::Fish => "fish",
        }
    }

    /// 从 `$SHELL` 环境变量推断当前 Shell。
    pub fn detect() -> Option<Shell> {
        let raw = std::env::var("SHELL").ok()?;
        let bin = Path::new(&raw).file_name()?.to_str()?;
        Shell::parse(bin)
    }
}

#[derive(Debug)]
pub enum CompletionArgs {
    Script(Shell),
    Install { shell: Option<Shell> },
    Uninstall { shell: Option<Shell> },
}

/// 供 `ftai doctor` 检查当前终端是否已安装补全。
pub enum InstallCheck {
    Installed(Shell),
    NotInstalled(Shell),
    UnknownShell,
}

/// 生成给对应 Shell eval / 加载的补全脚本。
pub fn script(shell: Shell) -> String {
    match shell {
        Shell::Bash => format!(
            r#"_ftai_completions() {{
    local cur="${{COMP_WORDS[COMP_CWORD]}}"
    local line mode=""
    local -a candidates=()
    while IFS= read -r line; do
        case "$line" in
            {DIR_MARKER}) mode="dir" ;;
            {FILE_MARKER}) mode="file" ;;
            "") ;;
            *) candidates+=("${{line%%$'\t'*}}") ;;
        esac
    done < <(ftai __complete bash "$COMP_CWORD" -- "${{COMP_WORDS[@]}}" 2>/dev/null)
    if [[ "$mode" == "dir" ]]; then
        compopt -o filenames 2>/dev/null
        local IFS=$'\n'
        COMPREPLY=($(compgen -d -- "$cur"))
        return
    fi
    if [[ "$mode" == "file" ]]; then
        compopt -o filenames 2>/dev/null
        local IFS=$'\n'
        COMPREPLY=($(compgen -f -- "$cur"))
        return
    fi
    if (( ${{#candidates[@]}} > 0 )); then
        local IFS=$'\n'
        COMPREPLY=($(compgen -W "$(printf '%s\n' "${{candidates[@]}}")" -- "$cur"))
    fi
}}
complete -F _ftai_completions ftai"#
        ),
        Shell::Zsh => format!(
            r#"_ftai_completions() {{
    local -a items=()
    local line val desc mode=""
    local cword=$((CURRENT - 1))
    while IFS= read -r line; do
        case "$line" in
            {DIR_MARKER}) mode="dir" ;;
            {FILE_MARKER}) mode="file" ;;
            "") ;;
            *$'\t'*)
                val="${{line%%$'\t'*}}"
                desc="${{line#*$'\t'}}"
                val="${{val//:/\\:}}"
                items+=("${{val}}:${{desc}}")
                ;;
            *)
                items+=("${{line//:/\\:}}")
                ;;
        esac
    done < <(ftai __complete zsh "$cword" -- "${{words[@]}}" 2>/dev/null)
    if [[ "$mode" == "dir" ]]; then
        _files -/
        return
    fi
    if [[ "$mode" == "file" ]]; then
        _files
        return
    fi
    if (( ${{#items[@]}} > 0 )); then
        _describe -V 'ftai' items
    fi
}}
if (( $+functions[compdef] )); then
    compdef _ftai_completions ftai
fi"#
        ),
        Shell::Fish => format!(
            r#"function __ftai_complete
    set -l tokens (commandline -opc)
    set -l cur (commandline -ct)
    set -l cword (count $tokens)
    set -l lines (ftai __complete fish $cword -- $tokens $cur 2>/dev/null)
    for line in $lines
        if test "$line" = "{DIR_MARKER}"
            __fish_complete_directories "$cur"
            return
        else if test "$line" = "{FILE_MARKER}"
            __fish_complete_path "$cur"
            return
        else if test -n "$line"
            printf '%s\n' "$line"
        end
    end
end
complete -c ftai -f -a '(__ftai_complete)'"#
        ),
    }
}

/// 一条补全候选（值 + 可选说明）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Candidate {
    pub value: String,
    pub description: Option<String>,
}

impl Candidate {
    fn plain(value: impl Into<String>) -> Candidate {
        Candidate {
            value: value.into(),
            description: None,
        }
    }

    fn with_desc(value: impl Into<String>, desc: impl Into<String>) -> Candidate {
        Candidate {
            value: value.into(),
            description: Some(desc.into()),
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum CompletionOutput {
    Dir,
    File,
    Items(Vec<Candidate>),
}

/// `ftai __complete <shell> <cword> -- <words...>` 执行入口。
pub async fn run_dynamic(lang: Lang, shell: Shell, cword: usize, words: &[String]) -> ExitCode {
    let output = compute(lang, cword, words, true).await;
    match output {
        CompletionOutput::Dir => say!("{DIR_MARKER}"),
        CompletionOutput::File => say!("{FILE_MARKER}"),
        CompletionOutput::Items(items) => {
            for item in items {
                match (shell, &item.description) {
                    (Shell::Zsh | Shell::Fish, Some(desc)) if !desc.is_empty() => {
                        let clean = desc.replace(['\t', '\r', '\n'], " ");
                        say!("{}\t{clean}", item.value);
                    }
                    _ => say!("{}", item.value),
                }
            }
        }
    }
    ExitCode::SUCCESS
}

/// 计算指定光标位置处的补全结果。`allow_host` 为 false 时只计算纯静态/本地目录候选（供测试使用）。
pub async fn compute(
    lang: Lang,
    cword: usize,
    raw_words: &[String],
    allow_host: bool,
) -> CompletionOutput {
    // raw_words[0] 通常是程序名 "ftai"，截取到光标位置 cword（含正在输入的当前词）
    let after_bin: Vec<&str> = if raw_words.is_empty() {
        Vec::new()
    } else {
        raw_words[1..].iter().map(String::as_str).collect()
    };
    let cursor = cword.saturating_sub(1);
    let cur = after_bin.get(cursor).copied().unwrap_or("");
    let before = &after_bin[..cursor.min(after_bin.len())];

    // 上一个词是 `--lang`：在任意位置补语言
    if before.last().copied() == Some("--lang") {
        return filter_prefix(cur, language_candidates(lang));
    }

    // 剥离全局 `--lang <值>` 与 `--lang=<值>`，并同步用于本次补全说明的语言
    let mut lang = lang;
    let mut cleaned: Vec<&str> = Vec::with_capacity(before.len());
    let mut idx = 0;
    while idx < before.len() {
        if before[idx] == "--lang" {
            if let Some(v) = before.get(idx + 1).and_then(|v| Lang::parse(v)) {
                lang = v;
            }
            idx += 2;
            continue;
        }
        if let Some(v) = before[idx].strip_prefix("--lang=") {
            if let Some(parsed) = Lang::parse(v) {
                lang = parsed;
            }
            idx += 1;
            continue;
        }
        cleaned.push(before[idx]);
        idx += 1;
    }

    // 尚未输入顶层命令
    if cleaned.is_empty() {
        if cur.starts_with('-') {
            return filter_prefix(cur, global_flag_candidates(lang));
        }
        return filter_prefix(cur, top_level_command_candidates(lang));
    }

    let first = cleaned[0];
    let rest = &cleaned[1..];

    // `ftai help [命令] [子命令]`
    if first == "help" {
        return match rest {
            [] => filter_prefix(cur, top_level_command_candidates(lang)),
            [cmd] => match help::find_command(cmd) {
                Some(meta) => filter_prefix(cur, subcommand_candidates(meta, lang)),
                None => CompletionOutput::Items(Vec::new()),
            },
            _ => CompletionOutput::Items(Vec::new()),
        };
    }

    let Some(cmd) = help::find_command(first) else {
        return CompletionOutput::Items(Vec::new());
    };

    // 如果已经过了 `--`，停止补 ftai 自身选项
    if rest.contains(&"--") {
        return CompletionOutput::Items(Vec::new());
    }

    // 上一个词是需要值的选项
    if let Some(&prev) = rest.last() {
        if let Some(out) = complete_option_value(cmd, rest, prev, cur, lang, allow_host).await {
            return out;
        }
    }

    // 二级子命令和说明统一从帮助元数据读取。
    if !cmd.subcommands.is_empty() {
        let active_sub = rest
            .iter()
            .copied()
            .find_map(|w| help::find_subcommand(cmd, w));

        match active_sub {
            None => {
                if cur.starts_with('-') {
                    return filter_prefix(cur, option_candidates(cmd.options, rest, lang));
                }
                return filter_prefix(cur, subcommand_candidates(cmd, lang));
            }
            Some(sub) => {
                if cur.starts_with('-') {
                    let mut opts: Vec<&OptionHelp> = cmd.options.iter().collect();
                    opts.extend(sub.options.iter());
                    return filter_prefix(cur, option_refs_candidates(&opts, rest, lang));
                }
                // 特殊位置参数补全
                if cmd.name == "remote" && sub.name == "qr" {
                    return CompletionOutput::File;
                }
                if cmd.name == "remote" && sub.name == "revoke" {
                    if allow_host {
                        let devices = fetch_paired_devices().await;
                        return filter_prefix(cur, devices);
                    }
                    return CompletionOutput::Items(Vec::new());
                }
                if cmd.name == "plugin" && sub.name == "add" {
                    if cur.starts_with(['.', '/', '~']) {
                        return CompletionOutput::File;
                    }
                }
                return CompletionOutput::Items(Vec::new());
            }
        }
    }

    // 无二级子命令的顶层命令
    if cur.starts_with('-') {
        return filter_prefix(cur, option_candidates(cmd.options, rest, lang));
    }
    if cmd.name == "language" && rest.is_empty() {
        return filter_prefix(cur, language_candidates(lang));
    }

    CompletionOutput::Items(Vec::new())
}

/// 当上一个词是选项名时，按语义补全它的值。返回 `None` 表示上一个词不是需要值的选项。
async fn complete_option_value(
    cmd: &CommandHelp,
    rest: &[&str],
    prev: &str,
    cur: &str,
    lang: Lang,
    allow_host: bool,
) -> Option<CompletionOutput> {
    match prev {
        "-C" | "--cwd" => Some(CompletionOutput::Dir),
        "--preset" => Some(filter_prefix(cur, preset_candidates(lang))),
        "--pairing" => Some(filter_prefix(cur, pairing_candidates(lang))),
        "--shell" => Some(filter_prefix(
            cur,
            vec![
                Candidate::with_desc("bash", "Bash"),
                Candidate::with_desc("zsh", "Zsh"),
                Candidate::with_desc("fish", "Fish"),
            ],
        )),
        "--profile" => Some(filter_prefix(cur, local_profiles())),
        "-p" | "--provider" if cmd.name == "run" => {
            if !allow_host {
                return Some(CompletionOutput::Items(Vec::new()));
            }
            let items = fetch_provider_candidates().await;
            Some(filter_prefix(cur, items))
        }
        "-m" | "--model" if cmd.name == "run" => {
            if !allow_host {
                return Some(CompletionOutput::Items(Vec::new()));
            }
            let provider_filter = find_option_value(rest, &["-p", "--provider"]);
            let items = fetch_model_candidates(provider_filter).await;
            Some(filter_prefix(cur, items))
        }
        "--reasoning" if cmd.name == "run" => {
            let items = if allow_host {
                let model_filter = find_option_value(rest, &["-m", "--model"]);
                fetch_reasoning_candidates(model_filter).await
            } else {
                default_reasoning_candidates(lang)
            };
            Some(filter_prefix(cur, items))
        }
        _ => {
            // 如果 prev 是其他需要值的选项（例如 --join / --timeout / --session），不补子命令
            let takes_value = cmd
                .options
                .iter()
                .chain(cmd.subcommands.iter().flat_map(|s| s.options.iter()))
                .any(|o| o.takes_value && (o.long == prev || o.short == Some(prev)));
            if takes_value {
                Some(CompletionOutput::Items(Vec::new()))
            } else {
                None
            }
        }
    }
}

fn find_option_value<'a>(words: &[&'a str], names: &[&str]) -> Option<&'a str> {
    let mut iter = words.iter().copied();
    while let Some(w) = iter.next() {
        if names.contains(&w) {
            return iter.next();
        }
        for name in names {
            if let Some(rest) = w.strip_prefix(name).and_then(|s| s.strip_prefix('=')) {
                return Some(rest);
            }
        }
    }
    None
}

fn filter_prefix(cur: &str, items: Vec<Candidate>) -> CompletionOutput {
    let filtered = items
        .into_iter()
        .filter(|c| c.value.starts_with(cur))
        .collect();
    CompletionOutput::Items(filtered)
}

fn top_level_command_candidates(lang: Lang) -> Vec<Candidate> {
    let mut items: Vec<Candidate> = help::COMMANDS
        .iter()
        .filter(|c| !c.hidden)
        .map(|c| Candidate::with_desc(c.name, pick(lang, c.summary)))
        .collect();
    items.push(Candidate::with_desc(
        "help",
        match lang {
            Lang::Zh => "查看命令帮助与示例",
            Lang::En => "Show help and examples",
        },
    ));
    items
}

fn subcommand_candidates(cmd: &CommandHelp, lang: Lang) -> Vec<Candidate> {
    cmd.subcommands
        .iter()
        .map(|s| Candidate::with_desc(s.name, pick(lang, s.summary)))
        .collect()
}

fn global_flag_candidates(lang: Lang) -> Vec<Candidate> {
    match lang {
        Lang::Zh => vec![
            Candidate::with_desc("--help", "查看帮助"),
            Candidate::with_desc("--help-all", "查看全部命令（含高级/集成命令）"),
            Candidate::with_desc("--version", "显示版本号"),
            Candidate::with_desc("--lang", "临时指定本次输出语言（zh / en）"),
        ],
        Lang::En => vec![
            Candidate::with_desc("--help", "Show help"),
            Candidate::with_desc("--help-all", "Show all commands including advanced ones"),
            Candidate::with_desc("--version", "Show version"),
            Candidate::with_desc("--lang", "Override output language (zh / en)"),
        ],
    }
}

fn option_candidates(opts: &[OptionHelp], used: &[&str], lang: Lang) -> Vec<Candidate> {
    let refs: Vec<&OptionHelp> = opts.iter().collect();
    option_refs_candidates(&refs, used, lang)
}

fn option_refs_candidates(opts: &[&OptionHelp], used: &[&str], lang: Lang) -> Vec<Candidate> {
    let used_set: HashSet<&str> = used
        .iter()
        .copied()
        .map(|w| w.split_once('=').map_or(w, |(k, _)| k))
        .collect();
    let mut items = Vec::new();
    for opt in opts {
        if used_set.contains(opt.long) || opt.short.is_some_and(|s| used_set.contains(s)) {
            continue;
        }
        let desc = pick(lang, opt.about)
            .lines()
            .next()
            .unwrap_or_default()
            .to_owned();
        items.push(Candidate::with_desc(opt.long, desc));
    }
    items.push(Candidate::with_desc(
        "--help",
        match lang {
            Lang::Zh => "查看帮助",
            Lang::En => "Show help",
        },
    ));
    items.push(Candidate::with_desc(
        "--lang",
        match lang {
            Lang::Zh => "临时指定语言（zh / en）",
            Lang::En => "Override language (zh / en)",
        },
    ));
    items
}

fn language_candidates(lang: Lang) -> Vec<Candidate> {
    match lang {
        Lang::Zh => vec![
            Candidate::with_desc("zh", "简体中文"),
            Candidate::with_desc("en", "English"),
            Candidate::with_desc("zh-CN", "简体中文（完整写法）"),
            Candidate::with_desc("en-US", "English（完整写法）"),
        ],
        Lang::En => vec![
            Candidate::with_desc("en", "English"),
            Candidate::with_desc("zh", "Simplified Chinese"),
            Candidate::with_desc("en-US", "English (full code)"),
            Candidate::with_desc("zh-CN", "Simplified Chinese (full code)"),
        ],
    }
}

fn preset_candidates(lang: Lang) -> Vec<Candidate> {
    match lang {
        Lang::Zh => vec![
            Candidate::with_desc("read-only", "只读权限（不可修改文件）"),
            Candidate::with_desc("workspace-write", "工作目录读写（默认）"),
            Candidate::with_desc("danger-full-access", "完全访问权限（免沙箱限制）"),
        ],
        Lang::En => vec![
            Candidate::with_desc("read-only", "Read-only access"),
            Candidate::with_desc("workspace-write", "Read/write inside workspace (default)"),
            Candidate::with_desc("danger-full-access", "Full unrestricted access"),
        ],
    }
}

fn pairing_candidates(lang: Lang) -> Vec<Candidate> {
    match lang {
        Lang::Zh => vec![
            Candidate::with_desc(PAIRING_REQUIRED, "新设备需输入 6 位验证码确认（推荐）"),
            Candidate::with_desc(PAIRING_NONE, "同账号设备直接连接，免配对确认"),
        ],
        Lang::En => vec![
            Candidate::with_desc(
                PAIRING_REQUIRED,
                "Require 6-digit code confirmation (recommended)",
            ),
            Candidate::with_desc(PAIRING_NONE, "Same-account devices connect without pairing"),
        ],
    }
}

fn default_reasoning_candidates(lang: Lang) -> Vec<Candidate> {
    match lang {
        Lang::Zh => vec![
            Candidate::with_desc("low", "低推理强度（更快）"),
            Candidate::with_desc("medium", "中等推理强度"),
            Candidate::with_desc("high", "高推理强度（更深入）"),
        ],
        Lang::En => vec![
            Candidate::with_desc("low", "Low effort (faster)"),
            Candidate::with_desc("medium", "Medium effort"),
            Candidate::with_desc("high", "High effort (deeper)"),
        ],
    }
}

/// 扫描本地数据目录里的 profiles 目录（纯读文件系统，不连后台服务）。
fn local_profiles() -> Vec<Candidate> {
    let home = match std::env::var_os("FTAI_HOST_HOME").filter(|v| !v.is_empty()) {
        Some(v) => PathBuf::from(v),
        None => match std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")) {
            Some(h) => PathBuf::from(h).join(".ftai").join("harness"),
            None => return Vec::new(),
        },
    };
    let Ok(entries) = std::fs::read_dir(home.join("profiles")) else {
        return Vec::new();
    };
    let mut names: Vec<String> = entries
        .flatten()
        .filter(|e| e.path().is_dir())
        .filter_map(|e| e.file_name().into_string().ok())
        .collect();
    names.sort();
    names.into_iter().map(Candidate::plain).collect()
}

/// 仅连已在运行的宿主（绝不拉起），超时 150ms 即放弃。
async fn connect_if_running_fast() -> Option<Client> {
    let fut = async {
        match host::find().await.ok()?? {
            Launched::Ready(ep) => Client::connect(&ep).await.ok(),
            Launched::Occupied(_) => None,
        }
    };
    tokio::time::timeout(DYNAMIC_TIMEOUT, fut)
        .await
        .ok()
        .flatten()
}

async fn fetch_provider_candidates() -> Vec<Candidate> {
    let Some(client) = connect_if_running_fast().await else {
        return Vec::new();
    };
    let Ok(Ok(cat)) = tokio::time::timeout(DYNAMIC_TIMEOUT, models::fetch_now(&client)).await
    else {
        return Vec::new();
    };
    cat.providers
        .into_iter()
        .map(|p| Candidate::with_desc(p.name, p.display_name))
        .collect()
}

async fn fetch_model_candidates(provider_filter: Option<&str>) -> Vec<Candidate> {
    let Some(client) = connect_if_running_fast().await else {
        return Vec::new();
    };
    let Ok(Ok(cat)) = tokio::time::timeout(DYNAMIC_TIMEOUT, models::fetch_now(&client)).await
    else {
        return Vec::new();
    };
    let mut seen = HashSet::new();
    let mut items = Vec::new();
    for provider in cat.providers {
        if let Some(want) = provider_filter
            && provider.name != want
        {
            continue;
        }
        for model in provider.models {
            if seen.insert(model.id.clone()) {
                items.push(Candidate::with_desc(
                    model.id,
                    format!("{} ({})", model.name, provider.display_name),
                ));
            }
        }
    }
    items
}

async fn fetch_reasoning_candidates(model_filter: Option<&str>) -> Vec<Candidate> {
    let Some(client) = connect_if_running_fast().await else {
        return default_reasoning_candidates(Lang::En);
    };
    let Ok(Ok(cat)) = tokio::time::timeout(DYNAMIC_TIMEOUT, models::fetch_now(&client)).await
    else {
        return default_reasoning_candidates(Lang::En);
    };
    let target_id = model_filter
        .map(str::to_owned)
        .or_else(|| cat.effective_default().map(|d| d.model));
    if let Some(id) = target_id {
        for p in &cat.providers {
            if let Some(m) = p.models.iter().find(|m| m.id == id)
                && !m.reasoning_efforts.is_empty()
            {
                return m
                    .reasoning_efforts
                    .iter()
                    .map(|e| Candidate::plain(e.clone()))
                    .collect();
            }
        }
    }
    default_reasoning_candidates(Lang::En)
}

async fn fetch_paired_devices() -> Vec<Candidate> {
    let Some(client) = connect_if_running_fast().await else {
        return Vec::new();
    };
    let Ok(Ok(state)) = tokio::time::timeout(DYNAMIC_TIMEOUT, remote::state(&client)).await else {
        return Vec::new();
    };
    flow::entries(&state["trustedDevices"], "deviceId")
        .into_iter()
        .map(|(id, name)| {
            if name.is_empty() {
                Candidate::plain(id)
            } else {
                Candidate::with_desc(id, name)
            }
        })
        .collect()
}

// ── 一键安装 / 卸载 / 体检检测 ────────────────────────────────────────────

/// `ftai completion install|uninstall|bash|zsh|fish` 总入口。
pub fn execute(text: Text, args: CompletionArgs) -> anyhow::Result<ExitCode> {
    match args {
        CompletionArgs::Script(shell) => {
            say!("{}", script(shell));
            Ok(ExitCode::SUCCESS)
        }
        CompletionArgs::Install { shell } => install(text, shell),
        CompletionArgs::Uninstall { shell } => uninstall(text, shell),
    }
}

fn home_dir() -> anyhow::Result<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .ok_or_else(|| anyhow::anyhow!("cannot locate HOME directory"))
}

fn target_file(home: &Path, shell: Shell) -> PathBuf {
    match shell {
        Shell::Bash => home.join(".bashrc"),
        Shell::Zsh => home.join(".zshrc"),
        Shell::Fish => home
            .join(".config")
            .join("fish")
            .join("completions")
            .join("ftai.fish"),
    }
}

fn rc_block(shell: Shell) -> String {
    match shell {
        Shell::Bash => format!(
            "{BLOCK_START}\nif command -v ftai >/dev/null 2>&1; then\n  eval \"$(ftai completion bash)\"\nfi\n{BLOCK_END}"
        ),
        Shell::Zsh => format!(
            "{BLOCK_START}\nif command -v ftai >/dev/null 2>&1; then\n  if ! (( $+functions[compdef] )); then\n    autoload -Uz compinit && compinit -C 2>/dev/null || true\n  fi\n  eval \"$(ftai completion zsh)\"\nfi\n{BLOCK_END}"
        ),
        Shell::Fish => script(Shell::Fish),
    }
}

/// 改用户自己的 shell 配置，返回有没有改动。读不了（没有权限、不是 UTF-8）就报错，不能当成空文件写回去；写入是整份替换，中途断了
/// 原来的还在。它常是指向别处的符号链接，换的是指向的那个文件，权限照旧。
fn edit_rc(path: &Path, edit: impl FnOnce(&str) -> Option<String>) -> anyhow::Result<bool> {
    let existing = match std::fs::read_to_string(path) {
        Ok(existing) => existing,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(error) => return Err(error).with_context(|| format!("read {}", path.display())),
    };
    let Some(updated) = edit(&existing) else {
        return Ok(false);
    };
    let target = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_owned());
    #[cfg(unix)]
    let mode = {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(&target).map_or(0o644, |found| found.permissions().mode() & 0o7777)
    };
    #[cfg(not(unix))]
    let mode = 0o644;
    let options = ftai_atomic_write::WriteOptions {
        mode,
        dir_mode: None,
    };
    ftai_atomic_write::write_file_atomic(&target, updated.as_bytes(), options)
        .with_context(|| format!("write {}", target.display()))?;
    Ok(true)
}

/// 幂等写入带起止标记的配置块（已存在则原地替换，不重复追加）。
fn upsert_marked_block(existing: &str, block: &str) -> String {
    if let (Some(start), Some(end_pos)) = (existing.find(BLOCK_START), existing.find(BLOCK_END))
        && start <= end_pos
    {
        let after = end_pos + BLOCK_END.len();
        let mut out = String::with_capacity(existing.len() + block.len());
        out.push_str(&existing[..start]);
        out.push_str(block);
        out.push_str(&existing[after..]);
        return out;
    }
    let mut out = existing.to_owned();
    if !out.is_empty() && !out.ends_with('\n') {
        out.push('\n');
    }
    if !out.is_empty() {
        out.push('\n');
    }
    out.push_str(block);
    out.push('\n');
    out
}

/// 移除带起止标记的配置块；返回 `(新内容, 是否有改动)`。
fn remove_marked_block(existing: &str) -> (String, bool) {
    let Some(start) = existing.find(BLOCK_START) else {
        return (existing.to_owned(), false);
    };
    let Some(end_pos) = existing[start..].find(BLOCK_END).map(|o| start + o) else {
        return (existing.to_owned(), false);
    };
    let mut after = end_pos + BLOCK_END.len();
    if existing[after..].starts_with('\n') {
        after += 1;
    }
    let mut before = &existing[..start];
    if before.ends_with("\n\n") {
        before = &before[..before.len() - 1];
    }
    let mut out = String::with_capacity(existing.len());
    out.push_str(before);
    out.push_str(&existing[after..]);
    (out, true)
}

fn resolve_shell(text: Text, explicit: Option<Shell>) -> Result<Shell, ExitCode> {
    if let Some(shell) = explicit.or_else(Shell::detect) {
        return Ok(shell);
    }
    let s = text.style();
    let msg = match text.lang() {
        Lang::Zh => format!(
            "{}：无法自动识别当前终端类型，请通过 {} 指定（支持 bash、zsh、fish）",
            s.bad("无法识别 Shell"),
            s.accent("--shell <类型>")
        ),
        Lang::En => format!(
            "{}: could not detect your shell. Pass {} (bash, zsh, or fish)",
            s.bad("Unknown shell"),
            s.accent("--shell <shell>")
        ),
    };
    eprintln!("{msg}");
    Err(ExitCode::from(crate::run::BAD_ARGS))
}

fn install(text: Text, explicit: Option<Shell>) -> anyhow::Result<ExitCode> {
    let shell = match resolve_shell(text, explicit) {
        Ok(s) => s,
        Err(code) => return Ok(code),
    };
    let home = home_dir()?;
    let path = target_file(&home, shell);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }

    match shell {
        Shell::Fish => {
            std::fs::write(&path, format!("{}\n", script(Shell::Fish)))?;
        }
        Shell::Bash | Shell::Zsh => {
            edit_rc(&path, |existing| {
                Some(upsert_marked_block(existing, &rc_block(shell)))
            })?;
        }
    }

    let s = text.style();
    let path_str = path.display().to_string();
    match text.lang() {
        Lang::Zh => {
            say!(
                "{}",
                s.marked(
                    Tone::Good,
                    &format!(
                        "已为 {} 安装 Tab 补全配置：{}",
                        shell.name(),
                        s.bold(&path_str)
                    )
                )
            );
            match shell {
                Shell::Fish => say!("{}", s.dim("新开终端即可使用 Tab 补全。")),
                Shell::Bash | Shell::Zsh => say!(
                    "运行 {} 或重新打开终端即可生效。",
                    s.accent(&format!("source {path_str}"))
                ),
            }
        }
        Lang::En => {
            say!(
                "{}",
                s.marked(
                    Tone::Good,
                    &format!(
                        "Installed {} Tab completion in {}",
                        shell.name(),
                        s.bold(&path_str)
                    )
                )
            );
            match shell {
                Shell::Fish => say!("{}", s.dim("Open a new terminal to use Tab completion.")),
                Shell::Bash | Shell::Zsh => say!(
                    "Run {} or open a new terminal to activate it.",
                    s.accent(&format!("source {path_str}"))
                ),
            }
        }
    }
    Ok(ExitCode::SUCCESS)
}

fn uninstall(text: Text, explicit: Option<Shell>) -> anyhow::Result<ExitCode> {
    let shell = match resolve_shell(text, explicit) {
        Ok(s) => s,
        Err(code) => return Ok(code),
    };
    let home = home_dir()?;
    let path = target_file(&home, shell);
    let s = text.style();
    let path_str = path.display().to_string();

    let removed = match shell {
        Shell::Fish => {
            if path.exists() {
                std::fs::remove_file(&path)?;
                true
            } else {
                false
            }
        }
        Shell::Bash | Shell::Zsh => edit_rc(&path, |existing| {
            let (updated, changed) = remove_marked_block(existing);
            changed.then_some(updated)
        })?,
    };

    if removed {
        let msg = match text.lang() {
            Lang::Zh => format!("已移除 {} 补全配置（{}）", shell.name(), s.bold(&path_str)),
            Lang::En => format!(
                "Removed {} completion from {}",
                shell.name(),
                s.bold(&path_str)
            ),
        };
        say!("{}", s.marked(Tone::Good, &msg));
    } else {
        let msg = match text.lang() {
            Lang::Zh => format!("未在 {} 中找到由 ftai 安装的补全配置", s.bold(&path_str)),
            Lang::En => format!("No ftai completion block found in {}", s.bold(&path_str)),
        };
        say!("{}", s.dim(&msg));
    }
    Ok(ExitCode::SUCCESS)
}

/// 检测当前 `$SHELL` 是否已配置 ftai 补全（供 `ftai doctor` 使用）。
pub fn detect_installed() -> InstallCheck {
    let Some(shell) = Shell::detect() else {
        return InstallCheck::UnknownShell;
    };
    let Ok(home) = home_dir() else {
        return InstallCheck::NotInstalled(shell);
    };
    let path = target_file(&home, shell);
    let installed = match shell {
        Shell::Fish => path.is_file(),
        Shell::Bash => {
            let bash_comp_dropin = home
                .join(".local/share/bash-completion/completions/ftai")
                .is_file();
            bash_comp_dropin
                || std::fs::read_to_string(&path)
                    .is_ok_and(|c| c.contains(BLOCK_START) || c.contains("ftai completion bash"))
        }
        Shell::Zsh => std::fs::read_to_string(&path)
            .is_ok_and(|c| c.contains(BLOCK_START) || c.contains("ftai completion zsh")),
    };
    if installed {
        InstallCheck::Installed(shell)
    } else {
        InstallCheck::NotInstalled(shell)
    }
}

fn pick(lang: Lang, pair: (&'static str, &'static str)) -> &'static str {
    match lang {
        Lang::Zh => pair.0,
        Lang::En => pair.1,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn top_level_completion_lists_visible_commands_with_descriptions_and_hides_advanced() {
        let words: Vec<String> = vec!["ftai".into(), "".into()];
        let CompletionOutput::Items(items) = compute(Lang::Zh, 1, &words, false).await else {
            panic!("expected items");
        };
        let names: Vec<&str> = items.iter().map(|i| i.value.as_str()).collect();
        assert!(names.contains(&"setup"));
        assert!(names.contains(&"status"));
        assert!(names.contains(&"doctor"));
        assert!(names.contains(&"run"));
        assert!(names.contains(&"models"));
        assert!(names.contains(&"remote"));
        assert!(names.contains(&"pair"));
        assert!(names.contains(&"restart"));
        assert!(names.contains(&"telemetry"));
        assert!(!names.contains(&"serve"));
        assert!(!names.contains(&"app"));
        assert!(!names.contains(&"plugin"));
        assert!(items.iter().all(|i| i.description.is_some()));
    }

    #[tokio::test]
    async fn telemetry_only_completes_disable_offline_in_both_languages() {
        let words = ["ftai", "telemetry", ""].map(str::to_owned);
        for lang in [Lang::Zh, Lang::En] {
            let CompletionOutput::Items(items) = compute(lang, 2, &words, false).await else {
                panic!("expected static subcommands");
            };
            assert!(items.iter().any(|item| item.value == "disable"));
            assert!(
                items
                    .iter()
                    .all(|item| item.value == "disable" && item.description.is_some())
            );
        }
    }

    #[test]
    fn marked_block_upsert_and_remove_are_idempotent() {
        let original = "export PATH=\"$HOME/.local/bin:$PATH\"\n";
        let block = rc_block(Shell::Zsh);
        let once = upsert_marked_block(original, &block);
        let twice = upsert_marked_block(&once, &block);
        assert_eq!(once, twice);
        assert!(once.contains(BLOCK_START));
        assert!(once.contains("eval \"$(ftai completion zsh)\""));

        let (removed, changed) = remove_marked_block(&once);
        assert!(changed);
        assert_eq!(removed.trim(), original.trim());
        let (_, changed_again) = remove_marked_block(&removed);
        assert!(!changed_again);
    }

    /// 读不出来的配置原样留着，不当成空文件覆盖；改动写进符号链接指向的文件，链接还在。
    #[cfg(unix)]
    #[test]
    fn shell_configs_are_never_replaced_blindly() {
        let dir = std::env::temp_dir().join(format!("ftai-rc-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let (real, link) = (dir.join("real"), dir.join(".zshrc"));
        std::os::unix::fs::symlink(&real, &link).unwrap();

        std::fs::write(&real, b"# \xff\n").unwrap();
        assert!(edit_rc(&link, |_| Some("new".into())).is_err());
        assert_eq!(std::fs::read(&real).unwrap(), b"# \xff\n");

        std::fs::write(&real, "old").unwrap();
        assert!(edit_rc(&link, |old| Some(format!("{old} new"))).unwrap());
        assert_eq!(std::fs::read_to_string(&real).unwrap(), "old new");
        assert!(link.is_symlink());
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
