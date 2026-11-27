//! 画中画：`view.stream` 按窗口取流（服务层，不走 socket）。
//!
//! 场景「agent 本轮第一次操控某个应用」（画面实时）、「目标窗口最小化或不在当前桌面」
//! （保留最后一帧、不报错）、「用户正在操作被控应用，小程序在让路等待」（取流不受让路和占用影响）、
//! 「小程序没有屏幕录制权限，或取流失败」，以及第四节「取流」的规则。
//!
//! 另外：开流后窗口一直在屏上，到时还没有第一帧，就回一行错误、结束这一路。
//!
//! 服务层的入口是 `Service::stream_view`：每一行交给 `ViewSink`，测试在内存里收，并可以中途「断开」。

mod common;

use common::*;
use cu_helper::config::Limits;
use cu_helper::service::{Service, ViewSink};
use cu_protocol::{PeerCheck, PermissionKind, VIEW_STREAM_MAX_EDGE, ViewStreamLine};
use serde_json::{Value, json};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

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
fn 第一行是解码配置_之后每行一帧_第一帧是关键帧() {
    let system = system_with(sized_window(DOC_WINDOW, 800.0, 600.0));
    let view = system.view_handles();
    let service = Arc::new(service(system));

    let lines = stream_lines(&service, stream_params(DOC_WINDOW), 4);

    assert_eq!(lines.len(), 4, "配置一行加三帧：{lines:?}");
    let ViewStreamLine::Config(config) = line_of(&lines[0]) else {
        panic!("第一行应当是解码配置：{}", lines[0]);
    };
    assert_eq!(config.codec, FAKE_CODEC);
    assert_eq!(
        (config.width, config.height),
        (800, 600),
        "800×600 点的窗口在 2 倍屏上是 1600×1200，按长边 800 取"
    );
    let mut last_ts = None;
    for (n, reply) in lines[1..].iter().enumerate() {
        let ViewStreamLine::Frame(frame) = line_of(reply) else {
            panic!("配置之后每一行是一帧：{reply}");
        };
        assert_eq!(frame.data, fake_frame_data(DOC_WINDOW, n));
        assert_eq!(frame.key, n == 0, "第一帧是关键帧：{reply}");
        if let Some(previous) = last_ts {
            assert!(frame.ts > previous, "时间戳递增：{lines:?}");
        }
        last_ts = Some(frame.ts);
    }
    assert_eq!(
        view.captures(),
        vec![FakeCaptureStart {
            window_id: DOC_WINDOW,
            max_edge: 800,
            fps: 30,
            width: 800,
            height: 600,
        }]
    );
}

#[test]
fn 窗口比长边上限小_不放大() {
    let system = system_with(sized_window(DOC_WINDOW, 300.0, 200.0));
    let service = Arc::new(service(system));

    let lines = stream_lines(&service, stream_params(DOC_WINDOW), 1);

    let ViewStreamLine::Config(config) = line_of(&lines[0]) else {
        panic!("第一行应当是解码配置：{}", lines[0]);
    };
    assert_eq!((config.width, config.height), (600, 400));
}

#[test]
fn 窗口长边正好_800_像素_原样取() {
    let system = system_with(sized_window(DOC_WINDOW, 400.0, 300.0));
    let service = Arc::new(service(system));

    let lines = stream_lines(&service, stream_params(DOC_WINDOW), 1);

    let ViewStreamLine::Config(config) = line_of(&lines[0]) else {
        panic!("第一行应当是解码配置：{}", lines[0]);
    };
    assert_eq!((config.width, config.height), (800, 600));
}

#[test]
fn 竖版窗口按高度封顶_800() {
    let system = system_with(sized_window(DOC_WINDOW, 300.0, 500.0));
    let service = Arc::new(service(system));

    let lines = stream_lines(&service, stream_params(DOC_WINDOW), 1);

    let ViewStreamLine::Config(config) = line_of(&lines[0]) else {
        panic!("第一行应当是解码配置：{}", lines[0]);
    };
    assert_eq!((config.width, config.height), (480, 800));
}

