//! 画中画的取流（`view.stream`）与盯窗口（`view.watch`）同样过固定拒绝：密码管理器、系统设置、FtAi 自己，
//! 与 `app.state`、`app.windows` 同一道判定（`refusal::check_target`）。
//!
//! 取流只给窗口号：按窗口的属主找到应用再判，认不出属主的窗口一律不取。拒绝时只回一行业务错误，
//! 不开流、不去盯。

mod common;

use common::*;
use cu_helper::service::{Service, ViewSink};
use serde_json::{Value, json};

/// 内存里的输出端：收下每一行，收满 `close_after` 行后当作客户端已断开（拒绝时服务层自己回一行就返回）。
struct Lines {
    lines: Vec<Value>,
    close_after: usize,
}

impl Lines {
    fn up_to(close_after: usize) -> Lines {
        Lines {
            lines: Vec::new(),
            close_after,
        }
    }
}

impl ViewSink for Lines {
    fn send(&mut self, line: &str) -> bool {
        self.lines.push(parse_reply(line));
        true
    }

    fn closed(&self) -> bool {
        self.lines.len() >= self.close_after
    }
}

const KEYCHAIN: &str = "com.apple.keychainaccess";
const KEYCHAIN_WINDOW: u32 = 71;
const SETTINGS: &str = "com.apple.systempreferences";
const SETTINGS_WINDOW: u32 = 73;
const FTAI: &str = "tech.ft.ftai-desktop";
const FTAI_WINDOW: u32 = 72;
/// 开发版 FtAi：Electron 默认包名，只能按调用方的父进程链认出是自己。
const ELECTRON: &str = "com.github.Electron";
const ELECTRON_PID: i32 = 100;
const ELECTRON_WINDOW: u32 = 81;

fn system() -> FakeSystem {
    let one = |bundle: &str, name: &str, pid: i32, window_id: u32| {
        app(
            bundle,
            name,
            pid,
            vec![window(window_id, true, document_tree())],
        )
    };
    FakeSystem::new()
        .with_app(textedit())
        .with_app(one(KEYCHAIN, "钥匙串访问", 700, KEYCHAIN_WINDOW))
        .with_app(one(SETTINGS, "系统设置", 702, SETTINGS_WINDOW))
        .with_app(one(FTAI, "FtAi Desktop", 701, FTAI_WINDOW))
        .with_app(one(ELECTRON, "Electron", ELECTRON_PID, ELECTRON_WINDOW))
        // 调用方 4242 → 300 → Electron 主进程。
        .with_parent(PEER.pid, 300)
        .with_parent(300, ELECTRON_PID)
}

/// 取流，收满 `close_after` 行就断开。
fn stream(service: &Service<FakeSystem>, window_id: u32, close_after: usize) -> Vec<Value> {
    let mut lines = Lines::up_to(close_after);
    service.stream_view(
        json!(1),
        Some(json!({ "window_id": window_id, "max_edge": 800, "fps": 30 })),
        PEER,
        &mut lines,
    );
    lines.lines
}

fn watch(service: &Service<FakeSystem>, bundle_id: &str, window_id: u32) -> Vec<Value> {
    let mut lines = Lines::up_to(usize::MAX);
    service.watch_window(
        json!(1),
        Some(json!({ "bundle_id": bundle_id, "window_id": window_id })),
        PEER,
        &mut lines,
    );
    lines.lines
}

#[test]
fn 拒绝清单里的应用与自己的窗口_取流回固定拒绝_不开流() {
    let system = system();
    let view = system.view_handles();
    let service = service(system);

    for (window_id, code) in [
        (KEYCHAIN_WINDOW, "blocked_app"),
        (SETTINGS_WINDOW, "blocked_app"),
        (FTAI_WINDOW, "self_app"),
        (ELECTRON_WINDOW, "self_app"),
    ] {
        let lines = stream(&service, window_id, usize::MAX);
        assert_eq!(lines.len(), 1, "窗口 {window_id} 只回一行错误：{lines:?}");
        assert_eq!(
            business_code(&lines[0]),
            code,
            "窗口 {window_id}：{lines:?}"
        );
    }
    assert!(
        view.captures().is_empty(),
        "一路都没开：{:?}",
        view.captures()
    );

    // 同一个服务对普通应用的窗口照常取流：拦的依据是窗口属于谁。
    let lines = stream(&service, DOC_WINDOW, 1);
    assert!(lines[0].get("error").is_none(), "{lines:?}");
    assert_eq!(view.captures().len(), 1);
}

#[test]
fn 认不出属主的窗口号_取流按窗口不可用拒绝() {
    let system = system();
    let view = system.view_handles();
    let service = service(system);

    let lines = stream(&service, 4040, usize::MAX);

    assert_eq!(lines.len(), 1, "{lines:?}");
    assert_eq!(business_code(&lines[0]), "window_unavailable", "{lines:?}");
    assert!(view.captures().is_empty());
}

#[test]
fn 拒绝清单里的应用与自己_盯窗口回固定拒绝_不去盯() {
    let system = system();
    let view = system.view_handles();
    let service = service(system);

    for (bundle_id, window_id, code) in [
        (KEYCHAIN, KEYCHAIN_WINDOW, "blocked_app"),
        (SETTINGS, SETTINGS_WINDOW, "blocked_app"),
        (FTAI, FTAI_WINDOW, "self_app"),
        (ELECTRON, ELECTRON_WINDOW, "self_app"),
    ] {
        let lines = watch(&service, bundle_id, window_id);
        assert_eq!(lines.len(), 1, "{bundle_id} 只回一行错误：{lines:?}");
        assert_eq!(business_code(&lines[0]), code, "{bundle_id}：{lines:?}");
    }
    assert!(
        view.watches().is_empty(),
        "一路都没盯：{:?}",
        view.watches()
    );
}
