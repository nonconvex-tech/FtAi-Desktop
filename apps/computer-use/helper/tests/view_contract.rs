//! 画中画的协议契约：协议 crate 里新加的方法名、参数与流的行格式，小程序这一侧都按同一份认。
//!
//! 同时加载两侧（`cu-protocol` 的类型与方法表、小程序的请求处理），锁住「两侧各自都绿、合起来是断的」
//! 那类错：方法名拼错、参数字段名对不上、帧的字段多了或少了。

mod common;

use common::*;
use cu_helper::service::ViewSink;
use cu_protocol::{
    AppFocusParams, AppIconParams, CursorShowParams, Method, ViewStreamLine, ViewStreamParams,
    ViewWatchParams,
};
use serde_json::{Value, json};
use std::collections::BTreeSet;

#[test]
fn 协议里的画中画方法_线上名字固定_小程序都认得() {
    let service = service(FakeSystem::new().with_app(textedit()));
    let cases: [(Method, &str, Value); 4] = [
        (
            Method::CursorShow,
            "cursor.show",
            serde_json::to_value(CursorShowParams {
                window_id: DOC_WINDOW,
                x: 10.0,
                y: 20.0,
                pulse: true,
            })
            .unwrap(),
        ),
        (Method::CursorHide, "cursor.hide", json!({})),
        (
            Method::AppFocus,
            "app.focus",
            serde_json::to_value(AppFocusParams {
                bundle_id: TEXTEDIT.to_string(),
                window_id: DOC_WINDOW,
            })
            .unwrap(),
        ),
        // 卡片上的应用图标。
        (
            Method::AppIcon,
            "app.icon",
            serde_json::to_value(AppIconParams {
                bundle_id: TEXTEDIT.to_string(),
            })
            .unwrap(),
        ),
    ];
    for (method, name, params) in cases {
        assert_eq!(method.as_str(), name);
        assert_eq!(Method::parse(name), Some(method));
        assert!(Method::ALL.contains(&method), "{name} 在方法表里");
        // 参数按协议的类型序列化后发给小程序：字段名两侧一致，小程序不回参数错误或方法不存在。
        let reply = call(&service, name, Some(params));
        assert!(
            reply.get("error").is_none(),
            "{name} 按协议的参数应当成功：{reply}"
        );
    }
    assert_eq!(Method::ViewStream.as_str(), "view.stream");
    assert_eq!(Method::parse("view.stream"), Some(Method::ViewStream));
}

/// 收满几行就当客户端断开。
struct Collect(Vec<String>, usize);

impl ViewSink for Collect {
    fn send(&mut self, line: &str) -> bool {
        if self.0.len() >= self.1 {
            return false;
        }
        self.0.push(line.to_string());
        true
    }
    fn closed(&self) -> bool {
        self.0.len() >= self.1
    }
}

fn keys(value: &Value) -> BTreeSet<String> {
    value
        .as_object()
        .map(|object| object.keys().cloned().collect())
        .unwrap_or_default()
}

#[test]
fn 小程序推的每一行_按协议的行格式解析_帧只有_data_key_ts_三个字段() {
    let service = service(FakeSystem::new().with_app(textedit()));
    let params = serde_json::to_value(ViewStreamParams {
        window_id: DOC_WINDOW,
        max_edge: 800,
        fps: 30,
    })
    .unwrap();
    let mut sink = Collect(Vec::new(), 3);

    service.stream_view(json!("view-1"), Some(params), PEER, &mut sink);

    assert_eq!(sink.0.len(), 3, "{:?}", sink.0);
    let replies: Vec<Value> = sink.0.iter().map(|line| parse_reply(line)).collect();
    for reply in &replies {
        assert_eq!(reply["jsonrpc"], "2.0");
        assert_eq!(reply["id"], "view-1", "同一个请求 id：{reply}");
    }
    let config = &replies[0]["result"];
    assert!(
        matches!(
            serde_json::from_value::<ViewStreamLine>(config.clone()),
            Ok(ViewStreamLine::Config(_))
        ),
        "{config}"
    );
    // 真实小程序固定出 Annex B，配置里只有这三个键，没有 `description`（avcC）：界面一半据此按 Annex B 配解码器。
    assert_eq!(
        keys(config),
        ["codec", "height", "width"]
            .map(String::from)
            .into_iter()
            .collect(),
        "{config}"
    );
    for reply in &replies[1..] {
        let frame = &reply["result"];
        assert!(
            matches!(
                serde_json::from_value::<ViewStreamLine>(frame.clone()),
                Ok(ViewStreamLine::Frame(_))
            ),
            "{frame}"
        );
        assert_eq!(
            keys(frame),
            ["data", "key", "ts"]
                .map(String::from)
                .into_iter()
                .collect(),
            "{frame}"
        );
    }
}

