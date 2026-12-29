//! `ftai app --profile <名> [--preset <预设>] [-- 参数...]`：给外部应用拉起只装这个 profile 的插件的应用进程，`--` 之后的参数
//! 交给插件（`ctx.cmdlineArgs`），本进程的 stdin、stdout、stderr 接到插件（同 dsh 的 `dsh --profile <名> --stdio`）。宿主一侧见
//! crates/plugin-host/src/apps.rs，项目规格文档 的「外部应用」。
//!
//! - `--preset`：这个应用建的、续上的会话用的权限预设（同一用户的本机进程可以指定，包括完全访问）。不给时不动，新会话
//!   照旧是核心的默认预设；没人应答的审批照旧拒绝，除非插件代答。
//!
//! - 退出码是插件调 `ctx.appExit` 给的；有插件没加载起来、应用进程崩溃时是 1（崩溃不重启，外部应用要重连就重新拉起）；
//!   参数错是 2；Ctrl-C 或 SIGTERM 是 130，宿主随即结束应用进程。
//! - 跑着时经 `host.attend` 让宿主照常运行，同 `ftai run`。
//! - stdin 读到结尾时关掉应用的 stdin，插件还能接着写完；stdout 的下游先走了时结束应用、以 1 退出。

use std::io::{self, Write};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use serde_json::{Value, json};
use tokio::io::AsyncReadExt;

use crate::host::{CallError, Client};
use crate::messages::Text;

const STOPPED: u8 = 130;
const FAILED: u8 = 1;
/// 读 stdin 一次最多这么多字节，发一个 `app.input`。
const CHUNK: usize = 64 * 1024;

#[derive(Debug, PartialEq)]
pub struct AppArgs {
    pub profile: String,
    /// 这个应用的会话用的权限预设；认不认得由宿主核对。
    pub preset: Option<String>,
    /// `--` 之后的参数，原样交给插件。
    pub args: Vec<String>,
}

#[derive(Debug, PartialEq)]
pub enum BadArgs {
    /// 没给 `--profile`：用户 `plugins/` 里的插件已经在后台服务的插件进程里跑，再起一份会重复注册。
    MissingProfile,
    #[allow(dead_code)]
    UnknownOption(String),
    MissingValue(String),
    /// 交给插件的参数写在了 `--` 之前。
    StrayArgs(Vec<String>),
}

/// 从 `clap::ArgMatches` 构造 [`AppArgs`]，校验必填项与空值。
pub fn from_matches(matches: &clap::ArgMatches) -> Result<AppArgs, BadArgs> {
    let stray: Vec<String> = matches
        .get_many::<String>("stray")
        .into_iter()
        .flatten()
        .cloned()
        .collect();
    if !stray.is_empty() {
        return Err(BadArgs::StrayArgs(stray));
    }
    let profile = matches
        .get_one::<String>("profile")
        .filter(|value| !value.is_empty())
        .cloned()
        .ok_or(BadArgs::MissingProfile)?;
    let preset = matches.get_one::<String>("preset").cloned();
    if preset.as_deref() == Some("") {
        return Err(BadArgs::MissingValue("--preset".into()));
    }
    let args = matches
        .get_many::<String>("args")
        .into_iter()
        .flatten()
        .cloned()
        .collect();
    Ok(AppArgs {
        profile,
        preset,
        args,
    })
}

/// 跑应用直到它退出，返回退出码。
pub async fn app(text: Text, args: AppArgs) -> u8 {
    let mut interruption = super::interruption();
    let connected = tokio::select! {
        connected = super::connect(text) => connected,
        () = super::interrupted(&mut interruption) => return STOPPED,
    };
    let client = match connected {
        Ok((_, client)) => client,
        Err(error) => return fail(text, &super::failure_reason(text, &error)),
    };
    let cwd = match std::env::current_dir() {
        Ok(cwd) => cwd,
        Err(error) => return fail(text, &error.to_string()),
    };
    tokio::select! {
        code = drive(text, &client, &args, &cwd) => code,
        // 丢掉订阅即取消：宿主结束应用进程
        () = super::interrupted(&mut interruption) => STOPPED,
    }
}

/// `ftai` 自己的环境变量。宿主协议是 JSON，名字或值不是 UTF-8 的那几项交不过去，略掉。
fn caller_env() -> serde_json::Map<String, Value> {
    std::env::vars_os()
        .filter_map(|(key, value)| Some((key.into_string().ok()?, value.into_string().ok()?)))
        .map(|(key, value)| (key, Value::String(value)))
        .collect()
}

fn fail(text: Text, message: &str) -> u8 {
    eprintln!("{}", text.failed(message));
    FAILED
}

