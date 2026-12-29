//! `ftai doctor`：一站式环境体检，将原本散落在 `status` / `setup` 里的底层系统排查收拢到这里，
//! 每发现一项问题都在底部给出可直接复制执行的修复命令。

use std::process::ExitCode;

use serde_json::{Value, json};

use crate::autostart;
use crate::complete;
use crate::flow::{self, account, remote};
use crate::help::display_width;
use crate::host::{self, Launched};
use crate::messages::{Lang, Text};
use crate::models;
use crate::style::Tone;

struct CheckRow {
    label: &'static str,
    tone: Tone,
    detail: String,
}

struct Fix {
    title: String,
    command: String,
}

fn restart_title(text: Text) -> String {
    if text.desktop() {
        pick(text.lang(), "重启 FtAi Desktop", "Restart FtAi Desktop").into()
    } else {
        pick(
            text.lang(),
            "重启后台服务",
            "Restart the background service",
        )
        .into()
    }
}

/// 运行完整诊断并输出检查报告与修复建议。只读操作，不会自动拉起未运行的服务。
pub async fn run(text: Text, version: &str) -> anyhow::Result<ExitCode> {
    let lang = text.lang();
    let mut rows: Vec<CheckRow> = Vec::new();
    let mut fixes: Vec<Fix> = Vec::new();

    // 1. 安装与可执行文件
    match host::binary() {
        Ok(path) => {
            let dir = path
                .parent()
                .map(|p| p.display().to_string())
                .unwrap_or_default();
            rows.push(CheckRow {
                label: pick(lang, "安装版本", "Installation"),
                tone: Tone::Good,
                detail: format!("ftai {version} ({dir})"),
            });
        }
        Err(err) => {
            rows.push(CheckRow {
                label: pick(lang, "安装版本", "Installation"),
                tone: Tone::Bad,
                detail: format!("{err}"),
            });
        }
    }

    // 2. 后台服务状态（只查不拉起）
    let mut client = None;
    match host::find().await {
        Ok(Some(Launched::Ready(ep))) => {
            rows.push(CheckRow {
                label: text.service(),
                tone: Tone::Good,
                detail: pick(lang, "运行中", "running").to_owned() + &format!(" (PID {})", ep.pid),
            });
            match host::Client::connect(&ep).await {
                Ok(c) => client = Some(c),
                Err(err) => {
                    rows.push(CheckRow {
                        label: pick(lang, "服务连接", "Service connection"),
                        tone: Tone::Bad,
                        detail: format!("{err}"),
                    });
                    fixes.push(Fix {
                        title: restart_title(text),
                        command: "ftai restart".into(),
                    });
                }
            }
        }
        Ok(Some(Launched::Occupied(occ))) => {
            rows.push(CheckRow {
                label: text.service(),
                tone: Tone::Warn,
                detail: match lang {
                    Lang::Zh => format!("数据目录正由另一份安装使用（{}）", occ.executable),
                    Lang::En => format!(
                        "Data directory is in use by another install ({})",
                        occ.executable
                    ),
                },
            });
            // 桌面端不在命令行里换手，退出另一份即可
            if !text.desktop() {
                fixes.push(Fix {
                    title: pick(lang, "切换到当前安装", "Switch to this installation").into(),
                    command: "ftai setup".into(),
                });
            }
        }
        Ok(None) => {
            rows.push(CheckRow {
                label: text.service(),
                tone: Tone::Warn,
                detail: pick(lang, "未运行", "not running").into(),
            });
            fixes.push(Fix {
                title: if text.desktop() {
                    pick(lang, "打开 FtAi Desktop", "Open FtAi Desktop").into()
                } else {
                    pick(lang, "启动后台服务", "Start the background service").into()
                },
                command: "ftai start".into(),
            });
        }
        Err(err) => {
            rows.push(CheckRow {
                label: text.service(),
                tone: Tone::Bad,
                detail: format!("{err:#}"),
            });
        }
    }

    // 3~6. 仅在后台服务可连通时检查账号、模型、远程控制、沙箱
    if let Some(client) = &client {
        // 3. 账号与附加凭据
        match flow::pushed(&mut client.subscribe("ftaiAccount.watch", Value::Null)).await {
            Ok(acct) => match flow::signed_in_name(&acct) {
                Some(name) if flow::sign_in_is_stale(&acct) => {
                    rows.push(CheckRow {
                        label: pick(lang, "当前账号", "Account"),
                        tone: Tone::Warn,
                        detail: match lang {
                            Lang::Zh => format!("{name}（暂时无法连接账号服务）"),
                            Lang::En => format!("{name} (account service unavailable)"),
                        },
                    });
                }
                Some(name) => {
                    rows.push(CheckRow {
                        label: pick(lang, "当前账号", "Account"),
                        tone: Tone::Good,
                        detail: name,
                    });
                }
                None => {
                    rows.push(CheckRow {
                        label: pick(lang, "当前账号", "Account"),
                        tone: Tone::Warn,
                        detail: pick(lang, "未登录", "not signed in").into(),
                    });
                    fixes.push(Fix {
                        title: pick(lang, "登录 FtAi 账号", "Sign in to FtAi").into(),
                        command: "ftai login".into(),
                    });
                }
            },
            Err(err) => {
                rows.push(CheckRow {
                    label: pick(lang, "当前账号", "Account"),
                    tone: Tone::Bad,
                    detail: format!("{err:#}"),
                });
            }
        }

        // 账号扩展状态行（如模型凭据 Key）
        if let Ok(mut lines) = client
            .call(
                "ftaiAccount.statusLines",
                json!({ "lang": account::lang_code(lang) }),
            )
            .await
            && let Some(items) = lines.as_array_mut()
        {
            for item in items {
                let (tone, detail) = match item.get_mut("error") {
                    Some(error) if error.is_object() => {
                        let reason = super::explain(text, &host::CallError::remote(error));
                        (Tone::Warn, reason)
                    }
                    _ => (
                        Tone::Good,
                        item["detail"].as_str().unwrap_or_default().to_owned(),
                    ),
                };
                if let Some(label) = item["label"].as_str() {
                    rows.push(CheckRow {
                        label: leak_known_or_fallback(label, lang),
                        tone,
                        detail,
                    });
                }
            }
        }

        // 4. 可用模型
        if let Ok(catalog) = models::fetch_now(client).await {
            let count = catalog.total_models();
            if count > 0 {
                let default_str = catalog
                    .effective_default()
                    .map(|d| format!("（默认 {}）", d.model))
                    .unwrap_or_default();
                let en_default = catalog
                    .effective_default()
                    .map(|d| format!(" (default: {})", d.model))
                    .unwrap_or_default();
                rows.push(CheckRow {
                    label: pick(lang, "可用模型", "Models"),
                    tone: Tone::Good,
                    detail: match lang {
                        Lang::Zh => format!("{count} 个可用{default_str}"),
                        Lang::En => format!("{count} available{en_default}"),
                    },
                });
            } else {
                rows.push(CheckRow {
                    label: pick(lang, "可用模型", "Models"),
                    tone: Tone::Warn,
                    detail: pick(lang, "暂未加载到可用模型", "no models loaded").into(),
                });
            }
        }

        // 5. 远程控制
        match remote::state(client).await {
            Ok(rc) => {
                let enabled = rc["enabled"].as_bool().unwrap_or_default();
                let conn = rc["connection"].as_str().unwrap_or_default();
                let devices = rc["trustedDevices"].as_array().map_or(0, Vec::len);
                if !enabled {
                    rows.push(CheckRow {
                        label: pick(lang, "远程控制", "Remote control"),
                        tone: Tone::Dim,
                        detail: pick(lang, "未开启", "off").into(),
                    });
                } else {
                    let (tone, detail) = match conn {
                        "connected" => (
                            Tone::Good,
                            match lang {
                                Lang::Zh => format!("已连接（已配对 {devices} 台设备）"),
                                Lang::En => format!("connected ({devices} paired)"),
                            },
                        ),
                        "connecting" => (Tone::Warn, pick(lang, "连接中", "connecting").into()),
                        "replaced" => (
                            Tone::Warn,
                            pick(
                                lang,
                                "连接被同一设备的另一实例占用",
                                "held by another instance of this device",
                            )
                            .into(),
                        ),
                        "paused" => (Tone::Warn, text.remote_paused().into()),
                        _ => (
                            Tone::Bad,
                            pick(lang, "未连接（将自动重试）", "disconnected (retrying)").into(),
                        ),
                    };
                    rows.push(CheckRow {
                        label: pick(lang, "远程控制", "Remote control"),
                        tone,
                        detail,
                    });
                }
            }
            Err(err) => {
                rows.push(CheckRow {
                    label: pick(lang, "远程控制", "Remote control"),
                    tone: Tone::Warn,
                    detail: super::explain(text, &err),
                });
            }
        }

        // 6. 命令沙箱（Linux）
        if let Ok(host_status) = client.call("host.status", Value::Null).await {
            let sandbox = host_status["commandSandbox"].as_str().unwrap_or_default();
            match sandbox {
                "ready" => rows.push(CheckRow {
                    label: pick(lang, "命令沙箱", "Command sandbox"),
                    tone: Tone::Good,
                    detail: pick(lang, "已启用", "enabled").into(),
                }),
                "missing" => {
                    let os_release = std::fs::read_to_string("/etc/os-release").unwrap_or_default();
                    let install_cmd = remote::install_bubblewrap(&os_release, is_root());
                    rows.push(CheckRow {
                        label: pick(lang, "命令沙箱", "Command sandbox"),
                        tone: Tone::Warn,
                        detail: pick(
                            lang,
                            "未安装（远程执行命令前需逐条确认）",
                            "not installed (remote commands require confirmation)",
                        )
                        .into(),
                    });
                    fixes.push(Fix {
                        title: pick(
                            lang,
                            "安装命令沙箱保护并重启服务",
                            "Install command sandbox (bubblewrap) and restart",
                        )
                        .into(),
                        command: format!("{install_cmd} && ftai restart"),
                    });
                }
                "unusable" => {
                    rows.push(CheckRow {
                        label: pick(lang, "命令沙箱", "Command sandbox"),
                        tone: Tone::Warn,
                        detail: pick(
                            lang,
                            "不可用（容器或系统限制了非特权命名空间）",
                            "unavailable (container or restricted user namespaces)",
                        )
                        .into(),
                    });
                    fixes.push(Fix {
                        title: pick(lang, "排查沙箱不可用原因", "Inspect why bubblewrap failed")
                            .into(),
                        command: "bwrap --ro-bind / / true".into(),
                    });
                }
                _ => {}
            }
        }
    }

    // 7. Linux 开机自启
    if cfg!(target_os = "linux") {
        if let Ok(state) = tokio::task::spawn_blocking(autostart::state).await {
            match state {
                autostart::State::Unsupported => rows.push(CheckRow {
                    label: pick(lang, "开机自启", "Autostart"),
                    tone: Tone::Dim,
                    detail: pick(lang, "当前环境不支持 systemd 用户服务", "no user systemd").into(),
                }),
                autostart::State::Off => rows.push(CheckRow {
                    label: pick(lang, "开机自启", "Autostart"),
                    tone: Tone::Dim,
                    detail: pick(lang, "未开启", "off").into(),
                }),
                autostart::State::On { running: false, .. } => {
                    rows.push(CheckRow {
                        label: pick(lang, "开机自启", "Autostart"),
                        tone: Tone::Warn,
                        detail: pick(
                            lang,
                            "已配置，但服务当前未运行",
                            "configured, service stopped",
                        )
                        .into(),
                    });
                    fixes.push(Fix {
                        title: pick(lang, "重启后台服务", "Start the service").into(),
                        command: "ftai restart".into(),
                    });
                }
                autostart::State::On {
                    linger: Some(cmd), ..
                } => {
                    rows.push(CheckRow {
                        label: pick(lang, "开机自启", "Autostart"),
                        tone: Tone::Warn,
                        detail: pick(
                            lang,
                            "已配置，但重启无人登录时不会自动拉起",
                            "configured, but requires linger to run after reboot",
                        )
                        .into(),
                    });
                    fixes.push(Fix {
                        title: pick(lang, "开启后台驻留权限", "Enable user linger").into(),
                        command: cmd,
                    });
                }
                autostart::State::On { .. } => rows.push(CheckRow {
                    label: pick(lang, "开机自启", "Autostart"),
                    tone: Tone::Good,
                    detail: pick(lang, "已启用", "enabled").into(),
                }),
            }
        }
    }

    // 8. Shell Tab 补全检测
    match complete::detect_installed() {
        complete::InstallCheck::Installed(shell) => rows.push(CheckRow {
            label: pick(lang, "命令补全", "Tab completion"),
            tone: Tone::Good,
            detail: match lang {
                Lang::Zh => format!("已为 {} 配置", shell.name()),
                Lang::En => format!("installed for {}", shell.name()),
            },
        }),
        complete::InstallCheck::NotInstalled(shell) => {
            rows.push(CheckRow {
                label: pick(lang, "命令补全", "Tab completion"),
                tone: Tone::Warn,
                detail: match lang {
                    Lang::Zh => format!("尚未为 {} 开启", shell.name()),
                    Lang::En => format!("not configured for {}", shell.name()),
                },
            });
            fixes.push(Fix {
                title: pick(lang, "开启终端 Tab 命令补全", "Enable shell Tab completion").into(),
                command: "ftai completion install".into(),
            });
        }
        complete::InstallCheck::UnknownShell => rows.push(CheckRow {
            label: pick(lang, "命令补全", "Tab completion"),
            tone: Tone::Dim,
            detail: pick(
                lang,
                "未识别当前终端（可手动指定 --shell bash|zsh|fish）",
                "shell not detected (use --shell bash|zsh|fish)",
            )
            .into(),
        }),
    }

    say!("{}", render_report(text, &rows, &fixes));
    let has_error = rows.iter().any(|r| r.tone == Tone::Bad);
    Ok(if has_error {
        ExitCode::FAILURE
    } else {
        ExitCode::SUCCESS
    })
}

