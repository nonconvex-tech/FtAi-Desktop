//! `cu-cli` 的全部实现：解析命令、经 Unix socket（macOS）或 Named Pipe（Windows）收发、打印结果。

use cu_protocol::{
    ActionReport, AppClickParams, AppDragParams, AppFindParams, AppHoverParams, AppMenuParams,
    AppPerformActionParams, AppPressKeyParams, AppRestoreWindowParams, AppScrollParams,
    AppSetValueParams, AppStateParams, AppStateResult, AppTypeTextParams, AppWindowsResult,
    ClickVia, DEV_SOCKET_FILE_NAME, Foreground, JSONRPC_VERSION, PermissionKind,
    PermissionsRequestResult, Point, Request, Screenshot, ScreenshotParams, render_action,
    render_permissions_request, render_state,
};
use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Write};
#[cfg(target_os = "macos")]
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

const USAGE: &str = "\
用法：
  cu-cli [--socket <路径>] hello
  cu-cli [--socket <路径>] permissions
  cu-cli [--socket <路径>] permissions request <accessibility|screen_recording|input_monitoring>
  cu-cli [--socket <路径>] apps
  cu-cli [--socket <路径>] windows <bundle_id>
  cu-cli [--socket <路径>] state <bundle_id> [--window <id>] [--max <K>]
                                 [--screenshot [--max-edge <N>] [--out <jpg 路径>]] [--json]
  cu-cli [--socket <路径>] find <bundle_id> --window <id> [--role <角色>] [--text <文字>] [--limit <N>]
  cu-cli [--socket <路径>] restore <bundle_id> --window <id>
  cu-cli [--socket <路径>] click <bundle_id> --window <id> (--element <编号> | --x <点> --y <点>)
                                 [--button left|right|middle] [--count 1|2|3] [--via raw|foreground]
  cu-cli [--socket <路径>] action <bundle_id> --window <id> --element <编号> --action <AX 动作名>
  cu-cli [--socket <路径>] set-value <bundle_id> --window <id> --element <编号> --value <文字>
                                 [--allow-replace]
  cu-cli [--socket <路径>] type <bundle_id> --window <id> [--element <编号>] --text <文字>
                                 [--allow-replace]
  cu-cli [--socket <路径>] scroll <bundle_id> --window <id> --element <编号>
                                 --direction <up|down|left|right> [--amount <步数>]
  cu-cli [--socket <路径>] drag <bundle_id> --window <id>
                                 --from-x <点> --from-y <点> --to-x <点> --to-y <点>
  cu-cli [--socket <路径>] hover <bundle_id> --window <id> (--element <编号> | --x <点> --y <点>)
                                 [--dwell-ms <毫秒>]
  cu-cli [--socket <路径>] press-key <bundle_id> --window <id> --key <键名>
                                 [--modifiers cmd,shift]
  cu-cli [--socket <路径>] menu <bundle_id> --window <id> --path <菜单项> [--path <下一级>]
  cu-cli [--socket <路径>] raw <method> [params 的 JSON]

写动作（click、action、set-value、type、scroll、drag、hover、press-key、menu）都收
[--foreground auto|never]：不给就是 never，后台走不通、必须抢前台的那一步报 foreground_not_allowed。

坐标（--x、--y、--from-x/--from-y、--to-x/--to-y）是窗口内的点，与 state 里的元素位置同一套；
要屏幕坐标请用 raw。
scroll 的 --element 必填：滚哪个元素，先用 state 拿到编号。一个窗口里可能有好几个可滚区域，
服务层不替你挑。
滚动：--amount 滚几步，每步为可滚范围的 1/10；默认 1。没有可写的滚动条时退到后台滚轮
（一步 3 行），后台滚轮走不通再短抢前台。
drag、hover 投的是系统鼠标事件，真的会移动光标、按下左键，要短抢前台（--foreground auto），
做完把光标放回原位。hover 停留 --dwell-ms 毫秒（默认 800，最多 1500）后截图。
click 的 --count 2、3 是双击、三击；--via raw 跳过 AX 直接后台原始点击，--via foreground 直接短抢前台点。
press-key 的 --key 收单个可打印 ASCII 字符或 return/tab/escape/delete/space/left/right/up/down；
--modifiers 收 cmd、shift、alt、ctrl，用逗号分隔。
menu 的 --path 按出现顺序组成菜单路径，如 `--path 文件 --path 导出`。";

/// 开发版小程序的安装位置，与 `scripts/dev/dev-computer-use.mjs` 一致。
#[cfg(target_os = "macos")]
const DEV_APP: &str = "Library/Application Support/FtAi Computer Use Dev/FtAi Computer Use Dev.app";
/// Windows 开发版小程序的安装位置（相对于 `%LOCALAPPDATA%`），与 `scripts/dev/dev-computer-use.mjs` 一致。
#[cfg(target_os = "windows")]
const DEV_APP_WIN: &str = r"FtAi Computer Use Dev\ftai-computer-use.exe";
/// 拉起开发版之后，最多等多久 socket 能连上。无依据。
const LAUNCH_WAIT: Duration = Duration::from_secs(5);
/// 等一个回复最多多久：小程序处理一个请求最长约 15 秒（启动等待 5 秒 + 其余步骤 10 秒），
/// 这里多留余量，只为不无限挂住。无依据。
#[cfg_attr(all(target_os = "windows", not(test)), allow(dead_code))]
const REPLY_TIMEOUT: Duration = Duration::from_secs(30);

