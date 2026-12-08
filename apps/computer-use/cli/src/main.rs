//! 开发用自测客户端 `cu-cli`：经 Unix socket 调小程序并打印结果。只依赖协议 crate，不进安装包。
//!
//! 用法（`--socket` 可放在命令前，不给时连开发版的默认 socket `ftai-cu-dev.sock`）：
//!
//! ```text
//! cu-cli [--socket <路径>] hello
//! cu-cli [--socket <路径>] permissions                     # permissions.status
//! cu-cli [--socket <路径>] permissions request <accessibility|screen_recording|input_monitoring>
//! cu-cli [--socket <路径>] apps                            # apps.list
//! cu-cli [--socket <路径>] windows <bundle_id>             # app.windows
//! cu-cli [--socket <路径>] state <bundle_id> [--window <id>] [--max <K>]
//!                                [--screenshot [--max-edge <N>] [--out <jpg 路径>]] [--json]
//! cu-cli [--socket <路径>] find <bundle_id> --window <id> [--role <角色>] [--text <文字>] [--limit <N>]
//! cu-cli [--socket <路径>] restore <bundle_id> --window <id>
//! cu-cli [--socket <路径>] click <bundle_id> --window <id> (--element <编号> | --x <点> --y <点>)
//!                                [--button left|right|middle] [--count 1|2|3] [--via raw|foreground]
//! cu-cli [--socket <路径>] action <bundle_id> --window <id> --element <编号> --action <AX 动作名>
//! cu-cli [--socket <路径>] set-value <bundle_id> --window <id> --element <编号> --value <文字>
//!                                [--allow-replace]
//! cu-cli [--socket <路径>] type <bundle_id> --window <id> [--element <编号>] --text <文字>
//!                                [--allow-replace]
//! cu-cli [--socket <路径>] scroll <bundle_id> --window <id> --element <编号>
//!                                --direction <up|down|left|right> [--amount <步数>]
//! cu-cli [--socket <路径>] drag <bundle_id> --window <id>
//!                                --from-x <点> --from-y <点> --to-x <点> --to-y <点>
//! cu-cli [--socket <路径>] hover <bundle_id> --window <id> (--element <编号> | --x <点> --y <点>)
//!                                [--dwell-ms <毫秒>]
//! cu-cli [--socket <路径>] press-key <bundle_id> --window <id> --key <键名>
//!                                [--modifiers cmd,shift]
//! cu-cli [--socket <路径>] menu <bundle_id> --window <id> --path <菜单项> [--path <下一级>]
//! cu-cli [--socket <路径>] raw <method> [params 的 JSON]
//! ```
//!
//! 写动作都收 `--foreground auto|never`（不给就是 never）：后台走不通、必须短抢前台的那一步，
//! 只有 `auto` 才抢，否则报 `foreground_not_allowed`。
//!
//! `--amount` 滚几步，每步为可滚范围的 1/10；默认 1。没有可写的滚动条时退到后台滚轮
//! （一步 3 行），后台滚轮走不通再短抢前台。
//!
//! `drag`、`hover` 投的是系统鼠标事件，真的会移动光标、按下左键，要短抢前台，做完放回光标。
//! `menu` 的 `--path` 按出现顺序组成菜单路径，如 `--path 文件 --path 导出`。
//!
//! `state` 默认打印 `cu_protocol::render_state` 渲染的文字，`--json` 打印原始结果；
//! 动作命令打印原始的动作回报 JSON。
//! 连不上时用 `open` 拉起已安装的开发版小程序，等 socket 出现后重试。
//!
//! 只支持 macOS：在别的平台上编出来的程序只打印「不支持的平台」并以非零退出，
//! 让整个 Cargo 工作区在任何平台上都能编译、跑与平台无关的测试。

#[cfg(any(target_os = "macos", target_os = "windows"))]
mod client;

fn main() {
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    std::process::exit(client::run());
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        eprintln!("cu-cli: unsupported platform");
        std::process::exit(1);
    }
}
