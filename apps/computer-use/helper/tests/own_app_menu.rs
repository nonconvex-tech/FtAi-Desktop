//! 短抢前台前等用户停手：FtAi 不在前台、但它的菜单栏托盘菜单开着时也算忙。
//!
//! 现场：原来只看前台应用开没开菜单、弹出框。FtAi 不在前台时托盘菜单开着不算忙，短抢一切前台，
//! 系统就把托盘菜单关掉了。改后：FtAi 名下有菜单窗口开着（假系统的 `menus_open` 里有 FtAi 的进程号）就等，
//! 最多等 `Limits::user_wait`（测试限额缩到 300 毫秒），等满回 `user_active`，不抢。
//! 只认 FtAi：别的不在前台的应用开着菜单不算忙。
//!
//! 「必须抢」的那一步用组合键 `cmd+a`（只能全局投递）触发：用户的前台是备忘录，文本编辑在后台。
//! FtAi 用正式包名 `tech.ft.ftai-desktop`：带不带 `--all-features` 结果都一样。
//! 开发版 FtAi 的 Electron 包名 `com.github.Electron` 按构建分开测：带 `dev-peer` 时它的菜单算 FtAi 的菜单，
//! 不带时它只是普通的第三个应用。
//!
//! 测不到的：菜单在等待中关上之后照常做（要真实的等待过程），靠实机。

mod common;

use common::*;
use cu_helper::service::Service;
use serde_json::{Value, json};

/// FtAi 正式版。
const FTAI: &str = "tech.ft.ftai-desktop";
const FTAI_PID: i32 = 4100;
/// 别的、不是目标也不在前台的应用。
const VSCODE: &str = "com.microsoft.VSCode";
const VSCODE_PID: i32 = 4300;

/// 在运行的 FtAi：没有窗口，只为让假系统认得它的进程号。
fn ftai() -> FakeApp {
    app(FTAI, "FtAi", FTAI_PID, Vec::new())
}

/// 文本编辑在后台，FtAi 在运行，前台是 `front`。
fn desk(front: &str) -> FakeSystem {
    textedit_behind_notes(window_node().build())
        .with_app(ftai())
        .with_frontmost(front)
}

/// 对文本编辑按 `cmd+a`：只能全局投递，必须短抢前台。
fn select_all(service: &Service<FakeSystem>) -> Value {
    act(
        service,
        "app.pressKey",
        json!({ "key": "a", "modifiers": ["cmd"], "foreground": "auto" }),
    )
}

#[test]
fn ftai不在前台而它的菜单开着_短抢等满上限后报_user_active_目标没被切到前台() {
    let system = desk(NOTES);
    system.menus_open.lock().unwrap().insert(FTAI_PID);
    let activated = system.activated_pids.clone();
    let service = common::service(system);

    let reply = select_all(&service);

    assert_eq!(business_code(&reply), "user_active", "{reply}");
    let activated = activated.lock().unwrap().clone();
    assert!(
        !activated.contains(&TEXTEDIT_PID),
        "目标没被切到前台：{activated:?}"
    );
}

#[test]
fn ftai在运行而没有菜单开着_短抢照常完成() {
    // FtAi 在不在前台都一样。
    for front in [NOTES, FTAI] {
        let system = desk(front);
        let activated = system.activated_pids.clone();
        let service = common::service(system);

        let reply = select_all(&service);

        assert!(
            reply.get("error").is_none(),
            "{front}：期望照常执行，实际：{reply}"
        );
        let activated = activated.lock().unwrap().clone();
        assert!(
            activated.contains(&TEXTEDIT_PID),
            "{front}：目标被短暂切到前台：{activated:?}"
        );
    }
}

#[test]
fn 别的不在前台的应用开着菜单_不算忙_短抢照常完成() {
    let system = desk(NOTES).with_app(app(VSCODE, "Visual Studio Code", VSCODE_PID, Vec::new()));
    system.menus_open.lock().unwrap().insert(VSCODE_PID);
    let activated = system.activated_pids.clone();
    let service = common::service(system);

    let reply = select_all(&service);

    assert!(reply.get("error").is_none(), "期望照常执行，实际：{reply}");
    let activated = activated.lock().unwrap().clone();
    assert!(
        activated.contains(&TEXTEDIT_PID),
        "目标被短暂切到前台：{activated:?}"
    );
}

// ---------- 开发版 FtAi 的 Electron 包名：按小程序是不是开发版（dev-peer）分开 ----------

/// 开发版 FtAi（`pnpm dev:electron` 起的）用的 Electron 默认包名。
const ELECTRON: &str = "com.github.Electron";
const ELECTRON_PID: i32 = 4200;

/// 在运行的开发版 FtAi：没有窗口，只为让假系统认得它的进程号。
fn electron() -> FakeApp {
    app(ELECTRON, "Electron", ELECTRON_PID, Vec::new())
}

#[cfg(feature = "dev-peer")]
#[test]
fn 开发版小程序_electron不在前台而它的菜单开着_当作ftai的菜单_等满上限后报_user_active_目标没被切到前台()
 {
    let system = desk(NOTES).with_app(electron());
    system.menus_open.lock().unwrap().insert(ELECTRON_PID);
    let activated = system.activated_pids.clone();
    let service = common::service(system);

    let reply = select_all(&service);

    assert_eq!(business_code(&reply), "user_active", "{reply}");
    let activated = activated.lock().unwrap().clone();
    assert!(
        !activated.contains(&TEXTEDIT_PID),
        "目标没被切到前台：{activated:?}"
    );
}

#[cfg(not(feature = "dev-peer"))]
#[test]
fn 正式版小程序_electron名下开着菜单_不算忙_短抢照常完成() {
    let system = desk(NOTES).with_app(electron());
    system.menus_open.lock().unwrap().insert(ELECTRON_PID);
    let activated = system.activated_pids.clone();
    let service = common::service(system);

    let reply = select_all(&service);

    assert!(reply.get("error").is_none(), "期望照常执行，实际：{reply}");
    let activated = activated.lock().unwrap().clone();
    assert!(
        activated.contains(&TEXTEDIT_PID),
        "目标被短暂切到前台：{activated:?}"
    );
}