/// 一次调用要发的请求，以及拿到结果之后怎么打印。
enum Call {
    /// 结果原样打印成 JSON。
    Plain {
        method: String,
        params: Option<Value>,
    },
    State {
        params: AppStateParams,
        json: bool,
        out: Option<PathBuf>,
    },
    /// `permissions.request`：原始 JSON 照旧打印，另外在需要时补一行怎么做。
    PermissionRequest { kind: PermissionKind },
    /// 动作命令（点击、执行动作、写值、打字、滚动）：原始 JSON 照旧打印，
    /// 再追加一行动作回报的概括（走了哪条路、核对通过没有、回读到的值）。
    Action {
        method: String,
        params: Option<Value>,
    },
}

pub fn run() -> i32 {
    let mut args: Vec<String> = std::env::args().skip(1).collect();
    let mut socket = None;
    if args.first().map(String::as_str) == Some("--socket") {
        if args.len() < 2 {
            return usage_error("--socket 缺路径");
        }
        socket = Some(PathBuf::from(args.remove(1)));
        args.remove(0);
    }
    let command = match parse_command(&args) {
        Ok(command) => command,
        Err(message) => return usage_error(&message),
    };

    let (method, params) = match &command {
        Call::Plain { method, params } | Call::Action { method, params } => {
            (method.clone(), params.clone())
        }
        Call::State { params, .. } => (
            "app.state".to_string(),
            Some(serde_json::to_value(params).expect("参数能序列化")),
        ),
        Call::PermissionRequest { kind } => (
            "permissions.request".to_string(),
            Some(json!({ "kind": kind })),
        ),
    };
    let reply = match call(socket.as_deref(), &method, params) {
        Ok(reply) => reply,
        Err(message) => {
            eprintln!("cu-cli: {message}");
            return 1;
        }
    };
    if let Some(error) = reply.get("error") {
        eprintln!("{}", pretty(error));
        return 1;
    }
    let result = reply.get("result").cloned().unwrap_or(Value::Null);
    match command {
        Call::Plain { .. } => {
            println!("{}", pretty(&result));
            0
        }
        Call::State { json, out, .. } => {
            print_state(result, json, out.as_deref(), socket.as_deref())
        }
        Call::PermissionRequest { .. } => {
            // 先打原始 JSON：脚本与实机验收按 `granted`、`prompted`、`opened_settings`
            // 三个字段判断，补的这行只能是追加，不能替换掉它。
            println!("{}", pretty(&result));
            print_permission_hint(result);
            0
        }
        Call::Action { .. } => {
            // 与 permissions.request 同一做法：原始 JSON 先打，概括作为追加行。
            println!("{}", pretty(&result));
            print_action_summary(result);
            0
        }
    }
}

/// 补一行动作回报的概括，给人和模型看。
///
/// 结果形状不对只说明给不出概括，不该把这台命令判为失败：JSON 已经照原样打出去了。
fn print_action_summary(result: Value) {
    let Ok(report) = serde_json::from_value::<ActionReport>(result) else {
        return;
    };
    println!("{}", render_action(&report));
}

/// 补一行「怎么让权限生效」的说明。
///
/// 只有「没弹框、打开了系统设置、仍未授权」这一种情况需要说明：此时用户在设置页的列表里很可能
/// 找不到这个应用，光打开那一页没有用。已经授权时不必再说；系统刚弹过框时对话框自己在引导用户，
/// 再说一遍反而分散注意力。后两种情况什么都不打，不留空行。
fn print_permission_hint(result: Value) {
    let Ok(status) = serde_json::from_value::<PermissionsRequestResult>(result) else {
        // 结果形状不对只说明给不出提示，不该把这台命令判为失败：JSON 已经照原样打出去了。
        return;
    };
    let needs_manual_hint = !status.granted && !status.prompted && status.opened_settings;
    if needs_manual_hint {
        println!("{}", render_permissions_request(&status));
    }
}

fn usage_error(message: &str) -> i32 {
    eprintln!("cu-cli: {message}\n\n{USAGE}");
    2
}

fn parse_command(args: &[String]) -> Result<Call, String> {
    let (name, rest) = args.split_first().ok_or("缺命令")?;
    let plain = |method: &str, params: Option<Value>| {
        Ok(Call::Plain {
            method: method.to_string(),
            params,
        })
    };
    match name.as_str() {
        "hello" => plain("hello", None),
        "apps" => plain("apps.list", None),
        "permissions" => match rest {
            [] => plain("permissions.status", None),
            [request, kind] if request == "request" => {
                let kind: PermissionKind = serde_json::from_value(json!(kind))
                    .map_err(|_| format!("不认识的权限：{kind}"))?;
                Ok(Call::PermissionRequest { kind })
            }
            _ => Err("permissions 的参数不对".to_string()),
        },
        "windows" => match rest {
            [bundle_id] => plain("app.windows", Some(json!({ "bundle_id": bundle_id }))),
            _ => Err("windows 要一个包名".to_string()),
        },
        "state" => parse_state(rest),
        "find" => {
            let params = parse_find(rest)?;
            plain(
                "app.find",
                Some(serde_json::to_value(params).expect("参数能序列化")),
            )
        }
        "restore" => parse_restore(rest),
        "click" => parse_click(rest),
        "action" => parse_perform_action(rest),
        "set-value" => parse_set_value(rest),
        "type" => parse_type_text(rest),
        "scroll" => parse_scroll(rest),
        "drag" => parse_drag(rest),
        "hover" => parse_hover(rest),
        "press-key" => parse_press_key(rest),
        "menu" => parse_menu(rest),
        "raw" => match rest {
            [method] => plain(method, None),
            [method, params] => {
                let params: Value =
                    serde_json::from_str(params).map_err(|e| format!("params 不是 JSON：{e}"))?;
                plain(method, Some(params))
            }
            _ => Err("raw 要方法名与可选的 params".to_string()),
        },
        other => Err(format!("不认识的命令：{other}")),
    }
}

