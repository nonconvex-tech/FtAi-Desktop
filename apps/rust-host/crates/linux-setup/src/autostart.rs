//! 开机自动运行（Linux）：把 `ftai serve` 登记成 systemd 用户服务 `ftai.service`，开机后后台服务自己起来，远程控制随之恢复。
//!
//! - 只在 `ftai remote-control on` 时经用户同意才设置（终端里问，脚本里用 `--autostart`；`ftai setup` 不问，运行它即算同意），
//!   `ftai remote-control off` 时撤掉：开机自启只为远程控制服务，不单独成一个概念。
//! - 用的是用户级 systemd（`systemctl --user`），不要 root；普通用户与 root 同一套写法。用户级服务默认只在用户登录期间运行，
//!   开机后要它自己起来还得开启 linger（`loginctl enable-linger`）。有的系统允许用户给自己开（polkit），不允许时把要用 sudo
//!   运行的命令告诉用户，不在这里调 sudo：读输入的线程一直占着终端，与 sudo 抢输入。
//! - 服务的 `ExecStart` 写 `ftai` 的真实位置：安装脚本装在固定目录，升级后位置不变。启动环境里的 `FTAI_*` 照抄进服务：
//!   后台服务由它拉起时用的就是这些设置，`FTAI_HOST_HOME` 不同更会是另一个数据目录。
//! - 服务文件要与现在这份安装会写的一模一样才算设置过（[`state`]）：指向另一份安装、或启动环境变了的都算没设置，重新设置
//!   时改写并重启。同一个数据目录上的两份安装不会互相替换后台服务（宿主的 daemon.rs），服务指着旧的那一份就永远拉不起
//!   现在这一份。
//! - `KillMode=process`：停服务只停 `ftai serve`，不连带结束它拉起的后台服务。`ftai stop` 先停服务再停后台服务，否则
//!   `ftai serve` 几秒后又把后台服务拉起来；服务仍启用着，下次开机照常起来。
//! - 设置过不等于开机就能起来：状态里另看 linger 开没开、服务此刻在不在跑（[`State::On`]）。
//! - 没有 systemd 的机器（容器、未启用 systemd 的 WSL）不支持，开启远程控制时照旧提示重启后要重新拉起。

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

/// 设置开机自动运行的命令：没设置过、或设置的是另一份安装时让用户运行它。
pub const ENABLE_COMMAND: &str = "ftai remote on --autostart";

/// 宿主给自己的子进程标的 pid（`ftai_host::HOST_PID_ENV`），每次启动都不同，不是启动设置，不写进服务。
const HOST_PID_ENV: &str = "FTAI_HOST_PID";

/// 服务名，也是 `~/.config/systemd/user/` 下的文件名。
pub const UNIT: &str = "ftai.service";

/// 开机自动运行此刻的情况。
pub enum State {
    /// 这台机器用不了用户级 systemd。
    Unsupported,
    Off,
    /// 设置过。`linger` 是 linger 没开时要用户用 sudo 运行的命令：没开时重启后要等用户登录才起来，服务器上等于不会起来。
    /// `running` 是服务此刻在跑：`ftai serve` 让给另一份安装、反复失败被 systemd 放弃、被停掉时不在跑。
    On {
        linger: Option<String>,
        running: bool,
    },
}

/// 设置之后 linger 的情况。
pub enum Linger {
    /// 已经开着，或这次开上了。
    On,
    /// 开不了，要用户用 sudo 运行这条命令。
    NeedsSudo(String),
}

pub fn state() -> State {
    if !supported() {
        return State::Unsupported;
    }
    let enabled = systemctl(&["is-enabled", UNIT]).is_ok_and(|output| output.trim() == "enabled");
    // 服务文件是别的安装写的，或这份安装的启动环境已经不同：算没设置（见模块说明）
    let current = desired().is_ok_and(|(path, unit)| {
        std::fs::read_to_string(path).is_ok_and(|written| written == unit)
    });
    if !(enabled && current) {
        return State::Off;
    }
    let user = user_name();
    State::On {
        linger: (!lingering(&user)).then(|| sudo_enable_linger(&user)),
        running: systemctl(&["is-active", UNIT]).is_ok_and(|output| output.trim() == "active"),
    }
}

