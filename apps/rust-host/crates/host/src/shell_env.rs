//! 宿主进程的环境：用户登录 shell 的变量与 UTF-8 locale。原在主进程（login-shell-environment.ts），现由宿主自己读，谁拉起它都一样。
//!
//! 从 Finder / Dock 启动时只继承 launchd 的极简环境，PATH 里没有 Homebrew 等写在 `~/.zprofile`、`~/.zshrc` 里的目录；宿主及其
//! 子进程（模型执行的命令、用户终端）都要用户平时的环境，所以启动时读一次。翻译自 deepseek-harness 桌面端的
//! `apps/desktop/src/login-shell-environment.ts`（MIT），差别：每个候选 shell 的期限固定为 10 秒，不读环境变量覆盖；启动时就给定的
//! `FTAI_*` 也不让 rc 文件改写。Windows 从图形界面启动时已经继承注册表里的环境，不读。

use std::collections::BTreeMap;
use std::time::Duration;

const DELIMITER: &str = "_FTAI_SHELL_ENV_DELIMITER_";
/// 每个候选 shell 的期限：rc 文件里卡住的命令不能让宿主一直起不来。
const TIMEOUT: Duration = Duration::from_secs(10);
#[cfg(unix)]
const FALLBACK_SHELLS: [&str; 3] = ["/bin/zsh", "/bin/bash", "/bin/sh"];
/// 防止 oh-my-zsh 的更新提示与 tmux 自动启动插件在非终端的读取里卡住。
#[cfg(unix)]
const PROBE_ENVIRONMENT: [(&str, &str); 3] = [
    ("DISABLE_AUTO_UPDATE", "true"),
    ("ZSH_TMUX_AUTOSTARTED", "true"),
    ("ZSH_TMUX_AUTOSTART", "false"),
];
/// 描述探测用的那个 shell 进程而不是用户配置的变量。
const SHELL_SESSION_KEYS: [&str; 7] = [
    "PWD",
    "OLDPWD",
    "SHLVL",
    "_",
    "DISABLE_AUTO_UPDATE",
    "ZSH_TMUX_AUTOSTARTED",
    "ZSH_TMUX_AUTOSTART",
];
/// 启动时决定的变量，rc 文件里的同名变量不生效：`FTAI_*`（数据目录与各项覆盖，以及开发用的 FTAI_DEV_FILE_CREDENTIALS，写在 rc 里
/// 时不能让正式版改用文件凭据）、`ELECTRON_*`（子进程的运行方式），以及 0.12 的旧名 `DSH_*`（宿主仍回退读取 `DSH_AGENTS_HOME`，
/// 与新名 `FTAI_AGENTS_HOME` 一样不认 rc 里写的）。
const LAUNCHER_OWNED_PREFIXES: [&str; 3] = ["DSH_", "ELECTRON_", "FTAI_"];

/// 没能给出环境的一个候选 shell。
#[derive(Debug)]
pub struct Failure {
    pub shell: String,
    /// `exit <退出码>`、`signal <信号>`、启动失败的原因、`timeout`，或没有完整分隔符时的 `unparsed`。
    pub reason: String,
}

/// 读登录 shell 的环境、补上 locale，写进本进程的环境，返回失败的候选（调用方记日志）。
///
/// 要在起任何线程之前调用：改本进程的环境时不能有别的线程在读它（Rust 2024 把 `set_var` 标成 unsafe 就是因为这个）。读 shell 输出的
/// 线程只读管道。
pub fn apply() -> Vec<Failure> {
    let (variables, failures) = read();
    for (key, value) in variables {
        // SAFETY：见上，此时只有本线程与读管道的线程，后者不碰环境
        unsafe { std::env::set_var(key, value) };
    }
    if let Some(lang) = missing_lang() {
        // SAFETY：同上
        unsafe { std::env::set_var("LANG", lang) };
    }
    failures
}

/// 从图形界面启动时继承来的环境没有 LANG：没有的话按系统语言补一个 UTF-8 locale，否则 shell 与命令按 C locale 处理中文（旧版终端
/// 也这样补）。我们自己的 git 调用固定 LC_ALL=C，不受影响。Windows 不用。
fn missing_lang() -> Option<String> {
    if cfg!(windows) || std::env::var_os("LANG").is_some() || std::env::var_os("LC_ALL").is_some() {
        return None;
    }
    Some(utf8_locale(
        sys_locale::get_locale().as_deref().unwrap_or(""),
    ))
}