fn render_report(text: Text, rows: &[CheckRow], fixes: &[Fix]) -> String {
    let s = text.style();
    let lang = text.lang();
    let mut out = format!("{}\n\n", s.bold(pick(lang, "FtAi 环境诊断", "FtAi Doctor")));

    let label_col = rows
        .iter()
        .map(|r| display_width(r.label))
        .max()
        .unwrap_or(10)
        + 3;

    for row in rows {
        let gap = " ".repeat(label_col.saturating_sub(display_width(row.label)).max(2));
        let mark = match row.tone {
            Tone::Good => s.good("✓"),
            Tone::Warn => s.warn("!"),
            Tone::Bad => s.bad("✗"),
            Tone::Dim => s.dim("–"),
        };
        out += &format!("  {}{gap}{mark} {}\n", s.bold(row.label), row.detail);
    }

    if fixes.is_empty() {
        out += &format!(
            "\n{}",
            s.good(pick(
                lang,
                "✓ 未发现问题，当前环境状态良好。",
                "✓ Everything looks good."
            ))
        );
    } else {
        out += &format!("\n{}:\n", s.bold(pick(lang, "修复建议", "Suggested fixes")));
        for (idx, fix) in fixes.iter().enumerate() {
            out += &format!(
                "  {}. {}:\n     {}\n",
                idx + 1,
                fix.title,
                s.accent(&fix.command)
            );
        }
    }
    out.trim_end().to_owned()
}

/// 扩展状态行标签来自宿主动态字符串，避免分配 `'static` 泄漏，映射到清晰标签。
fn leak_known_or_fallback(label: &str, lang: Lang) -> &'static str {
    let lower = label.to_ascii_lowercase();
    if lower.contains("key") || label.contains("凭据") || label.contains("密钥") {
        pick(lang, "模型凭据", "Model key")
    } else if lower.contains("proxy") || label.contains("代理") {
        pick(lang, "模型代理", "Model proxy")
    } else {
        pick(lang, "扩展状态", "Extension")
    }
}

fn pick(lang: Lang, zh: &'static str, en: &'static str) -> &'static str {
    match lang {
        Lang::Zh => zh,
        Lang::En => en,
    }
}

fn is_root() -> bool {
    #[cfg(unix)]
    {
        // SAFETY: geteuid 无前置条件
        unsafe { libc::geteuid() == 0 }
    }
    #[cfg(not(unix))]
    {
        false
    }
}