#[test]
fn 请求的帧率超过_30_按_30_取流() {
    let system = system_with(sized_window(DOC_WINDOW, 800.0, 600.0));
    let view = system.view_handles();
    let service = Arc::new(service(system));

    let _ = stream_lines(
        &service,
        json!({ "window_id": DOC_WINDOW, "max_edge": 800, "fps": 60 }),
        1,
    );

    assert_eq!(view.captures()[0].fps, 30, "{:?}", view.captures());
}

#[test]
fn 请求的长边超过协议上限_按上限取流() {
    // 2000×1500 点的窗口在 2 倍屏上是 4000×3000 像素，请求要 4000：按协议上限 1600 取。
    let system = system_with(sized_window(DOC_WINDOW, 2000.0, 1500.0));
    let view = system.view_handles();
    let service = Arc::new(service(system));

    let lines = stream_lines(
        &service,
        json!({ "window_id": DOC_WINDOW, "max_edge": 4000, "fps": 30 }),
        1,
    );

    assert_eq!(
        view.captures()[0].max_edge,
        VIEW_STREAM_MAX_EDGE,
        "{:?}",
        view.captures()
    );
    let ViewStreamLine::Config(config) = line_of(&lines[0]) else {
        panic!("第一行应当是解码配置：{}", lines[0]);
    };
    assert_eq!((config.width, config.height), (1600, 1200));
}

#[test]
fn 客户端中途断开_停止取流释放资源() {
    let system = system_with(sized_window(DOC_WINDOW, 800.0, 600.0));
    let view = system.view_handles();
    let service = Arc::new(service(system));

    let lines = stream_lines(&service, stream_params(DOC_WINDOW), 3);

    assert_eq!(lines.len(), 3, "断开之后不再往外写：{lines:?}");
    assert_eq!(view.stopped(), 1, "断开即停止取流，只释放一次");
    let sent = view.frames_sent.load(Ordering::SeqCst);
    std::thread::sleep(Duration::from_millis(50));
    assert_eq!(
        view.frames_sent.load(Ordering::SeqCst),
        sent,
        "停了之后不再取帧"
    );
}