fn parse_state(args: &[String]) -> Result<Call, String> {
    let (bundle_id, mut flags) = split_positional(args)?;
    let mut params = AppStateParams {
        bundle_id,
        window_id: None,
        max_elements: None,
        screenshot: None,
    };
    let mut json = false;
    let mut out = None;
    while let Some(flag) = flags.next() {
        match flag.as_str() {
            "--window" => params.window_id = Some(number(&mut flags, flag)?),
            "--max" => params.max_elements = Some(number(&mut flags, flag)?),
            "--screenshot" => {
                params
                    .screenshot
                    .get_or_insert_with(ScreenshotParams::default);
            }
            // 给了长边上限或输出路径就意味着要截图。
            "--max-edge" => {
                params
                    .screenshot
                    .get_or_insert_with(ScreenshotParams::default)
                    .max_edge = Some(number(&mut flags, flag)?);
            }
            "--out" => {
                params
                    .screenshot
                    .get_or_insert_with(ScreenshotParams::default);
                out = Some(PathBuf::from(value(&mut flags, flag)?));
            }
            "--json" => json = true,
            other => return Err(format!("state 不认识的选项：{other}")),
        }
    }
    Ok(Call::State { params, json, out })
}

fn parse_find(args: &[String]) -> Result<AppFindParams, String> {
    let (bundle_id, mut flags) = split_positional(args)?;
    let mut window_id = None;
    let mut params = AppFindParams {
        bundle_id,
        window_id: 0,
        role: None,
        text: None,
        limit: None,
    };
    while let Some(flag) = flags.next() {
        match flag.as_str() {
            "--window" => window_id = Some(number(&mut flags, flag)?),
            "--role" => params.role = Some(value(&mut flags, flag)?.to_string()),
            "--text" => params.text = Some(value(&mut flags, flag)?.to_string()),
            "--limit" => params.limit = Some(number(&mut flags, flag)?),
            other => return Err(format!("find 不认识的选项：{other}")),
        }
    }
    params.window_id = window_id.ok_or("find 要 --window")?;
    Ok(params)
}

// ---------- 写入动作的命令 ----------
// 这里只把命令行参数机械地翻成协议结构，怎么动应用是小程序里的事。
// 这些命令的结果是一个动作回报：JSON 照旧逐字段打印，之后追加一行概括（见 `print_action_summary`），
// 供人和模型直接看「走了哪条路、核对通过没有、回读到的值」。

fn parse_restore(args: &[String]) -> Result<Call, String> {
    let (bundle_id, mut flags) = split_positional(args)?;
    let mut window_id: Option<u32> = None;
    while let Some(flag) = flags.next() {
        match flag.as_str() {
            "--window" => window_id = Some(number(&mut flags, flag)?),
            other => return Err(format!("restore 不认识的选项：{other}")),
        }
    }
    let params = AppRestoreWindowParams {
        bundle_id,
        window_id: window_id.ok_or("restore 要 --window")?,
    };
    Ok(Call::Plain {
        method: "app.restoreWindow".to_string(),
        params: Some(serde_json::to_value(params).expect("参数能序列化")),
    })
}

fn parse_click(args: &[String]) -> Result<Call, String> {
    let (bundle_id, mut flags) = split_positional(args)?;
    let mut window_id: Option<u32> = None;
    let mut element: Option<u32> = None;
    let mut x: Option<f64> = None;
    let mut y: Option<f64> = None;
    let mut button = None;
    let mut count = None;
    let mut via = None;
    let mut foreground = None;
    while let Some(flag) = flags.next() {
        match flag.as_str() {
            "--window" => window_id = Some(number(&mut flags, flag)?),
            "--element" => element = Some(number(&mut flags, flag)?),
            "--x" => x = Some(number(&mut flags, flag)?),
            "--y" => y = Some(number(&mut flags, flag)?),
            "--button" => {
                let text = value(&mut flags, flag)?;
                button = Some(
                    serde_json::from_value(json!(text))
                        .map_err(|_| format!("不认识的鼠标键：{text}"))?,
                );
            }
            "--foreground" => foreground = Some(foreground_flag(&mut flags, flag)?),
            // 取值范围（1～3）由小程序校验，那里才有唯一一份规则；这里只挡不是数字的。
            "--count" => count = Some(number(&mut flags, flag)?),
            "--via" => {
                let text = value(&mut flags, flag)?;
                via = Some(
                    serde_json::from_value::<ClickVia>(json!(text))
                        .map_err(|_| format!("不认识的 --via：{text}"))?,
                );
            }
            other => return Err(format!("click 不认识的选项：{other}")),
        }
    }
    // 坐标要成对给：单个 --x 或 --y 没有意义，也不该悄悄当成「点元素」。
    let point = match (x, y) {
        (Some(x), Some(y)) => Some(Point { x, y }),
        (None, None) => None,
        _ => return Err("--x 与 --y 要一起给".to_string()),
    };
    let params = AppClickParams {
        bundle_id,
        window_id: window_id.ok_or("click 要 --window")?,
        element,
        point,
        button,
        count,
        via,
        foreground,
    };
    Ok(Call::Action {
        method: "app.click".to_string(),
        params: Some(serde_json::to_value(params).expect("参数能序列化")),
    })
}