/// 服务文件的位置，与现在这份安装会写进去的内容。命令行工具与宿主都会问，两者在同一个目录里，服务跑的总是那里的 `ftai`。
fn desired() -> anyhow::Result<(PathBuf, String)> {
    let exe = std::env::current_exe()?;
    let ftai = exe.canonicalize().unwrap_or(exe).with_file_name("ftai");
    Ok((
        unit_path()?,
        unit(&ftai, &launch_variables(std::env::vars())),
    ))
}

/// 启动环境里要照抄进服务的变量。
fn launch_variables(all: impl Iterator<Item = (String, String)>) -> Vec<(String, String)> {
    all.filter(|(name, _)| name.starts_with("FTAI_") && name != HOST_PID_ENV)
        .collect()
}

/// 停掉服务（不删、不停用），返回它是不是启用着（下次开机还会起来）。服务里的 `ftai serve` 守着后台服务，不先停它，后台服务
/// 停下几秒后就被它重新拉起：`ftai stop` 停后台服务之前、`ftai setup` 改用这一份安装之前（免得它在换手的间隙把那一份重新
/// 拉起）都先停它。没设置过、用不了 systemd 时什么也不做。
pub fn stop() -> anyhow::Result<bool> {
    if !supported() || !unit_path()?.exists() {
        return Ok(false);
    }
    systemctl(&["stop", UNIT])?;
    Ok(systemctl(&["is-enabled", UNIT]).is_ok_and(|output| output.trim() == "enabled"))
}

/// 若已为当前安装配置了开机自启 systemd 用户服务，则通过 systemd 启动它；返回是否已由 systemd 启动。
pub fn start_if_enabled() -> anyhow::Result<bool> {
    if !matches!(state(), State::On { .. }) {
        return Ok(false);
    }
    systemctl(&["start", UNIT])?;
    Ok(true)
}

/// 能不能用用户级 systemd：在 Linux 上、系统由 systemd 启动、连得上当前用户的 systemd。`su` 进来没有登录会话时连不上。
fn supported() -> bool {
    cfg!(target_os = "linux")
        && Path::new("/run/systemd/system").is_dir()
        && systemctl(&["show-environment"]).is_ok()
}

/// 写入并启用服务，随即启动；再确保 linger 开着。服务已经在跑（照着旧的服务文件）时重启它，换成这一份。
pub fn enable() -> anyhow::Result<Linger> {
    let (path, unit) = desired()?;
    std::fs::create_dir_all(path.parent().expect("the unit path has a parent"))?;
    std::fs::write(&path, unit)?;
    systemctl(&["daemon-reload"])?;
    systemctl(&["enable", UNIT])?;
    systemctl(&["restart", UNIT])?;
    Ok(linger())
}

/// 停用并删掉服务。没设置过时什么也不做。
pub fn disable() -> anyhow::Result<bool> {
    let path = unit_path()?;
    if !path.exists() {
        return Ok(false);
    }
    // 服务已经被用户自己停用、删掉时 disable 会失败，不要紧：接着删文件
    let _ = systemctl(&["disable", "--now", UNIT]);
    std::fs::remove_file(&path)?;
    systemctl(&["daemon-reload"])?;
    Ok(true)
}

/// linger 没开时先试着自己开（有 polkit 时用户可以给自己开），开不了就给出 sudo 的命令。
fn linger() -> Linger {
    let user = user_name();
    if lingering(&user) {
        return Linger::On;
    }
    let enabled = Command::new("loginctl")
        .args(["enable-linger", &user])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|status| status.success());
    if enabled {
        Linger::On
    } else {
        Linger::NeedsSudo(sudo_enable_linger(&user))
    }
}

fn lingering(user: &str) -> bool {
    Command::new("loginctl")
        .args(["show-user", user, "--property=Linger", "--value"])
        .stdin(Stdio::null())
        .output()
        .is_ok_and(|output| String::from_utf8_lossy(&output.stdout).trim() == "yes")
}

fn sudo_enable_linger(user: &str) -> String {
    format!("sudo loginctl enable-linger {user}")
}

/// 当前用户名：取 `USER`，没有时（如在服务里）问 `id -un`。
fn user_name() -> String {
    if let Ok(user) = std::env::var("USER")
        && !user.is_empty()
    {
        return user;
    }
    Command::new("id")
        .arg("-un")
        .output()
        .map(|output| String::from_utf8_lossy(&output.stdout).trim().to_owned())
        .unwrap_or_default()
}