/// BCP 47 的语言标签对应的 UTF-8 locale：`zh-CN`、`zh-Hans-CN` → `zh_CN.UTF-8`；没有地区的回落 en_US（同旧版终端）。
fn utf8_locale(tag: &str) -> String {
    let mut subtags = tag.split(['-', '_']);
    let language = subtags.next().unwrap_or("").to_ascii_lowercase();
    let region = subtags
        .find(|subtag| subtag.len() == 2 && subtag.bytes().all(|byte| byte.is_ascii_alphabetic()));
    match region {
        Some(region)
            if language.len() >= 2 && language.bytes().all(|byte| byte.is_ascii_lowercase()) =>
        {
            format!("{language}_{}.UTF-8", region.to_ascii_uppercase())
        }
        _ => "en_US.UTF-8".to_owned(),
    }
}

/// 第一个成功的候选 shell 给出的变量（已去掉探测进程自身的与启动时决定的），以及在它之前失败的候选。
#[cfg(unix)]
fn read() -> (BTreeMap<String, String>, Vec<Failure>) {
    let mut failures = Vec::new();
    let Some(home) = std::env::var_os("HOME") else {
        return (BTreeMap::new(), failures);
    };
    for shell in candidates() {
        match read_shell(&shell, &home) {
            Ok(variables) => return (merge(variables), failures),
            Err(reason) => failures.push(Failure { shell, reason }),
        }
    }
    (BTreeMap::new(), failures)
}

#[cfg(not(unix))]
fn read() -> (BTreeMap<String, String>, Vec<Failure>) {
    (BTreeMap::new(), Vec::new())
}

/// 候选顺序：账户记录里的登录 shell（不用 `$SHELL`，它就是继承来的环境的一部分），再是固定的系统 shell，去重。
#[cfg(unix)]
fn candidates() -> Vec<String> {
    let mut shells = Vec::new();
    if let Some(account) = account_shell() {
        shells.push(account);
    }
    for shell in FALLBACK_SHELLS {
        if !shells.iter().any(|known| known == shell) {
            shells.push(shell.to_owned());
        }
    }
    shells
}

/// 账户记录里的登录 shell；这个 uid 没有账户记录时为 None。
#[cfg(unix)]
fn account_shell() -> Option<String> {
    // SAFETY：getpwuid 返回静态缓冲区里的记录，这时只有本线程会调用它，读完就拷出来
    unsafe {
        let record = libc::getpwuid(libc::getuid());
        if record.is_null() || (*record).pw_shell.is_null() {
            return None;
        }
        let shell = std::ffi::CStr::from_ptr((*record).pw_shell).to_str().ok()?;
        (!shell.is_empty()).then(|| shell.to_owned())
    }
}

/// 读一个候选 shell：交互式登录模式会执行 `~/.zprofile` 与 `~/.zshrc`（或对应 shell 的同类文件）；stdin 关闭，rc 里的提问读到 EOF
/// 而不是一直等。它自成进程组：超时时连同 rc 文件起的后台进程一起结束。
#[cfg(unix)]
fn read_shell(shell: &str, home: &std::ffi::OsStr) -> Result<BTreeMap<String, String>, String> {
    use std::io::Read;
    use std::os::unix::process::{CommandExt, ExitStatusExt};
    use std::process::{Command, Stdio};

    let dump = format!(
        "printf '\\0%s\\0' '{DELIMITER}'; command env -0 || exit; printf '\\0%s\\0' '{DELIMITER}'; exit"
    );
    let mut child = Command::new(shell)
        .args(["-ilc", &dump])
        .current_dir(home)
        .envs(PROBE_ENVIRONMENT)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .process_group(0)
        .spawn()
        .map_err(|error| error.to_string())?;
    let pid = child.id() as libc::pid_t;
    let mut stdout = child.stdout.take().expect("piped stdout");
    let (done, result) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut output = Vec::new();
        let mut buffer = [0u8; 8192];
        loop {
            match stdout.read(&mut buffer) {
                Ok(0) | Err(_) => break,
                Ok(read) => {
                    output.extend_from_slice(&buffer[..read]);
                    // rc 文件起的后台进程继承了 stdout，shell 退出后仍可能占着它，所以读到第二个分隔符就算完成，不等 EOF；
                    // 余下的照读、丢掉，免得往里写的进程因 EPIPE 失败
                    if markers(&output) >= 2 {
                        let _ = done.send(Ok(output));
                        let _ = std::io::copy(&mut stdout, &mut std::io::sink());
                        let _ = child.wait();
                        return;
                    }
                }
            }
        }
        let outcome = match child.wait() {
            Ok(status) if status.success() => Ok(output),
            Ok(status) => Err(match (status.code(), status.signal()) {
                (Some(code), _) => format!("exit {code}"),
                (None, Some(signal)) => format!("signal {signal}"),
                _ => "exit".to_owned(),
            }),
            Err(error) => Err(error.to_string()),
        };
        let _ = done.send(outcome);
    });
    match result.recv_timeout(TIMEOUT) {
        Ok(Ok(output)) => parse(&output).ok_or_else(|| "unparsed".to_owned()),
        Ok(Err(reason)) => Err(reason),
        Err(_) => {
            // SAFETY：只是发信号；进程组已经退出时返回错误，忽略
            unsafe { libc::kill(-pid, libc::SIGKILL) };
            Err("timeout".to_owned())
        }
    }
}