fn parse_perform_action(args: &[String]) -> Result<Call, String> {
    let (bundle_id, mut flags) = split_positional(args)?;
    let mut window_id: Option<u32> = None;
    let mut element: Option<u32> = None;
    let mut action = None;
    let mut foreground = None;
    while let Some(flag) = flags.next() {
        match flag.as_str() {
            "--window" => window_id = Some(number(&mut flags, flag)?),
            "--element" => element = Some(number(&mut flags, flag)?),
            "--action" => action = Some(value(&mut flags, flag)?.to_string()),
            "--foreground" => foreground = Some(foreground_flag(&mut flags, flag)?),
            other => return Err(format!("action 不认识的选项：{other}")),
        }
    }
    let params = AppPerformActionParams {
        bundle_id,
        window_id: window_id.ok_or("action 要 --window")?,
        element: element.ok_or("action 要 --element")?,
        action: action.ok_or("action 要 --action")?,
        foreground,
    };
    Ok(Call::Action {
        method: "app.performAction".to_string(),
        params: Some(serde_json::to_value(params).expect("参数能序列化")),
    })
}

fn parse_set_value(args: &[String]) -> Result<Call, String> {
    let (bundle_id, mut flags) = split_positional(args)?;
    let mut window_id: Option<u32> = None;
    let mut element: Option<u32> = None;
    let mut text = None;
    let mut allow_replace = false;
    let mut foreground = None;
    while let Some(flag) = flags.next() {
        match flag.as_str() {
            "--window" => window_id = Some(number(&mut flags, flag)?),
            "--element" => element = Some(number(&mut flags, flag)?),
            "--value" => text = Some(value(&mut flags, flag)?.to_string()),
            "--allow-replace" => allow_replace = true,
            "--foreground" => foreground = Some(foreground_flag(&mut flags, flag)?),
            other => return Err(format!("set-value 不认识的选项：{other}")),
        }
    }
    let params = AppSetValueParams {
        bundle_id,
        window_id: window_id.ok_or("set-value 要 --window")?,
        element: element.ok_or("set-value 要 --element")?,
        value: text.ok_or("set-value 要 --value")?,
        allow_replace,
        foreground,
    };
    Ok(Call::Action {
        method: "app.setValue".to_string(),
        params: Some(serde_json::to_value(params).expect("参数能序列化")),
    })
}

fn parse_type_text(args: &[String]) -> Result<Call, String> {
    let (bundle_id, mut flags) = split_positional(args)?;
    let mut window_id: Option<u32> = None;
    let mut element: Option<u32> = None;
    let mut text = None;
    let mut allow_replace = false;
    let mut foreground = None;
    while let Some(flag) = flags.next() {
        match flag.as_str() {
            "--window" => window_id = Some(number(&mut flags, flag)?),
            "--element" => element = Some(number(&mut flags, flag)?),
            "--text" => text = Some(value(&mut flags, flag)?.to_string()),
            "--allow-replace" => allow_replace = true,
            "--foreground" => foreground = Some(foreground_flag(&mut flags, flag)?),
            other => return Err(format!("type 不认识的选项：{other}")),
        }
    }
    let params = AppTypeTextParams {
        bundle_id,
        window_id: window_id.ok_or("type 要 --window")?,
        element,
        text: text.ok_or("type 要 --text")?,
        allow_replace,
        foreground,
    };
    Ok(Call::Action {
        method: "app.typeText".to_string(),
        params: Some(serde_json::to_value(params).expect("参数能序列化")),
    })
}

fn parse_scroll(args: &[String]) -> Result<Call, String> {
    let (bundle_id, mut flags) = split_positional(args)?;
    let mut window_id: Option<u32> = None;
    let mut element: Option<u32> = None;
    let mut x: Option<f64> = None;
    let mut y: Option<f64> = None;
    let mut direction = None;
    let mut amount: Option<f64> = None;
    let mut foreground = None;
    while let Some(flag) = flags.next() {
        match flag.as_str() {
            "--window" => window_id = Some(number(&mut flags, flag)?),
            "--element" => element = Some(number(&mut flags, flag)?),
            "--x" => x = Some(number(&mut flags, flag)?),
            "--y" => y = Some(number(&mut flags, flag)?),
            "--direction" => {
                let text = value(&mut flags, flag)?;
                direction = Some(
                    serde_json::from_value(json!(text))
                        .map_err(|_| format!("不认识的滚动方向：{text}"))?,
                );
            }
            "--amount" => amount = Some(number(&mut flags, flag)?),
            "--foreground" => foreground = Some(foreground_flag(&mut flags, flag)?),
            other => return Err(format!("scroll 不认识的选项：{other}")),
        }
    }
    let point = match (x, y) {
        (Some(x), Some(y)) => Some(Point { x, y }),
        (None, None) => None,
        _ => return Err("--x 与 --y 要一起给".to_string()),
    };
    let params = AppScrollParams {
        bundle_id,
        window_id: window_id.ok_or("scroll 要 --window")?,
        element,
        point,
        direction: direction.ok_or("scroll 要 --direction")?,
        amount,
        foreground,
    };
    Ok(Call::Action {
        method: "app.scroll".to_string(),
        params: Some(serde_json::to_value(params).expect("参数能序列化")),
    })
}