/// 服务文件的位置：`$XDG_CONFIG_HOME/systemd/user/ftai.service`，没设时在 `~/.config` 下（systemd 的约定）。
fn unit_path() -> anyhow::Result<PathBuf> {
    let config = match std::env::var_os("XDG_CONFIG_HOME").filter(|value| !value.is_empty()) {
        Some(config) => PathBuf::from(config),
        None => PathBuf::from(
            std::env::var_os("HOME").ok_or_else(|| anyhow::anyhow!("HOME is not set"))?,
        )
        .join(".config"),
    };
    Ok(config.join("systemd").join("user").join(UNIT))
}

/// 跑一条 `systemctl --user`，成功时返回 stdout，失败时把 stderr 当作错误。不给它 stdin：读输入的线程占着终端。
fn systemctl(args: &[&str]) -> anyhow::Result<String> {
    let output = Command::new("systemctl")
        .arg("--user")
        .args(args)
        .stdin(Stdio::null())
        .output()?;
    if output.status.success() {
        Ok(String::from_utf8_lossy(&output.stdout).into_owned())
    } else {
        anyhow::bail!(
            "systemctl --user {}: {}",
            args.join(" "),
            String::from_utf8_lossy(&output.stderr).trim()
        )
    }
}

/// 服务文件的内容。路径与变量值按 systemd 的规则加引号：含空格、引号、反斜杠或 `%` 时转义，免得被拆开或当成说明符。
fn unit(exe: &Path, variables: &[(String, String)]) -> String {
    let mut unit = String::from(
        "# 由 ftai remote-control on 生成，ftai remote-control off 时删除\n\
         [Unit]\n\
         Description=FtAi\n\
         \n\
         [Service]\n",
    );
    for (name, value) in variables {
        unit.push_str(&format!(
            "Environment={}\n",
            quote(&format!("{name}={value}"))
        ));
    }
    unit.push_str(&format!(
        "ExecStart={} serve\n\
         Restart=on-failure\n\
         KillMode=process\n\
         \n\
         [Install]\n\
         WantedBy=default.target\n",
        quote(&exe.to_string_lossy())
    ));
    unit
}

/// systemd 的引号：值里有空格、引号、反斜杠或 `%` 时整体加双引号，反斜杠与双引号转义，`%` 写成 `%%`。
fn quote(value: &str) -> String {
    let escaped = value.replace('%', "%%");
    if escaped.contains([' ', '"', '\\', '\'']) || escaped != value {
        format!("\"{}\"", escaped.replace('\\', "\\\\").replace('"', "\\\""))
    } else {
        escaped
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_unit_runs_ftai_serve_with_the_same_ftai_variables() {
        let unit = unit(
            Path::new("/home/u/.local/share/ftai/ftai"),
            &[("FTAI_HOST_HOME".into(), "/data/my ftai".into())],
        );
        assert!(unit.contains("ExecStart=/home/u/.local/share/ftai/ftai serve\n"));
        assert!(unit.contains("Environment=\"FTAI_HOST_HOME=/data/my ftai\"\n"));
        assert!(unit.contains("KillMode=process\n"));
        assert!(unit.contains("WantedBy=default.target\n"));
    }

    /// 宿主自己与它的子进程里多一个 FTAI_HOST_PID：不算启动设置，否则宿主总以为服务文件不是自己这份安装写的。
    #[test]
    fn the_host_pid_is_not_a_launch_setting() {
        let variables = ["FTAI_HOST_HOME", "FTAI_HOST_PID", "PATH"]
            .map(|name| (name.to_owned(), "x".to_owned()));
        assert_eq!(
            launch_variables(variables.into_iter()),
            [("FTAI_HOST_HOME".to_owned(), "x".to_owned())]
        );
    }

    #[test]
    fn values_are_quoted_for_systemd() {
        assert_eq!(quote("/opt/ftai/ftai"), "/opt/ftai/ftai");
        assert_eq!(quote("/opt/my ftai/ftai"), "\"/opt/my ftai/ftai\"");
        assert_eq!(quote("A=50%"), "\"A=50%%\"");
        assert_eq!(quote("A=\"x\"\\y"), "\"A=\\\"x\\\"\\\\y\"");
    }
}
