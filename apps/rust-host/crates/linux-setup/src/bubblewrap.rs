//! 命令沙箱用的 bubblewrap：没装时要用户运行的命令。装没装、能不能用由宿主探测（`ftai_agent::sandbox::runner::availability`）。

/// 在这台机器上装 bubblewrap 的命令。
pub fn install_command() -> String {
    let os_release = std::fs::read_to_string("/etc/os-release").unwrap_or_default();
    install_command_for(&os_release, is_root())
}

/// 装好并让它生效的命令：宿主只在启动后探测一次，装完要重启后台服务。
pub fn fix_command() -> String {
    format!("{} && ftai restart", install_command())
}

/// 按 `/etc/os-release` 的 `ID` 与 `ID_LIKE` 选包管理器，认不出时用 apt（服务器上最常见）；root 不加 sudo（精简的系统里常常
/// 没有它）。
fn install_command_for(os_release: &str, root: bool) -> String {
    let ids: Vec<&str> = os_release
        .lines()
        .filter_map(|line| {
            line.strip_prefix("ID=")
                .or_else(|| line.strip_prefix("ID_LIKE="))
        })
        .flat_map(|value| value.trim_matches('"').split_whitespace())
        .collect();
    let has = |names: &[&str]| ids.iter().any(|id| names.contains(id));
    let command = if has(&["fedora", "rhel", "centos", "rocky", "almalinux", "amzn"]) {
        "dnf install -y bubblewrap"
    } else if has(&["suse", "opensuse", "sles"]) {
        "zypper install -y bubblewrap"
    } else if has(&["arch"]) {
        "pacman -S --noconfirm bubblewrap"
    } else if has(&["alpine"]) {
        "apk add bubblewrap"
    } else {
        "apt install -y bubblewrap"
    };
    if root {
        command.to_owned()
    } else {
        format!("sudo {command}")
    }
}

fn is_root() -> bool {
    #[cfg(unix)]
    {
        // SAFETY: geteuid 没有前置条件，总是成功
        unsafe { libc::geteuid() == 0 }
    }
    #[cfg(not(unix))]
    {
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 安装命令按发行版选包管理器（先看 ID，再看 ID_LIKE），认不出时用 apt；root 不加 sudo。
    #[test]
    fn bubblewrap_is_installed_with_the_distribution_package_manager() {
        for (os_release, root, command) in [
            (
                "NAME=\"Ubuntu\"\nID=ubuntu\nID_LIKE=debian\n",
                false,
                "sudo apt install -y bubblewrap",
            ),
            (
                "ID=\"rocky\"\nID_LIKE=\"rhel centos fedora\"\n",
                false,
                "sudo dnf install -y bubblewrap",
            ),
            (
                "ID=\"opensuse-leap\"\nID_LIKE=\"suse opensuse\"\n",
                true,
                "zypper install -y bubblewrap",
            ),
            ("ID=alpine\n", true, "apk add bubblewrap"),
            ("", true, "apt install -y bubblewrap"),
        ] {
            assert_eq!(install_command_for(os_release, root), command);
        }
    }
}