fn parse_drag(args: &[String]) -> Result<Call, String> {
    let (bundle_id, mut flags) = split_positional(args)?;
    let mut window_id: Option<u32> = None;
    let mut from_x: Option<f64> = None;
    let mut from_y: Option<f64> = None;
    let mut to_x: Option<f64> = None;
    let mut to_y: Option<f64> = None;
    let mut foreground = None;
    while let Some(flag) = flags.next() {
        match flag.as_str() {
            "--window" => window_id = Some(number(&mut flags, flag)?),
            "--from-x" => from_x = Some(number(&mut flags, flag)?),
            "--from-y" => from_y = Some(number(&mut flags, flag)?),
            "--to-x" => to_x = Some(number(&mut flags, flag)?),
            "--to-y" => to_y = Some(number(&mut flags, flag)?),
            "--foreground" => foreground = Some(foreground_flag(&mut flags, flag)?),
            other => return Err(format!("drag 不认识的选项：{other}")),
        }
    }
    // 起止是两个点，四个数缺一不可：缺一个就没有完整的端点，不该拿 0 顶上。
    let from = match (from_x, from_y) {
        (Some(x), Some(y)) => Point { x, y },
        _ => return Err("drag 要 --from-x 与 --from-y".to_string()),
    };
    let to = match (to_x, to_y) {
        (Some(x), Some(y)) => Point { x, y },
        _ => return Err("drag 要 --to-x 与 --to-y".to_string()),
    };
    let params = AppDragParams {
        bundle_id,
        window_id: window_id.ok_or("drag 要 --window")?,
        from,
        to,
        foreground,
    };
    Ok(Call::Action {
        method: "app.drag".to_string(),
        params: Some(serde_json::to_value(params).expect("参数能序列化")),
    })
}

fn parse_hover(args: &[String]) -> Result<Call, String> {
    let (bundle_id, mut flags) = split_positional(args)?;
    let mut window_id: Option<u32> = None;
    let mut element: Option<u32> = None;
    let mut x: Option<f64> = None;
    let mut y: Option<f64> = None;
    let mut foreground = None;
    let mut dwell_ms = None;
    while let Some(flag) = flags.next() {
        match flag.as_str() {
            "--window" => window_id = Some(number(&mut flags, flag)?),
            "--element" => element = Some(number(&mut flags, flag)?),
            "--x" => x = Some(number(&mut flags, flag)?),
            "--y" => y = Some(number(&mut flags, flag)?),
            "--foreground" => foreground = Some(foreground_flag(&mut flags, flag)?),
            "--dwell-ms" => dwell_ms = Some(number(&mut flags, flag)?),
            other => return Err(format!("hover 不认识的选项：{other}")),
        }
    }
    // 与 click 同一套：坐标要成对给。二选一的冲突交给服务层报 `-32602`，这里只挡住
    // 「只给了一半坐标」这种命令行层面的残缺。
    let point = match (x, y) {
        (Some(x), Some(y)) => Some(Point { x, y }),
        (None, None) => None,
        _ => return Err("--x 与 --y 要一起给".to_string()),
    };
    let params = AppHoverParams {
        bundle_id,
        window_id: window_id.ok_or("hover 要 --window")?,
        element,
        point,
        dwell_ms,
        foreground,
    };
    Ok(Call::Action {
        method: "app.hover".to_string(),
        params: Some(serde_json::to_value(params).expect("参数能序列化")),
    })
}

fn parse_press_key(args: &[String]) -> Result<Call, String> {
    let (bundle_id, mut flags) = split_positional(args)?;
    let mut window_id: Option<u32> = None;
    let mut key = None;
    let mut modifiers = Vec::new();
    let mut foreground = None;
    while let Some(flag) = flags.next() {
        match flag.as_str() {
            "--window" => window_id = Some(number(&mut flags, flag)?),
            "--key" => key = Some(value(&mut flags, flag)?.to_string()),
            // 逗号分隔，按给的出现顺序保留；键名认不认得由小程序校验（那里才有唯一一份清单）。
            "--modifiers" => {
                modifiers.extend(
                    value(&mut flags, flag)?
                        .split(',')
                        .filter(|modifier| !modifier.is_empty())
                        .map(str::to_string),
                );
            }
            "--foreground" => foreground = Some(foreground_flag(&mut flags, flag)?),
            other => return Err(format!("press-key 不认识的选项：{other}")),
        }
    }
    let params = AppPressKeyParams {
        bundle_id,
        window_id: window_id.ok_or("press-key 要 --window")?,
        key: key.ok_or("press-key 要 --key")?,
        modifiers,
        foreground,
    };
    Ok(Call::Action {
        method: "app.pressKey".to_string(),
        params: Some(serde_json::to_value(params).expect("参数能序列化")),
    })
}

/// 菜单路径按 `--path` 出现的顺序组成：重复给就是往下一级走（`--path 文件 --path 导出`）。
fn parse_menu(args: &[String]) -> Result<Call, String> {
    let (bundle_id, mut flags) = split_positional(args)?;
    let mut window_id: Option<u32> = None;
    let mut path = Vec::new();
    let mut foreground = None;
    while let Some(flag) = flags.next() {
        match flag.as_str() {
            "--window" => window_id = Some(number(&mut flags, flag)?),
            "--path" => path.push(value(&mut flags, flag)?.to_string()),
            "--foreground" => foreground = Some(foreground_flag(&mut flags, flag)?),
            other => return Err(format!("menu 不认识的选项：{other}")),
        }
    }
    if path.is_empty() {
        return Err("menu 至少要给一个 --path".to_string());
    }
    let params = AppMenuParams {
        bundle_id,
        window_id: window_id.ok_or("menu 要 --window")?,
        path,
        foreground,
    };
    Ok(Call::Action {
        method: "app.menu".to_string(),
        params: Some(serde_json::to_value(params).expect("参数能序列化")),
    })
}