async fn drive(text: Text, client: &Client, args: &AppArgs, cwd: &std::path::Path) -> u8 {
    // 先拿着：应用跑着时宿主按有人在用运行
    let mut attend = client.subscribe("host.attend", Value::Null);
    match attend.next().await {
        Some(Ok(_)) => {}
        Some(Err(error)) => return fail(text, &super::explain(text, &error)),
        None => return fail(text, &text.disconnected()),
    }
    // 环境交给应用的插件进程，同 dsh 进程继承调用方的：外部应用经它告诉插件运行的参数（如 Open Design 的 `OD_*`）
    let mut params = json!({
        "profile": args.profile,
        "args": args.args,
        "cwd": cwd.to_string_lossy(),
        "env": caller_env(),
    });
    if let Some(preset) = &args.preset {
        params["preset"] = preset.as_str().into();
    }
    let mut app = client.subscribe("app.open", params);
    let id = match app.next().await {
        Some(Ok(item)) if item["type"] == "opened" => item["id"].clone(),
        Some(Ok(item)) => return fail(text, &format!("unexpected {item}")),
        Some(Err(error)) => return fail(text, &opening_failed(text, &args.profile, &error)),
        None => return fail(text, &text.disconnected()),
    };
    let input = forward_stdin(client, &id);
    tokio::pin!(input);
    let mut reading = true;
    loop {
        let item = tokio::select! {
            item = app.next() => item,
            () = &mut input, if reading => {
                reading = false;
                continue;
            }
        };
        let item = match item {
            Some(Ok(item)) => item,
            Some(Err(error)) => return fail(text, &super::explain(text, &error)),
            None => return fail(text, &text.disconnected()),
        };
        match item["type"].as_str() {
            Some("stdout") => {
                let data = decode(&item);
                let mut stdout = io::stdout().lock();
                // 下游先走了：没人读了，丢掉订阅结束应用
                if stdout
                    .write_all(&data)
                    .and_then(|()| stdout.flush())
                    .is_err()
                {
                    return FAILED;
                }
            }
            Some("stderr") => {
                let mut stderr = io::stderr().lock();
                let _ = stderr.write_all(&decode(&item));
                let _ = stderr.flush();
            }
            Some("failed") => {
                for failure in item["failures"].as_array().into_iter().flatten() {
                    eprintln!(
                        "{}",
                        text.plugin_not_loaded(
                            failure["name"].as_str().unwrap_or_default(),
                            failure["code"].as_str().unwrap_or_default(),
                            failure["message"].as_str().unwrap_or_default(),
                        )
                    );
                }
            }
            Some("exit") => return exit_code(item["code"].as_i64().unwrap_or(1)),
            _ => {}
        }
    }
}

/// 打不开应用的原因：profile 不存在时说清是哪个目录；预设认不出时列出认得的。
fn opening_failed(text: Text, profile: &str, error: &CallError) -> String {
    match error {
        CallError::Remote { code, .. } if code == "profile/not-found" => {
            text.profile_not_found(profile)
        }
        CallError::Remote { code, details, .. } if code == "permission/unknown-preset" => {
            let available: Vec<&str> = details["available"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .collect();
            text.unknown_preset(details["preset"].as_str().unwrap_or_default(), &available)
        }
        error => super::explain(text, error),
    }
}

fn decode(item: &Value) -> Vec<u8> {
    STANDARD
        .decode(item["data"].as_str().unwrap_or_default())
        .unwrap_or_default()
}

/// 退出码只有 0～255：超出的（负数、太大）按失败。
fn exit_code(code: i64) -> u8 {
    u8::try_from(code).unwrap_or(FAILED)
}

/// 把 stdin 按读到的块依次写进应用，读到结尾时关掉应用的 stdin。等上一个答复再发下一个，顺序不乱。
async fn forward_stdin(client: &Client, id: &Value) {
    let mut stdin = tokio::io::stdin();
    let mut buffer = vec![0; CHUNK];
    loop {
        match stdin.read(&mut buffer).await {
            Ok(0) | Err(_) => break,
            Ok(read) => {
                let data = STANDARD.encode(&buffer[..read]);
                if client
                    .call("app.input", json!({ "id": id, "data": data }))
                    .await
                    .is_err()
                {
                    return;
                }
            }
        }
    }
    let _ = client.call("app.closeInput", json!({ "id": id })).await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exit_codes_outside_a_byte_are_failures() {
        assert_eq!(exit_code(0), 0);
        assert_eq!(exit_code(3), 3);
        assert_eq!(exit_code(-1), FAILED);
        assert_eq!(exit_code(300), FAILED);
    }
}
