//! Tab 补全的脚本（`ftai completion bash|zsh`），用户在 shell 的配置文件里 eval 它的输出。补的是命令、固定的取值、选项名，
//! 以及 `remote-control qr` 的文件名与 `run --cwd` 的目录；不补已配对设备的编号：那要连后台服务，按一次 Tab 就会把它拉起来。

/// 补全的命令树：(已输入的词, 下一个词可选的值)。与 main.rs 的 `parse` 对应，改命令时一起改，测试核对两边一致。
pub const WORDS: &[(&str, &[&str])] = &[
    (
        "",
        &[
            "setup",
            "login",
            "logout",
            "status",
            "serve",
            "remote-control",
            "run",
            "app",
            "plugin",
            "stop",
            "upgrade",
            "language",
            "completion",
            "version",
            "help",
        ],
    ),
    (
        "remote-control",
        &["on", "off", "status", "pair", "devices", "revoke", "qr"],
    ),
    ("logout", &["--yes"]),
    ("remote-control off", &["--yes"]),
    ("remote-control on", &["--pairing", "--autostart"]),
    ("remote-control on --pairing", &["required", "none"]),
    ("remote-control on --pairing required", &["--autostart"]),
    ("remote-control on --pairing none", &["--autostart"]),
    ("remote-control on --autostart", &["--pairing"]),
    (
        "remote-control on --autostart --pairing",
        &["required", "none"],
    ),
    (
        "help",
        &[
            "setup",
            "status",
            "upgrade",
            "remote-control",
            "login",
            "logout",
            "run",
            "app",
            "plugin",
            "serve",
            "stop",
            "language",
            "completion",
            "version",
        ],
    ),
    ("language", &["zh-CN", "en-US"]),
    ("completion", &["bash", "zsh"]),
];

/// 下一个词补文件名的。
pub const FILES: &[&str] = &["remote-control qr"];

/// 选项与参数可以穿插的命令（run.rs、app.rs、plugin.rs 的 `parse`）：命令 → 选项。正在补的词以 `-` 开头时补选项名。
pub const OPTIONS: &[(&str, &[&str])] = &[
    (
        "run",
        &[
            "--provider",
            "--model",
            "--preset",
            "--reasoning",
            "--session",
            "--timeout",
            "--cwd",
            "--json",
        ],
    ),
    ("app", &["--profile", "--preset"]),
    ("plugin", &["--profile"]),
];

/// 值是目录的选项：前一个词是它时补目录。
pub const DIRECTORIES: &[&str] = &["--cwd"];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Shell {
    Bash,
    Zsh,
}

/// 补全脚本：先看第一个词是不是选项可以穿插的命令，再按已输入的词（不含 `ftai` 与正在补的这个）选这一位的候选。
pub fn script(shell: Shell) -> String {
    let (directories, alternatives) = (DIRECTORIES.join(" "), DIRECTORIES.join("|"));
    let mut options = String::new();
    for (command, names) in OPTIONS {
        let names = names.join(" ");
        options += &match shell {
            Shell::Bash => format!(
                "            {command})
                if [[ ' {directories} ' == *\" ${{COMP_WORDS[COMP_CWORD-1]}} \"* ]]; then
                    compopt -o filenames 2>/dev/null; local IFS=$'\\n'; COMPREPLY=($(compgen -d -- \"$cur\"))
                elif [[ $cur == -* ]]; then
                    COMPREPLY=($(compgen -W '{names}' -- \"$cur\"))
                fi
                return ;;
"
            ),
            Shell::Zsh => format!(
                "            {command})
                if [[ ${{words[CURRENT-1]}} == ({alternatives}) ]]; then
                    _files -/
                elif [[ ${{words[CURRENT]}} == -* ]]; then
                    compadd -- {names}
                fi
                return ;;
"
            ),
        };
    }
    let mut arms = String::new();
    for (typed, words) in WORDS {
        let words = words.join(" ");
        arms += &match shell {
            Shell::Bash => {
                format!("        '{typed}') COMPREPLY=($(compgen -W '{words}' -- \"$cur\")) ;;\n")
            }
            Shell::Zsh => format!("        '{typed}') compadd -- {words} ;;\n"),
        };
    }
    for typed in FILES {
        arms += &match shell {
            // 文件名里可能有空格：按行拆开，并让 bash 按文件名处理（目录补斜杠、特殊字符转义）
            Shell::Bash => format!(
                "        '{typed}') compopt -o filenames 2>/dev/null; local IFS=$'\\n'; COMPREPLY=($(compgen -f -- \"$cur\")) ;;\n"
            ),
            Shell::Zsh => format!("        '{typed}') _files ;;\n"),
        };
    }
    match shell {
        Shell::Bash => format!(
            "_ftai() {{
    local cur=${{COMP_WORDS[COMP_CWORD]}}
    if (( COMP_CWORD > 1 )); then
        case ${{COMP_WORDS[1]}} in
{options}        esac
    fi
    case \"${{COMP_WORDS[*]:1:COMP_CWORD-1}}\" in
{arms}    esac
}}
complete -F _ftai ftai"
        ),
        Shell::Zsh => format!(
            "_ftai() {{
    if (( CURRENT > 2 )); then
        case ${{words[2]}} in
{options}        esac
    fi
    case \"${{words[2,CURRENT-1]}}\" in
{arms}    esac
}}
compdef _ftai ftai"
        ),
    }
}