/// `--foreground auto|never`。认不出来的值报用法错误，不悄悄当成 never。
fn foreground_flag(
    flags: &mut std::slice::Iter<'_, String>,
    flag: &str,
) -> Result<Foreground, String> {
    let text = value(flags, flag)?;
    serde_json::from_value(json!(text)).map_err(|_| format!("不认识的 {flag}：{text}"))
}

/// 第一个参数是包名，其余是选项。
fn split_positional(args: &[String]) -> Result<(String, std::slice::Iter<'_, String>), String> {
    let (bundle_id, rest) = args.split_first().ok_or("缺包名")?;
    if bundle_id.starts_with("--") {
        return Err("第一个参数要是包名".to_string());
    }
    Ok((bundle_id.clone(), rest.iter()))
}

fn value<'a>(flags: &mut std::slice::Iter<'a, String>, flag: &str) -> Result<&'a str, String> {
    flags
        .next()
        .map(String::as_str)
        .ok_or_else(|| format!("{flag} 缺值"))
}

fn number<T: std::str::FromStr>(
    flags: &mut std::slice::Iter<'_, String>,
    flag: &str,
) -> Result<T, String> {
    let text = value(flags, flag)?;
    text.parse()
        .map_err(|_| format!("{flag} 要一个数字：{text}"))
}

// ---------- 连接与收发 ----------

#[cfg(target_os = "macos")]
fn call(socket: Option<&Path>, method: &str, params: Option<Value>) -> Result<Value, String> {
    let stream = connect(socket)?;
    stream
        .set_read_timeout(Some(REPLY_TIMEOUT))
        .map_err(|e| e.to_string())?;
    // raw 命令要能发不存在的方法名，所以不经 `Method` 枚举，直接拼请求。
    let request = Request {
        jsonrpc: JSONRPC_VERSION.to_string(),
        id: Some(json!(1)),
        method: method.to_string(),
        params,
        caller: None,
    };
    let mut line = serde_json::to_string(&request).map_err(|e| e.to_string())?;
    line.push('\n');
    let mut writer = &stream;
    writer
        .write_all(line.as_bytes())
        .map_err(|e| format!("发送失败：{e}"))?;
    let mut reply = String::new();
    BufReader::new(&stream)
        .read_line(&mut reply)
        .map_err(|e| format!("读回复失败：{e}"))?;
    if reply.is_empty() {
        return Err("连接被小程序断开（可能没通过调用方核对）".to_string());
    }
    serde_json::from_str(&reply).map_err(|e| format!("回复不是 JSON：{e}"))
}

#[cfg(target_os = "windows")]
fn call(socket: Option<&Path>, method: &str, params: Option<Value>) -> Result<Value, String> {
    let mut stream = connect(socket)?;
    let request = Request {
        jsonrpc: JSONRPC_VERSION.to_string(),
        id: Some(json!(1)),
        method: method.to_string(),
        params,
        caller: None,
    };
    let mut line = serde_json::to_string(&request).map_err(|e| e.to_string())?;
    line.push('\n');
    stream
        .write_all(line.as_bytes())
        .map_err(|e| format!("发送失败：{e}"))?;
    stream.flush().map_err(|e| format!("发送失败：{e}"))?;
    let mut reply = String::new();
    BufReader::new(&stream)
        .read_line(&mut reply)
        .map_err(|e| format!("读回复失败：{e}"))?;
    if reply.is_empty() {
        return Err("连接被小程序断开（可能没通过调用方核对）".to_string());
    }
    serde_json::from_str(&reply).map_err(|e| format!("回复不是 JSON：{e}"))
}

/// 给了 `--socket` 就只连它；没给就连开发版，连不上先拉起开发版再重试。
#[cfg(target_os = "macos")]
fn connect(socket: Option<&Path>) -> Result<UnixStream, String> {
    if let Some(path) = socket {
        return UnixStream::connect(path).map_err(|e| format!("连不上 {}：{e}", path.display()));
    }
    let path = dev_socket_path()?;
    if let Ok(stream) = UnixStream::connect(&path) {
        return Ok(stream);
    }
    launch_dev_app()?;
    let deadline = Instant::now() + LAUNCH_WAIT;
    loop {
        match UnixStream::connect(&path) {
            Ok(stream) => return Ok(stream),
            Err(e) if Instant::now() >= deadline => {
                return Err(format!("拉起开发版之后仍连不上 {}：{e}", path.display()));
            }
            Err(_) => std::thread::sleep(Duration::from_millis(100)),
        }
    }
}

#[cfg(target_os = "windows")]
fn connect(socket: Option<&Path>) -> Result<std::fs::File, String> {
    let open_pipe = |path: &Path| {
        let pipe = cu_protocol::windows_pipe_name(path);
        std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(&pipe)
            .map_err(|e| format!("连不上 {pipe}：{e}"))
    };
    if let Some(path) = socket {
        return open_pipe(path);
    }
    let path = dev_socket_path()?;
    if let Ok(stream) = open_pipe(&path) {
        return Ok(stream);
    }
    launch_dev_app()?;
    let deadline = Instant::now() + LAUNCH_WAIT;
    loop {
        match open_pipe(&path) {
            Ok(stream) => return Ok(stream),
            Err(e) if Instant::now() >= deadline => {
                return Err(format!("拉起开发版之后仍{e}"));
            }
            Err(_) => std::thread::sleep(Duration::from_millis(100)),
        }
    }
}

