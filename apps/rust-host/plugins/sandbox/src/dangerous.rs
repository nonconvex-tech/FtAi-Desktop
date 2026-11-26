//! 危险命令的启发式判断，照搬旧版（Rust `shell-command/src/command_safety`，0.12 的 dangerous.ts），范围刻意很窄：
//! - `rm -f` / `rm -rf`（只认第二个词恰好是这两个写法），包括经 `sudo`、`bash -c` / `-lc` 执行的；
//! - Windows：PowerShell 与 cmd 的强制删除（`Remove-Item -Force`、`del /f`、`rd /s /q` 等），以及用浏览器、`start`、
//!   `Start-Process`、`explorer` 等打开网址。
//!
//! 没有命中规则的命令才用它判断；命中时在「替我审批」下送审（见 commands.rs）。

use crate::shell_words::{ShellDialect, plain_commands, shlex_split};

/// POSIX 上会被当作 `bash -c` 脚本展开检查的 shell。
const POSIX_SHELLS: [&str; 3] = ["bash", "zsh", "sh"];

/// 路径的最后一段（Node 的 `path.posix.basename`）。
fn posix_basename(path: &str) -> &str {
    let trimmed = path.trim_end_matches('/');
    trimmed.rsplit('/').next().unwrap_or(trimmed)
}

/// 路径的最后一段（Node 的 `path.win32.basename`）：两种分隔符都认，去掉开头的盘符。
fn win32_basename(path: &str) -> &str {
    let path = match path.as_bytes() {
        [drive, b':', ..] if drive.is_ascii_alphabetic() => &path[2..],
        _ => path,
    };
    let trimmed = path.trim_end_matches(['/', '\\']);
    trimmed.rsplit(['/', '\\']).next().unwrap_or(trimmed)
}

/// 直接执行这条命令是否危险：`rm -f` / `rm -rf`，`sudo` 后面的命令同样检查。
fn dangerous_to_exec(argv: &[String]) -> bool {
    match argv.split_first() {
        Some((program, args)) if program == "rm" => args
            .first()
            .is_some_and(|flag| flag == "-f" || flag == "-rf"),
        Some((program, args)) if program == "sudo" => dangerous_to_exec(args),
        _ => false,
    }
}

/// `bash -c <脚本>` / `zsh -lc <脚本>` 形式里的脚本。
fn shell_script(argv: &[String]) -> Option<&str> {
    let [shell, flag, script] = argv else {
        return None;
    };
    (POSIX_SHELLS.contains(&posix_basename(shell)) && (flag == "-c" || flag == "-lc"))
        .then_some(script.as_str())
}

/// 一段命令是否危险（旧版 `command_might_be_dangerous`）。`windows` 时按 Windows 的规则额外检查（旧版只在 Windows 上
/// 检查）。
pub fn is_dangerous_command(argv: &[String], windows: bool) -> bool {
    if windows && is_dangerous_windows_command(argv) {
        return true;
    }
    if dangerous_to_exec(argv) {
        return true;
    }
    shell_script(argv).is_some_and(|script| {
        plain_commands(script, ShellDialect::Bash)
            .is_some_and(|commands| commands.iter().any(|command| dangerous_to_exec(command)))
    })
}

// ── Windows ────────────────────────────────────────────────────────────────────

const BROWSERS: [&str; 8] = [
    "chrome",
    "chrome.exe",
    "msedge",
    "msedge.exe",
    "firefox",
    "firefox.exe",
    "iexplore",
    "iexplore.exe",
];
const DELETE_CMDLETS: [&str; 7] = ["remove-item", "ri", "rm", "del", "erase", "rd", "rmdir"];
/// 分隔命令段的字符：`-Force` 必须与删除命令在同一段里。
const SEGMENT_SEPARATORS: [char; 6] = [';', '|', '&', '\n', '\r', '\t'];
/// 会粘在词上的标点（代码块、括号、逗号等），拆开后再看。
const SOFT_SEPARATORS: [char; 8] = ['{', '}', '(', ')', '[', ']', ',', ';'];

fn executable_basename(program: &str) -> String {
    win32_basename(program).to_lowercase()
}

/// 从词里取出网址候选（0.12 的 `/^[ "'(\s]*([^\s"');]+)[\s;)]*$/`）：去掉前导的引号、括号、空白与末尾的分号、右括号。
/// 形状不对时为 None。
fn url_candidate(text: &str) -> Option<&str> {
    let body =
        text.trim_start_matches(|c: char| matches!(c, '"' | '\'' | '(') || c.is_whitespace());
    let end = body
        .find(|c: char| matches!(c, '"' | '\'' | ')' | ';') || c.is_whitespace())
        .unwrap_or(body.len());
    let (candidate, rest) = body.split_at(end);
    let tail_ok = rest
        .chars()
        .all(|c| matches!(c, ';' | ')') || c.is_whitespace());
    (!candidate.is_empty() && tail_ok).then_some(candidate)
}

