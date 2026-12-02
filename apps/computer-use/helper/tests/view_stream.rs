//! 画中画：`view.stream` 按窗口取流（服务层，不走 socket）。
//!
//! 场景「用户正在操作被控应用，小程序在让路等待」（取流不受让路影响）、
//! 「小程序没有屏幕录制权限，或取流失败」、窗口不存在与参数错误。
//!
//! 服务层的入口是 `Service::stream_view`：每一行交给 `ViewSink`，测试在内存里收，并可以中途「断开」。

mod common;

use common::*;
use cu_helper::service::{Service, ViewSink};
use cu_protocol::{PermissionKind, ViewStreamLine};
use serde_json::{Value, json};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread::JoinHandle;
use std::time::Duration;

/// 等一路流自己结束最多多久。空壳阶段 `todo!()` 立刻 panic；实现卡住时靠它及时变红而不是挂住。
const STREAM_WAIT: Duration = Duration::from_secs(5);

/// 内存里的输出端：记下每一行；收满 `close_after` 行之后（或测试从外面掐断）当作客户端已断开。
struct MemorySink {
    lines: Vec<Value>,
    close_after: Option<usize>,
    closed: Arc<AtomicBool>,
}

impl MemorySink {
    fn new(close_after: Option<usize>) -> MemorySink {
        MemorySink {
            lines: Vec::new(),
            close_after,
            closed: Arc::new(AtomicBool::new(false)),
        }
    }
}

impl ViewSink for MemorySink {
    fn send(&mut self, line: &str) -> bool {
        if self.closed.load(Ordering::SeqCst) {
            return false;
        }
        self.lines.push(parse_reply(line));
        if self.close_after == Some(self.lines.len()) {
            self.closed.store(true, Ordering::SeqCst);
        }
        true
    }

    fn closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }
}

/// 一个 `w`×`h` 点的文档窗口（屏幕原点照标准窗口放在 (100, 200)）。
fn sized_window(window_id: u32, width: f64, height: f64) -> FakeWindow {
    let mut window = window(window_id, true, document_tree());
    window.info.frame = rect(100.0, 200.0, width, height);
    window
}

fn system_with(window: FakeWindow) -> FakeSystem {
    FakeSystem::new().with_app(app(TEXTEDIT, "文本编辑", TEXTEDIT_PID, vec![window]))
}

fn stream_params(window_id: u32) -> Value {
    json!({ "window_id": window_id, "max_edge": 800, "fps": 30 })
}

/// 在后台线程里跑一路流，交回线程句柄（结束时交回输出端）。
fn spawn_stream(
    service: &Arc<Service<FakeSystem>>,
    params: Value,
    sink: MemorySink,
) -> JoinHandle<MemorySink> {
    let service = Arc::clone(service);
    std::thread::spawn(move || {
        let mut sink = sink;
        service.stream_view(json!(7), Some(params), PEER, &mut sink);
        sink
    })
}

/// 等这路流结束并交回收到的行。
fn finish(handle: JoinHandle<MemorySink>) -> Vec<Value> {
    assert!(
        wait_for(STREAM_WAIT, || handle.is_finished()),
        "这路流没有在 {STREAM_WAIT:?} 内结束"
    );
    handle.join().expect("取流线程不该 panic").lines
}

/// 跑一路到客户端断开（收满 `lines` 行）为止的流。
fn stream_lines(service: &Arc<Service<FakeSystem>>, params: Value, lines: usize) -> Vec<Value> {
    finish(spawn_stream(service, params, MemorySink::new(Some(lines))))
}

/// 一行回复的结果部分，按协议解析。
fn line_of(reply: &Value) -> ViewStreamLine {
    assert_eq!(reply["id"], 7, "每一行都是这个请求 id 的回复：{reply}");
    assert!(reply.get("error").is_none(), "不该是错误行：{reply}");
    serde_json::from_value(reply["result"].clone())
        .unwrap_or_else(|error| panic!("按 ViewStreamLine 解析不了：{error}：{reply}"))
}