/// 开发版 socket：本用户临时目录下的 `ftai-cu-dev.sock`，与小程序算法一致（不看 TMPDIR）。
/// 用系统自带的 `getconf` 取目录，免得为一次 `confstr` 引入 libc。
#[cfg(target_os = "macos")]
fn dev_socket_path() -> Result<PathBuf, String> {
    let output = Command::new("/usr/bin/getconf")
        .arg("DARWIN_USER_TEMP_DIR")
        .output()
        .map_err(|e| format!("取不到本用户临时目录：{e}"))?;
    let directory = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if !output.status.success() || directory.is_empty() {
        return Err("取不到本用户临时目录".to_string());
    }
    Ok(PathBuf::from(directory).join(DEV_SOCKET_FILE_NAME))
}

#[cfg(target_os = "windows")]
fn dev_socket_path() -> Result<PathBuf, String> {
    let dir = std::env::var_os("LOCALAPPDATA")
        .filter(|v| !v.is_empty())
        .map(|base| PathBuf::from(base).join("Temp"))
        .unwrap_or_else(std::env::temp_dir);
    Ok(dir.join(DEV_SOCKET_FILE_NAME))
}

/// `open -g -n` 在后台拉起已安装的开发版（`-n`：即便系统以为它在跑也新起一个，单实例由小程序自己保证）。
#[cfg(target_os = "macos")]
fn launch_dev_app() -> Result<(), String> {
    let home = std::env::var_os("HOME").ok_or("没有 HOME")?;
    let app = PathBuf::from(home).join(DEV_APP);
    if !app.exists() {
        return Err(format!(
            "开发版小程序没装（{}），先运行 pnpm dev:computer-use",
            app.display()
        ));
    }
    let status = Command::new("/usr/bin/open")
        .args(["-g", "-n"])
        .arg(&app)
        .status()
        .map_err(|e| format!("运行 open 失败：{e}"))?;
    if status.success() {
        Ok(())
    } else {
        Err(format!("open 退出码 {status}"))
    }
}

#[cfg(target_os = "windows")]
fn launch_dev_app() -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    let local = std::env::var_os("LOCALAPPDATA").ok_or("没有 LOCALAPPDATA")?;
    let app = PathBuf::from(local).join(DEV_APP_WIN);
    if !app.exists() {
        return Err(format!(
            "开发版小程序没装（{}），先运行 pnpm dev:computer-use",
            app.display()
        ));
    }
    Command::new(&app)
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map_err(|e| format!("启动 {} 失败：{e}", app.display()))?;
    Ok(())
}

// ---------- 输出 ----------

fn pretty(value: &Value) -> String {
    serde_json::to_string_pretty(value).unwrap_or_else(|_| value.to_string())
}

fn print_state(result: Value, json: bool, out: Option<&Path>, socket: Option<&Path>) -> i32 {
    if json {
        println!("{}", pretty(&result));
    }
    let state: AppStateResult = match serde_json::from_value(result) {
        Ok(state) => state,
        Err(e) => {
            eprintln!("cu-cli: app.state 的结果形状不对：{e}");
            return 1;
        }
    };
    if !json {
        // 结果里没有「窗口最小化」这一项，渲染要靠它决定要不要提示 restoreWindow：
        // 为此再问一次 app.windows。
        let minimized = window_minimized(socket, &state.app.bundle_id, state.window_id);
        print!("{}", render_state(&state, minimized));
    }
    let Some(out) = out else {
        return 0;
    };
    let Some(shot) = &state.screenshot else {
        eprintln!("cu-cli: 结果里没有截图，没写 {}", out.display());
        return 1;
    };
    if let Err(message) = save_screenshot(shot, out) {
        eprintln!("cu-cli: {message}");
        return 1;
    }
    eprintln!("截图已存到 {}", out.display());
    0
}

/// 把截图从小程序的目录拷到 `--out` 指定的位置：小程序退出时会清空自己的目录，要留着就得拷走。
fn save_screenshot(shot: &Screenshot, out: &Path) -> Result<(), String> {
    std::fs::copy(&shot.path, out)
        .map(|_| ())
        .map_err(|e| format!("把 {} 拷到 {} 失败：{e}", shot.path, out.display()))
}

/// 窗口是不是最小化。查不到（应用刚退出、窗口刚关、这次调用被拒）按「不是」算：
/// 它只决定渲染时要不要多一句「先 restoreWindow」的提示，不值得让整次 `app.state` 失败。
fn window_minimized(socket: Option<&Path>, bundle_id: &str, window_id: u32) -> bool {
    let Ok(reply) = call(
        socket,
        "app.windows",
        Some(json!({ "bundle_id": bundle_id })),
    ) else {
        return false;
    };
    let Some(result) = reply.get("result") else {
        return false;
    };
    let Ok(windows) = serde_json::from_value::<AppWindowsResult>(result.clone()) else {
        return false;
    };
    windows
        .windows
        .iter()
        .any(|window| window.window_id == window_id && window.minimized)
}

#[cfg(test)]
mod tests {
    use super::{Call, parse_command, save_screenshot};
    use cu_protocol::Screenshot;
    use serde_json::Value;