/// 词里是否带 http(s) 网址；网址嵌在其他文字里时（`Start-Process('https://…')`）从网址开头取。
fn looks_like_url(token: &str) -> bool {
    let index = token.find("https://").or_else(|| token.find("http://"));
    let urlish = index.map_or(token, |index| &token[index..]);
    let candidate = url_candidate(urlish).unwrap_or(urlish);
    url::Url::parse(candidate).is_ok_and(|url| matches!(url.scheme(), "http" | "https"))
}

fn has_url(args: &[String]) -> bool {
    args.iter().any(|arg| looks_like_url(arg))
}

/// Windows 上的危险命令（旧版 `is_dangerous_command_windows`）：PowerShell 与 cmd 调用按它们的语法拆开检查，其余按直接
/// 启动的程序检查。
pub fn is_dangerous_windows_command(argv: &[String]) -> bool {
    is_dangerous_powershell(argv) || is_dangerous_cmd(argv) || is_direct_gui_launch(argv)
}

/// PowerShell 脚本是否危险：按 shlex 粗拆成词（不是完整的 PowerShell 解析）后检查。
pub fn is_dangerous_powershell_script(script: &str) -> bool {
    shlex_split(script).is_some_and(|words| is_dangerous_powershell_words(&words))
}

fn is_dangerous_powershell(argv: &[String]) -> bool {
    let Some((program, args)) = argv.split_first() else {
        return false;
    };
    if !matches!(
        executable_basename(program).as_str(),
        "powershell" | "powershell.exe" | "pwsh" | "pwsh.exe"
    ) {
        return false;
    }
    powershell_invocation_words(args).is_some_and(|words| is_dangerous_powershell_words(&words))
}

/// `powershell [选项] -Command <脚本>` 里脚本的词；没有 `-Command` 时取第一个非选项参数起的全部参数。
fn powershell_invocation_words(args: &[String]) -> Option<Vec<String>> {
    for (i, arg) in args.iter().enumerate() {
        let lower = arg.to_lowercase();
        if matches!(lower.as_str(), "-command" | "/command" | "-c") {
            // 脚本必须是最后一个参数
            return if i + 2 == args.len() {
                shlex_split(&args[i + 1])
            } else {
                None
            };
        }
        if lower.starts_with("-command:") || lower.starts_with("/command:") {
            let script = &arg[arg.find(':').map_or(0, |colon| colon + 1)..];
            return if i + 1 == args.len() {
                shlex_split(script)
            } else {
                None
            };
        }
        if !lower.starts_with('-') {
            return Some(args[i..].to_vec());
        }
    }
    None
}

/// PowerShell 的一组词是否危险：带网址的启动命令，或同一段里的删除命令加 `-Force`。`words` 是一段命令拆好的词，或整条
/// 脚本按 shlex 拆出的词。
pub fn is_dangerous_powershell_words(words: &[String]) -> bool {
    let lower: Vec<String> = words
        .iter()
        .map(|word| word.trim_matches('\'').trim_matches('"').to_lowercase())
        .collect();
    let url = has_url(words);
    if url
        && lower.iter().any(|word| {
            matches!(
                word.as_str(),
                "start-process" | "start" | "saps" | "invoke-item" | "ii"
            ) || word.contains("start-process")
                || word.contains("invoke-item")
        })
    {
        return true;
    }
    if url
        && lower
            .iter()
            .any(|word| word.contains("shellexecute") || word.contains("shell.application"))
    {
        return true;
    }
    if let Some(first) = lower.first()
        && url
    {
        // 经 url.dll 的 ShellExecute、mshta、浏览器与资源管理器直接打开网址
        if first == "rundll32"
            && lower
                .iter()
                .any(|word| word.contains("url.dll,fileprotocolhandler"))
        {
            return true;
        }
        if first == "mshta"
            || BROWSERS.contains(&first.as_str())
            || first == "explorer"
            || first == "explorer.exe"
        {
            return true;
        }
    }
    has_force_delete_cmdlet(&lower)
}

/// 同一命令段里同时有删除命令与 `-Force`。
fn has_force_delete_cmdlet(words: &[String]) -> bool {
    let mut segments: Vec<Vec<&str>> = vec![Vec::new()];
    for word in words {
        for (index, part) in word.split(SEGMENT_SEPARATORS).enumerate() {
            // 词里每出现一个分隔符就开始新的一段（当前段为空时不重复开）
            if index > 0 && segments.last().is_some_and(|segment| !segment.is_empty()) {
                segments.push(Vec::new());
            }
            let trimmed = part.trim();
            if !trimmed.is_empty()
                && let Some(segment) = segments.last_mut()
            {
                segment.push(trimmed);
            }
        }
    }
    segments.iter().any(|segment| {
        let atoms: Vec<String> = segment
            .iter()
            .flat_map(|word| word.split(SOFT_SEPARATORS))
            .map(|atom| atom.trim().to_lowercase())
            .filter(|atom| !atom.is_empty())
            .collect();
        let has_delete = atoms
            .iter()
            .any(|atom| DELETE_CMDLETS.contains(&atom.as_str()));
        let has_force = atoms
            .iter()
            .any(|atom| atom == "-force" || atom.starts_with("-force:"));
        has_delete && has_force
    })
}