#[test]
fn 没有屏幕录制权限_回一行权限错误_不推配置_不影响别的请求() {
    let system = system_with(sized_window(DOC_WINDOW, 800.0, 600.0))
        .without(PermissionKind::ScreenRecording);
    let view = system.view_handles();
    let service = Arc::new(service(system));

    let lines = finish(spawn_stream(
        &service,
        stream_params(DOC_WINDOW),
        MemorySink::new(None),
    ));

    assert_eq!(lines.len(), 1, "只回一行错误：{lines:?}");
    assert_eq!(lines[0]["id"], 7);
    assert_eq!(business_code(&lines[0]), "permission_missing", "{lines:?}");
    assert_eq!(
        lines[0]["error"]["data"]["permission"], "screen_recording",
        "{lines:?}"
    );
    assert!(view.captures().is_empty(), "没开始取流");

    // 取流失败不影响模型这一轮：读状态照常。
    let reply = call(
        &service,
        "app.state",
        Some(json!({ "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW })),
    );
    assert!(reply.get("error").is_none(), "{reply}");
}

#[test]
fn 运行中被撤销屏幕录制_同样回权限错误() {
    let system =
        system_with(sized_window(DOC_WINDOW, 800.0, 600.0)).with_capture_permission_missing();
    let service = Arc::new(service(system));

    let lines = finish(spawn_stream(
        &service,
        stream_params(DOC_WINDOW),
        MemorySink::new(None),
    ));

    assert_eq!(lines.len(), 1, "{lines:?}");
    assert_eq!(business_code(&lines[0]), "permission_missing", "{lines:?}");
}

#[test]
fn 取流中途失败_回一行错误后结束_释放取流() {
    let system = system_with(sized_window(DOC_WINDOW, 800.0, 600.0));
    let view = system.view_handles();
    *view.fail_after.lock().unwrap() = Some(2);
    let service = Arc::new(service(system));

    let lines = finish(spawn_stream(
        &service,
        stream_params(DOC_WINDOW),
        MemorySink::new(None),
    ));

    assert_eq!(lines.len(), 4, "配置、两帧、一行错误：{lines:?}");
    assert!(lines[..3].iter().all(|line| line.get("result").is_some()));
    assert!(lines[3].get("error").is_some(), "最后一行是错误：{lines:?}");
    assert_eq!(view.stopped(), 1);
}

#[test]
fn 窗口不存在_回窗口不可用() {
    let system = system_with(sized_window(DOC_WINDOW, 800.0, 600.0));
    let service = Arc::new(service(system));

    let lines = finish(spawn_stream(
        &service,
        stream_params(999),
        MemorySink::new(None),
    ));

    assert_eq!(lines.len(), 1, "{lines:?}");
    assert_eq!(business_code(&lines[0]), "window_unavailable", "{lines:?}");
}

#[test]
fn 参数不对_回参数错误() {
    let system = system_with(sized_window(DOC_WINDOW, 800.0, 600.0));
    let service = Arc::new(service(system));

    let lines = finish(spawn_stream(
        &service,
        json!({ "window_id": "十一" }),
        MemorySink::new(None),
    ));

    assert_eq!(lines.len(), 1, "{lines:?}");
    assert_eq!(rpc_code(&lines[0]), -32602, "{lines:?}");
}

#[test]
fn 用户正在操作被控应用_照常出帧_不让路() {
    // 用户刚在文本编辑里按过键：受管的调用此时会回 `user_interacting`，取流不受影响。
    let system = system_with(sized_window(DOC_WINDOW, 800.0, 600.0))
        .with_app_interaction(TEXTEDIT_PID, Duration::ZERO);
    let service = Arc::new(service(system));

    let lines = stream_lines(&service, stream_params(DOC_WINDOW), 3);

    assert_eq!(lines.len(), 3, "{lines:?}");
    for reply in &lines {
        let _ = line_of(reply);
    }
    // 对照：同一时刻受管的调用确实在让路。
    let reply = call(
        &service,
        "app.state",
        Some(json!({ "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW })),
    );
    assert_eq!(business_code(&reply), "user_interacting", "{reply}");
}