    fn shot(path: &std::path::Path) -> Screenshot {
        Screenshot {
            path: path.to_string_lossy().into_owned(),
            width: 8,
            height: 6,
            scale: 2.0,
        }
    }

    /// 只给这一个测试用的目录，结束时删掉。
    fn scratch(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("cu-cli-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("建临时目录");
        dir
    }

    #[test]
    fn 截图从小程序给的路径拷到_out() {
        let dir = scratch("copy");
        for (name, bytes) in [
            ("a.jpg", &b"\xFF\xD8one"[..]),
            ("b.jpg", &b"\xFF\xD8two"[..]),
        ] {
            let source = dir.join(name);
            std::fs::write(&source, bytes).expect("写源文件");
            let out = dir.join(format!("out-{name}"));
            save_screenshot(&shot(&source), &out).expect("拷得成");
            assert_eq!(std::fs::read(&out).expect("读 out"), bytes);
            assert!(source.exists(), "小程序的文件留给它自己管，不能挪走");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn 截图文件已经没了时报错_错误里写明路径() {
        let dir = scratch("missing");
        let source = dir.join("gone.jpg");
        let message = save_screenshot(&shot(&source), &dir.join("out.jpg")).expect_err("要报错");
        assert!(
            message.contains("gone.jpg"),
            "要写明哪个文件没了：{message}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // ---------- 前台与投递参数到请求的映射（契约） ----------

    fn args(list: &[&str]) -> Vec<String> {
        list.iter().map(|arg| arg.to_string()).collect()
    }

    /// 解析一条动作命令，取出它要发的方法名与参数。
    fn request_of(list: &[&str]) -> (String, Value) {
        match parse_command(&args(list)) {
            Ok(Call::Action { method, params }) => (method, params.expect("动作命令都带参数")),
            Ok(_) => panic!("{list:?} 应当是动作命令"),
            Err(message) => panic!("{list:?} 解析失败：{message}"),
        }
    }

    const APP: &str = "com.apple.TextEdit";

    #[test]
    fn 新参数原样映射到请求() {
        let (method, params) = request_of(&[
            "click",
            APP,
            "--window",
            "11",
            "--x",
            "1",
            "--y",
            "2",
            "--foreground",
            "auto",
            "--count",
            "2",
            "--via",
            "raw",
        ]);
        assert_eq!(method, "app.click");
        assert_eq!(params["foreground"], "auto", "{params}");
        assert_eq!(params["count"], 2, "{params}");
        assert_eq!(params["via"], "raw", "{params}");

        let (_, params) = request_of(&[
            "click",
            APP,
            "--window",
            "11",
            "--element",
            "3",
            "--via",
            "foreground",
        ]);
        assert_eq!(params["via"], "foreground", "{params}");

        let (method, params) = request_of(&[
            "hover",
            APP,
            "--window",
            "11",
            "--element",
            "3",
            "--dwell-ms",
            "1200",
            "--foreground",
            "never",
        ]);
        assert_eq!(method, "app.hover");
        assert_eq!(params["dwell_ms"], 1200, "{params}");
        assert_eq!(params["foreground"], "never", "{params}");

        // 其余七个写动作都收 --foreground。
        let others: [&[&str]; 7] = [
            &[
                "action",
                APP,
                "--window",
                "11",
                "--element",
                "1",
                "--action",
                "AXPress",
            ],
            &[
                "set-value",
                APP,
                "--window",
                "11",
                "--element",
                "1",
                "--value",
                "x",
            ],
            &["type", APP, "--window", "11", "--text", "x"],
            &[
                "scroll",
                APP,
                "--window",
                "11",
                "--element",
                "1",
                "--direction",
                "down",
            ],
            &[
                "drag", APP, "--window", "11", "--from-x", "1", "--from-y", "2", "--to-x", "3",
                "--to-y", "4",
            ],
            &[
                "press-key",
                APP,
                "--window",
                "11",
                "--key",
                "a",
                "--modifiers",
                "cmd",
            ],
            &["menu", APP, "--window", "11", "--path", "文件"],
        ];
        for command in others {
            let mut list = command.to_vec();
            list.extend(["--foreground", "auto"]);
            let (method, params) = request_of(&list);
            assert_eq!(params["foreground"], "auto", "{method}：{params}");
        }

        // 不给新参数时请求里没有这些字段：小程序按「不许抢、点一次、按分层走、停 800 毫秒」处理。
        let (_, params) = request_of(&["click", APP, "--window", "11", "--element", "3"]);
        for field in ["foreground", "count", "via"] {
            assert!(params.get(field).is_none(), "{field}：{params}");
        }
    }

    #[test]
    fn 新参数的坏值报用法错误() {
        for list in [
            &[
                "click",
                APP,
                "--window",
                "11",
                "--element",
                "3",
                "--count",
                "abc",
            ][..],
            &[
                "click",
                APP,
                "--window",
                "11",
                "--element",
                "3",
                "--via",
                "teleport",
            ][..],
            &[
                "click",
                APP,
                "--window",
                "11",
                "--element",
                "3",
                "--foreground",
                "sometimes",
            ][..],
            &[
                "hover",
                APP,
                "--window",
                "11",
                "--element",
                "3",
                "--dwell-ms",
                "-1",
            ][..],
            &["type", APP, "--window", "11", "--text", "x", "--foreground"][..],
        ] {
            assert!(
                parse_command(&args(list)).is_err(),
                "{list:?} 应当报用法错误"
            );
        }
    }
}