#[test]
fn 结束行按协议解析成窗口关掉() {
    let line: ViewStreamLine = serde_json::from_value(json!({ "end": "window_closed" })).unwrap();
    assert!(matches!(line, ViewStreamLine::End(_)), "{line:?}");

    // 小程序推的结束行也是这个形状。
    let system = FakeSystem::new().with_app(textedit());
    let view = system.view_handles();
    view.set_window_state(DOC_WINDOW, FakeWindowState::Normal);
    let service = service(system);
    let mut sink = Collect(Vec::new(), usize::MAX);
    let closer = {
        let view = view.clone();
        std::thread::spawn(move || {
            wait_for(std::time::Duration::from_secs(5), || {
                view.frames_sent.load(std::sync::atomic::Ordering::SeqCst) >= 1
            });
            view.set_window_state(DOC_WINDOW, FakeWindowState::Closed);
        })
    };
    service.stream_view(
        json!(1),
        Some(json!({ "window_id": DOC_WINDOW, "max_edge": 800, "fps": 30 })),
        PEER,
        &mut sink,
    );
    closer.join().unwrap();
    let last = parse_reply(sink.0.last().expect("至少一行"));
    assert!(
        matches!(
            serde_json::from_value::<ViewStreamLine>(last["result"].clone()),
            Ok(ViewStreamLine::End(_))
        ),
        "{last}"
    );
}

/// 插件按协议的 `ViewWatchParams` 发 `view.watch`，小程序认得这两个字段；窗口关掉时回的那一行，
/// 插件按协议的行格式解析成「窗口关掉」（与 `view.stream` 的结束行同一个形状）。
#[test]
fn 盯窗口的方法名_参数与结束行_两侧按同一份协议认() {
    assert_eq!(Method::ViewWatch.as_str(), "view.watch");
    assert_eq!(Method::parse("view.watch"), Some(Method::ViewWatch));
    assert!(Method::ALL.contains(&Method::ViewWatch));

    let system = FakeSystem::new().with_app(textedit());
    let view = system.view_handles();
    let service = service(system);
    let params = serde_json::to_value(ViewWatchParams {
        bundle_id: TEXTEDIT.to_string(),
        window_id: DOC_WINDOW,
    })
    .unwrap();
    let closer = {
        let view = view.clone();
        std::thread::spawn(move || {
            wait_for(std::time::Duration::from_secs(5), || {
                !view.watches().is_empty()
            });
            view.set_window_state(DOC_WINDOW, FakeWindowState::Closed);
        })
    };
    let mut sink = Collect(Vec::new(), usize::MAX);

    service.watch_window(json!("watch-1"), Some(params), PEER, &mut sink);
    closer.join().unwrap();

    assert_eq!(sink.0.len(), 1, "只回一行：{:?}", sink.0);
    let reply = parse_reply(&sink.0[0]);
    assert_eq!(reply["jsonrpc"], "2.0");
    assert_eq!(reply["id"], "watch-1", "{reply}");
    assert!(
        matches!(
            serde_json::from_value::<ViewStreamLine>(reply["result"].clone()),
            Ok(ViewStreamLine::End(_))
        ),
        "{reply}"
    );
    assert_eq!(
        keys(&reply["result"]),
        ["end"].map(String::from).into_iter().collect(),
        "{reply}"
    );
}