/// `\0<分隔符>\0` 出现的次数。
fn markers(output: &[u8]) -> usize {
    let marker = format!("\0{DELIMITER}\0");
    output
        .windows(marker.len())
        .filter(|window| *window == marker.as_bytes())
        .count()
}

/// 取出两个分隔符之间的变量；rc 文件在前后打印的内容一律忽略。分隔符不全时为 None。
fn parse(output: &[u8]) -> Option<BTreeMap<String, String>> {
    let text = String::from_utf8_lossy(output);
    let parts: Vec<&str> = text.split('\0').collect();
    let first = parts.iter().position(|part| *part == DELIMITER)?;
    let last = parts.iter().rposition(|part| *part == DELIMITER)?;
    if first == last {
        return None;
    }
    Some(
        parts[first + 1..last]
            .iter()
            .filter_map(|entry| {
                let (key, value) = entry.split_once('=')?;
                (!key.is_empty()).then(|| (key.to_owned(), value.to_owned()))
            })
            .collect(),
    )
}

/// 去掉探测进程自身的变量与启动时决定的变量；其余的盖过继承来的环境。
fn merge(shell: BTreeMap<String, String>) -> BTreeMap<String, String> {
    shell
        .into_iter()
        .filter(|(key, _)| {
            !SHELL_SESSION_KEYS.contains(&key.as_str())
                && !LAUNCHER_OWNED_PREFIXES
                    .iter()
                    .any(|prefix| key.starts_with(prefix))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 只取两个分隔符之间的；rc 在前后打印的不算，缺一个分隔符时不算读到。
    #[test]
    fn variables_between_the_delimiters_are_read() {
        let output =
            format!("motd\0{DELIMITER}\0PATH=/opt/bin:/usr/bin\0EMPTY=\0A=b=c\0{DELIMITER}\0bye");
        let variables = parse(output.as_bytes()).unwrap();
        assert_eq!(variables["PATH"], "/opt/bin:/usr/bin");
        assert_eq!(variables["EMPTY"], "");
        assert_eq!(variables["A"], "b=c");
        assert_eq!(parse(format!("\0{DELIMITER}\0PATH=/x").as_bytes()), None);
        assert_eq!(markers(output.as_bytes()), 2);
    }

    /// 探测进程自身的变量与启动时决定的变量（FTAI_*、ELECTRON_*、DSH_*）不从 rc 里带进来。
    #[test]
    fn launcher_owned_and_session_variables_are_dropped() {
        let shell = BTreeMap::from(
            [
                ("PATH", "/opt/homebrew/bin"),
                ("PWD", "/Users/u"),
                ("SHLVL", "2"),
                ("FTAI_DEV_FILE_CREDENTIALS", "1"),
                ("ELECTRON_RUN_AS_NODE", "1"),
                ("DSH_AGENTS_HOME", "/x"),
                ("ZSH_TMUX_AUTOSTART", "false"),
            ]
            .map(|(key, value)| (key.to_owned(), value.to_owned())),
        );
        assert_eq!(
            merge(shell).into_keys().collect::<Vec<_>>(),
            ["PATH".to_owned()]
        );
    }

    /// 系统语言转成 UTF-8 locale，带书写系统的标签取地区；没有地区的回落 en_US。
    #[test]
    fn locales_come_from_the_language_tag() {
        assert_eq!(utf8_locale("zh-CN"), "zh_CN.UTF-8");
        assert_eq!(utf8_locale("zh-Hans-CN"), "zh_CN.UTF-8");
        assert_eq!(utf8_locale("en_US"), "en_US.UTF-8");
        assert_eq!(utf8_locale("en"), "en_US.UTF-8");
        assert_eq!(utf8_locale(""), "en_US.UTF-8");
    }

    /// 真实地读一个 shell：输出完整时给出变量；起不来的候选报原因。
    #[cfg(unix)]
    #[test]
    fn a_real_shell_is_read() {
        let home = tempfile::tempdir().unwrap();
        let variables = read_shell("/bin/sh", home.path().as_os_str()).unwrap();
        assert!(variables.contains_key("PATH"), "{variables:?}");
        assert!(read_shell("/nonexistent/shell", home.path().as_os_str()).is_err());
    }
}