#[test]
fn 取流中窗口最小化或不在当前桌面_不出新帧也不报错_窗口关掉后推结束() {
    for hidden in [FakeWindowState::Minimized, FakeWindowState::OffScreen] {
        let system = system_with(sized_window(DOC_WINDOW, 800.0, 600.0));
        let view = system.view_handles();
        let service = Arc::new(service(system));

        let handle = spawn_stream(&service, stream_params(DOC_WINDOW), MemorySink::new(None));
        assert!(
            wait_for(STREAM_WAIT, || view.frames_sent.load(Ordering::SeqCst) >= 2),
            "{hidden:?}：先正常出两帧"
        );
        view.set_window_state(DOC_WINDOW, hidden);
        // 最小化那一刻可能有一帧在路上：稳住之后再数。
        std::thread::sleep(Duration::from_millis(30));
        let frozen = view.frames_sent.load(Ordering::SeqCst);
        std::thread::sleep(Duration::from_millis(80));
        assert_eq!(
            view.frames_sent.load(Ordering::SeqCst),
            frozen,
            "{hidden:?}：窗口看不见时不出新帧"
        );
        assert!(
            !handle.is_finished(),
            "{hidden:?}：窗口看不见不算结束，连接保持"
        );

        view.set_window_state(DOC_WINDOW, FakeWindowState::Closed);
        let lines = finish(handle);

        assert!(
            lines.iter().all(|line| line.get("error").is_none()),
            "{hidden:?}：最小化、不在当前桌面都不报错：{lines:?}"
        );
        let last = lines.last().expect("至少有配置一行");
        assert_eq!(
            last["result"],
            json!({ "end": "window_closed" }),
            "{hidden:?}：窗口关掉时最后一行是结束：{lines:?}"
        );
        assert_eq!(view.stopped(), 1, "{hidden:?}：结束时释放取流");
    }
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

#[test]
fn 别的请求占着串行锁时_照常出帧() {
    // 一个慢的读状态占住串行锁约 1.5 秒（每个节点读一次睡 50 毫秒）。
    let slow = window(
        DOC_WINDOW,
        true,
        flat_window("按钮", 30, Duration::from_millis(50)),
    );
    let system = FakeSystem::new().with_app(app(TEXTEDIT, "文本编辑", TEXTEDIT_PID, vec![slow]));
    let service = Arc::new(service_with_limits(
        system,
        Limits {
            max_traversal: Duration::from_secs(5),
            ..test_limits()
        },
    ));

    let reading = {
        let service = Arc::clone(&service);
        std::thread::spawn(move || {
            call(
                &service,
                "app.state",
                Some(json!({ "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW })),
            )
        })
    };
    std::thread::sleep(Duration::from_millis(100));

    let lines = stream_lines(&service, stream_params(DOC_WINDOW), 4);

    assert_eq!(lines.len(), 4, "{lines:?}");
    assert!(
        !reading.is_finished(),
        "流已经出了配置与三帧，读状态还占着串行锁：取流没有排在它后面"
    );
    let _ = reading.join();
}

#[test]
fn 取流中窗口被拖大小_再推一行新的解码配置_之后的帧接着出() {
    // 取流中用户把 800×600 点的窗口拖成 300×500 点（竖版）。
    let system = system_with(sized_window(DOC_WINDOW, 800.0, 600.0));
    let view = system.view_handles();
    let service = Arc::new(service(system));

    let handle = spawn_stream(
        &service,
        stream_params(DOC_WINDOW),
        MemorySink::new(Some(12)),
    );
    assert!(wait_for(STREAM_WAIT, || view
        .frames_sent
        .load(Ordering::SeqCst)
        >= 2));
    view.resize(DOC_WINDOW, 300.0, 500.0);
    let lines = finish(handle);

    let parsed: Vec<ViewStreamLine> = lines.iter().map(line_of).collect();
    let configs: Vec<(u32, u32)> = parsed
        .iter()
        .filter_map(|line| match line {
            ViewStreamLine::Config(config) => Some((config.width, config.height)),
            _ => None,
        })
        .collect();
    assert_eq!(
        configs,
        vec![(800, 600), (480, 800)],
        "开始一行配置，拖大小之后按新尺寸再来一行：{lines:?}"
    );
    let second = parsed
        .iter()
        .rposition(|line| matches!(line, ViewStreamLine::Config(_)))
        .unwrap();
    assert!(
        parsed[second + 1..]
            .iter()
            .any(|line| matches!(line, ViewStreamLine::Frame(_))),
        "新配置之后帧接着出：{lines:?}"
    );
    assert_eq!(view.stopped(), 1, "同一路流，不重新开始");
}

// ---------- 开流后一直没有第一帧 ----------

/// 等第一帧的时限缩到 300 毫秒；默认 5 秒由 `等第一帧的时限默认_5_秒` 单独锁住。
const FIRST_FRAME_LIMIT: Duration = Duration::from_millis(300);

fn stall_service(system: FakeSystem) -> Arc<Service<FakeSystem>> {
    let limits = Limits {
        view_first_frame: FIRST_FRAME_LIMIT,
        ..test_limits()
    };
    Arc::new(Service::new(system, limits, PeerCheck::SameUser))
}

#[test]
fn 窗口一直在屏上_到时还没有第一帧_回一行错误后结束_释放取流() {
    let system = system_with(sized_window(DOC_WINDOW, 800.0, 600.0));
    let view = system.view_handles();
    view.stall.store(true, Ordering::SeqCst);
    let service = stall_service(system);

    let started = Instant::now();
    let lines = finish(spawn_stream(
        &service,
        stream_params(DOC_WINDOW),
        MemorySink::new(None),
    ));
    let elapsed = started.elapsed();

    assert_eq!(lines.len(), 2, "配置一行、错误一行：{lines:?}");
    assert!(
        matches!(line_of(&lines[0]), ViewStreamLine::Config(_)),
        "第一行照常是解码配置：{lines:?}"
    );
    assert_eq!(lines[1]["id"], 7);
    assert!(lines[1].get("error").is_some(), "最后一行是错误：{lines:?}");
    assert!(elapsed >= FIRST_FRAME_LIMIT, "不到时限不结束：{elapsed:?}");
    assert_eq!(view.stopped(), 1, "结束时释放取流");
}

#[test]
fn 出过第一帧之后很久没有新帧_不算卡住_连接保持() {
    let system = system_with(sized_window(DOC_WINDOW, 800.0, 600.0));
    let view = system.view_handles();
    let service = stall_service(system);

    let handle = spawn_stream(&service, stream_params(DOC_WINDOW), MemorySink::new(None));
    assert!(
        wait_for(STREAM_WAIT, || view.frames_sent.load(Ordering::SeqCst) >= 1),
        "先出第一帧"
    );
    // 静止的窗口出过第一帧之后可以很久没有新帧：只看第一帧。
    view.stall.store(true, Ordering::SeqCst);
    std::thread::sleep(FIRST_FRAME_LIMIT * 3);
    assert!(!handle.is_finished(), "出过第一帧就不按卡住结束");

    view.set_window_state(DOC_WINDOW, FakeWindowState::Closed);
    let lines = finish(handle);
    assert!(
        lines.iter().all(|line| line.get("error").is_none()),
        "不报错：{lines:?}"
    );
    assert_eq!(
        lines.last().unwrap()["result"],
        json!({ "end": "window_closed" })
    );
}

#[test]
fn 最小化或不在当前桌面期间不计时_回到屏上之后满时限才报() {
    for hidden in [FakeWindowState::Minimized, FakeWindowState::OffScreen] {
        let system = system_with(sized_window(DOC_WINDOW, 800.0, 600.0));
        let view = system.view_handles();
        view.stall.store(true, Ordering::SeqCst);
        view.set_window_state(DOC_WINDOW, hidden);
        let service = stall_service(system);

        let handle = spawn_stream(&service, stream_params(DOC_WINDOW), MemorySink::new(None));
        std::thread::sleep(FIRST_FRAME_LIMIT * 3);
        assert!(
            !handle.is_finished(),
            "{hidden:?}：窗口不在屏上时不计时，过了三倍时限也不结束"
        );

        view.set_window_state(DOC_WINDOW, FakeWindowState::Normal);
        let back = Instant::now();
        let lines = finish(handle);
        let waited = back.elapsed();

        assert!(
            lines.last().unwrap().get("error").is_some(),
            "{hidden:?}：回到屏上之后仍没有第一帧，回错误：{lines:?}"
        );
        assert!(
            waited >= FIRST_FRAME_LIMIT,
            "{hidden:?}：回到屏上之后从头计时，满时限才报：{waited:?}"
        );
        assert_eq!(view.stopped(), 1, "{hidden:?}：结束时释放取流");
    }
}

#[test]
fn 在屏上等了一会儿又最小化_回来之后从头计时() {
    let system = system_with(sized_window(DOC_WINDOW, 800.0, 600.0));
    let view = system.view_handles();
    view.stall.store(true, Ordering::SeqCst);
    let service = stall_service(system);

    let handle = spawn_stream(&service, stream_params(DOC_WINDOW), MemorySink::new(None));
    std::thread::sleep(FIRST_FRAME_LIMIT * 2 / 3);
    view.set_window_state(DOC_WINDOW, FakeWindowState::Minimized);
    std::thread::sleep(FIRST_FRAME_LIMIT);
    view.set_window_state(DOC_WINDOW, FakeWindowState::Normal);
    let back = Instant::now();
    std::thread::sleep(FIRST_FRAME_LIMIT / 2);
    assert!(
        !handle.is_finished(),
        "「一直在屏上」才算：最小化之前在屏上的那段不累计"
    );
    let lines = finish(handle);
    assert!(back.elapsed() >= FIRST_FRAME_LIMIT, "回来之后满时限才报");
    assert!(lines.last().unwrap().get("error").is_some(), "{lines:?}");
}

#[test]
fn 等第一帧的时限默认_5_秒() {
    assert_eq!(Limits::default().view_first_frame, Duration::from_secs(5));
}