/// `cmd /c …`：按 `& && | ||` 分段，检查 `start <网址>`、`del /f`、`erase /f`、`rd /s /q`、`rmdir /s /q`。
fn is_dangerous_cmd(argv: &[String]) -> bool {
    let Some((program, args)) = argv.split_first() else {
        return false;
    };
    if !matches!(executable_basename(program).as_str(), "cmd" | "cmd.exe") {
        return false;
    }
    let Some(body_start) = args
        .iter()
        .position(|arg| matches!(arg.to_lowercase().as_str(), "/c" | "/r" | "-c"))
    else {
        return false;
    };
    // 命令体之前只能是 `/x` 形式的开关
    if args[..body_start].iter().any(|arg| !arg.starts_with('/')) {
        return false;
    }
    let body = &args[body_start + 1..];
    let words = match body {
        [] => return false,
        [only] => shlex_split(only).unwrap_or_else(|| body.to_vec()),
        _ => body.to_vec(),
    };
    let mut segments: Vec<Vec<String>> = vec![Vec::new()];
    for token in words.iter().flat_map(|word| split_cmd_operators(word)) {
        if matches!(token.as_str(), "&" | "&&" | "|" | "||") {
            segments.push(Vec::new());
        } else if let Some(segment) = segments.last_mut() {
            segment.push(token);
        }
    }
    segments.iter().any(|segment| {
        let Some(command) = segment.first().map(|word| word.to_lowercase()) else {
            return false;
        };
        let has = |flag: &str| segment.iter().any(|word| word.to_lowercase() == flag);
        match command.as_str() {
            "start" => has_url(segment),
            "del" | "erase" => has("/f"),
            "rd" | "rmdir" => has("/s") && has("/q"),
            _ => false,
        }
    })
}

/// 拆开粘在词里的 cmd 操作符：`echo hi&del` → `echo hi`、`&`、`del`（0.12 的 `split(/(&&|\|\||&|\|)/)`，去掉空白段）。
fn split_cmd_operators(token: &str) -> Vec<String> {
    let mut parts = Vec::new();
    let mut start = 0;
    let mut i = 0;
    while i < token.len() {
        let rest = &token[i..];
        let operator = ["&&", "||", "&", "|"]
            .into_iter()
            .find(|operator| rest.starts_with(operator));
        match operator {
            Some(operator) => {
                parts.push(&token[start..i]);
                parts.push(operator);
                i += operator.len();
                start = i;
            }
            None => i += rest.chars().next().map_or(1, char::len_utf8),
        }
    }
    parts.push(&token[start..]);
    parts
        .into_iter()
        .filter(|part| !part.trim().is_empty())
        .map(str::to_owned)
        .collect()
}

/// 直接启动资源管理器、mshta、经 url.dll 的 rundll32 或浏览器打开网址。
fn is_direct_gui_launch(argv: &[String]) -> bool {
    let Some((program, args)) = argv.split_first() else {
        return false;
    };
    if !has_url(args) {
        return false;
    }
    let base = executable_basename(program);
    if matches!(
        base.as_str(),
        "explorer" | "explorer.exe" | "mshta" | "mshta.exe"
    ) || BROWSERS.contains(&base.as_str())
    {
        return true;
    }
    matches!(base.as_str(), "rundll32" | "rundll32.exe")
        && args
            .iter()
            .any(|arg| arg.to_lowercase().contains("url.dll,fileprotocolhandler"))
}

#[cfg(test)]
mod tests {
    use super::*;

    // 用例移植自 0.12 的 dangerous.test.ts（旧版 command_safety 的 is_dangerous_command.rs 与
    // windows_dangerous_commands.rs），期望相同

    fn argv(words: &[&str]) -> Vec<String> {
        words.iter().map(|word| (*word).to_owned()).collect()
    }

    #[test]
    fn rm_force_including_sudo_and_shell_scripts() {
        for words in [
            &["rm", "-rf", "/"][..],
            &["rm", "-f", "/"],
            &["sudo", "rm", "-rf", "build"],
            &["bash", "-lc", "ls && rm -rf build"],
            &["/bin/zsh", "-c", "rm -f x"],
        ] {
            assert!(is_dangerous_command(&argv(words), false), "{words:?}");
        }
    }

    #[test]
    fn only_the_exact_flags_count() {
        for words in [
            &["rm", "x"][..],
            &["rm", "-r", "-f", "x"],
            &["rm", "-fr", "x"],
            &["rm", "--force", "x"],
            &["git", "reset", "--hard"],
            &["bash", "-lc", "rm -rf x > /dev/null"],
        ] {
            assert!(!is_dangerous_command(&argv(words), false), "{words:?}");
        }
    }

    #[test]
    fn powershell_words_only_on_windows() {
        let command = argv(&["powershell", "-Command", "Remove-Item test -Force"]);
        assert!(is_dangerous_command(&command, true));
        assert!(!is_dangerous_command(&command, false));
    }

    #[test]
    fn windows_dangerous_commands() {
        for words in [
            &[
                "powershell",
                "-NoLogo",
                "-Command",
                "Start-Process 'https://example.com'",
            ][..],
            &[
                "powershell",
                "-Command",
                "Start-Process('https://example.com');",
            ],
            &["cmd", "/c", "start", "https://example.com"],
            &["msedge.exe", "https://example.com"],
            &["powershell", "-Command", "Remove-Item test -Force"],
            &["powershell", "-Command", "Remove-Item test -Recurse -Force"],
            &["pwsh", "-Command", "ri test -Force"],
            &["cmd", "/c", "del", "/f", "test.txt"],
            &["cmd", "/c", "erase", "/f", "test.txt"],
            &["cmd", "/c", "rd", "/s", "/q", "test"],
            &["cmd", "/c", "rmdir", "/s", "/q", "test"],
            &[
                "powershell",
                "-Command",
                "Remove-Item -Path 'test' -Recurse -Force",
            ],
            &[
                "powershell",
                "-Command",
                "Remove-Item test -Force; Write-Host done",
            ],
            &[
                "powershell",
                "-Command",
                "if ($true) { Remove-Item test -Force}",
            ],
            &[
                "powershell",
                "-Command",
                "[void]( Remove-Item test -Force)]",
            ],
            &["cmd", "/c", "echo", "hello", "&", "del", "/f", "file.txt"],
            &[
                "powershell",
                "-Command",
                "Write-Host hi;Remove-Item -Force C:\\tmp",
            ],
            &["powershell", "-Command", "del,-Force,C:\\foo"],
            &["cmd", "/c", "del /f file.txt"],
            &["cmd", "/c", "echo hello & del /f file.txt"],
            &["cmd", "/c", "echo hi&del /f file.txt"],
            &["cmd", "/c", "echo hi&&del /f file.txt"],
            &["cmd", "/c", "echo hi||del /f file.txt"],
            &["cmd", "/c", "start https://example.com"],
            &["cmd", "/c", "echo hi&rmdir /s /q testdir"],
            &["cmd", "/c", "DEL", "/F", "file.txt"],
            &["cmd.exe", "/r", "del", "/f", "file.txt"],
            &["cmd", "/c", "start \"https://example.com\""],
            &["cmd", "/c", "start \"\" https://example.com"],
            &["powershell", "-Command", "rm test -Force"],
        ] {
            assert!(is_dangerous_windows_command(&argv(words)), "{words:?}");
        }
    }

    #[test]
    fn windows_safe_commands() {
        for words in [
            &["powershell", "-Command", "Start-Process notepad.exe"][..],
            &["explorer.exe", "."],
            &["powershell", "-Command", "Remove-Item test"],
            &["cmd", "/c", "del", "test.txt"],
            &["cmd", "/c", "rd", "/s", "test"],
            &["cmd", "/c", "del", "C:/foo/bar.txt"],
            &["cmd", "/c", "rd", "C:/source"],
            &["cmd", "/c", "echo", "del", "/f"],
            &[
                "powershell",
                "-Command",
                "Get-ChildItem -Force; Remove-Item test",
            ],
        ] {
            assert!(!is_dangerous_windows_command(&argv(words)), "{words:?}");
        }
    }

    #[test]
    fn pwsh_scripts_are_split_roughly() {
        assert!(is_dangerous_powershell_script(
            "if ($true) { Remove-Item test -Force}"
        ));
        assert!(!is_dangerous_powershell_script(
            "Get-ChildItem -Force; Remove-Item test"
        ));
    }

    #[test]
    fn basenames_follow_node() {
        assert_eq!(posix_basename("/bin/zsh"), "zsh");
        assert_eq!(
            win32_basename("C:\\Program Files\\Git\\bin\\GIT.EXE"),
            "GIT.EXE"
        );
        assert_eq!(win32_basename("C:pwsh.exe"), "pwsh.exe");
        assert_eq!(win32_basename("tools/cmd.exe"), "cmd.exe");
    }
}
