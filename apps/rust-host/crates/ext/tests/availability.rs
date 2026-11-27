//! 受管控能力键的可用性（`ftai_ext::availability`）：宿主没提供服务时按不可用；`subscribe` 跟随提供方的变化；`follow` 每次变化重建
//! 子作用域、旧作用域上的注册随之撤销、交给插件的是当前值、依次执行。
//!
//! 提供方用测试里的一份内存实现（每个键一个 watch），只经公开的 trait 与服务键接入，不依赖宿主的实现。

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use ftai_ext::availability::{self, AvailabilityService, CAPABILITY_AVAILABILITY};
use ftai_framework::App;
use tokio::sync::watch;

const KEY: &str = "@ftai/browser-extension";

/// 内存里的提供方：每个键一个开关，没设过的按不可用。
#[derive(Default)]
struct Memory(Mutex<HashMap<String, watch::Sender<bool>>>);

impl Memory {
    fn sender(&self, key: &str) -> watch::Sender<bool> {
        self.0
            .lock()
            .unwrap()
            .entry(key.to_owned())
            .or_insert_with(|| watch::Sender::new(false))
            .clone()
    }

    fn set(&self, key: &str, available: bool) {
        self.sender(key).send_replace(available);
    }
}

impl AvailabilityService for Memory {
    fn subscribe(&self, key: &str) -> watch::Receiver<bool> {
        self.sender(key).subscribe()
    }
}

fn provide(app: &App) -> Arc<Memory> {
    let memory = Arc::new(Memory::default());
    app.context()
        .provide(
            CAPABILITY_AVAILABILITY,
            memory.clone() as Arc<dyn AvailabilityService>,
        )
        .unwrap();
    memory
}

async fn settle() {
    tokio::time::sleep(Duration::from_millis(30)).await;
}

/// 跟随时记下的事：`apply` 交来的值，以及挂在各代子作用域上的 effect 何时执行。
type Log = Arc<Mutex<Vec<String>>>;

fn record(log: &Log, entry: impl Into<String>) {
    log.lock().unwrap().push(entry.into());
}

fn entries(log: &Log) -> Vec<String> {
    log.lock().unwrap().clone()
}

/// 跟随 `KEY`：每一代子作用域上挂一个 effect，撤销时记 `off:<值>`。
fn follow_recording(app: &App, log: &Log) {
    let recording = log.clone();
    availability::follow(app.context(), KEY, "work", move |scope, available| {
        let recording = recording.clone();
        record(&recording, format!("on:{available}"));
        let closing = recording.clone();
        scope.effect(move || record(&closing, format!("off:{available}")));
        async {}
    });
}

/// 宿主没提供服务：订阅一直是不可用；跟随时照不可用建一次子作用域交给插件。
#[tokio::test]
async fn without_the_service_everything_is_unavailable() {
    let app = App::new();
    assert!(!*availability::subscribe(app.context(), KEY).borrow());
    let log: Log = Arc::default();
    follow_recording(&app, &log);
    settle().await;
    assert_eq!(entries(&log), ["on:false"]);
}

/// `subscribe` 跟随提供方：先给当前值，之后每次变化都收得到。没登记过的键一直不可用。
#[tokio::test]
async fn subscribe_follows_the_provider() {
    let app = App::new();
    let memory = provide(&app);
    let mut receiver = availability::subscribe(app.context(), KEY);
    assert!(!*receiver.borrow_and_update());
    memory.set(KEY, true);
    tokio::time::timeout(Duration::from_secs(1), receiver.changed())
        .await
        .expect("the change did not arrive")
        .unwrap();
    assert!(*receiver.borrow_and_update());
    assert!(!*availability::subscribe(app.context(), "@ftai/unknown").borrow());
}

/// 每次变化重建子作用域：先撤销上一代（其上的 effect 执行），再按当前值建新的；同值不重建；插件撤销时最后一代随之撤销。
#[tokio::test]
async fn every_change_rebuilds_the_scope_with_the_current_value() {
    let app = App::new();
    let memory = provide(&app);
    let log: Log = Arc::default();
    follow_recording(&app, &log);
    settle().await;
    memory.set(KEY, true);
    settle().await;
    // 同值不重建
    memory.set(KEY, true);
    settle().await;
    memory.set(KEY, false);
    settle().await;
    assert_eq!(
        entries(&log),
        ["on:false", "off:false", "on:true", "off:true", "on:false"]
    );
    app.context().dispose();
    assert_eq!(
        entries(&log),
        [
            "on:false",
            "off:false",
            "on:true",
            "off:true",
            "on:false",
            "off:false"
        ]
    );
}

/// 旧作用域上的注册被撤销：在可用那一代提供的服务，变成不可用之后从子作用域与父作用域上都取不到。
#[tokio::test]
async fn registrations_on_the_old_scope_are_withdrawn() {
    struct Marker;
    const MARKER: ftai_framework::ServiceKey<Marker> =
        ftai_framework::ServiceKey::new("test.availabilityMarker");
    let app = App::new();
    let memory = provide(&app);
    memory.set(KEY, true);
    let scopes: Arc<Mutex<Vec<ftai_framework::Context>>> = Arc::default();
    let keeping = scopes.clone();
    availability::follow(app.context(), KEY, "work", move |scope, available| {
        if available {
            scope.provide(MARKER, Arc::new(Marker)).unwrap();
        }
        keeping.lock().unwrap().push(scope);
        async {}
    });
    settle().await;
    assert!(app.context().get(MARKER).is_some());
    memory.set(KEY, false);
    settle().await;
    assert!(app.context().get(MARKER).is_none());
    let scopes = scopes.lock().unwrap();
    assert_eq!(scopes.len(), 2, "one scope per value");
    assert!(scopes[1].get(MARKER).is_none());
}

/// `apply` 依次执行：上一次没做完时到达的变化，等它做完再处理，不并行；中途来回切换只按最后的值收尾。
#[tokio::test]
async fn applies_run_one_after_another() {
    let app = App::new();
    let memory = provide(&app);
    let log: Log = Arc::default();
    let recording = log.clone();
    availability::follow(app.context(), KEY, "work", move |_scope, available| {
        let recording = recording.clone();
        async move {
            record(&recording, format!("start:{available}"));
            tokio::time::sleep(Duration::from_millis(60)).await;
            record(&recording, format!("end:{available}"));
        }
    });
    tokio::time::sleep(Duration::from_millis(10)).await;
    // 第一次 apply 还在跑：这期间翻两次
    memory.set(KEY, true);
    memory.set(KEY, false);
    memory.set(KEY, true);
    tokio::time::sleep(Duration::from_millis(300)).await;
    let log = entries(&log);
    // 每次 start 之后紧跟同一个值的 end，没有交错
    for pair in log.chunks(2) {
        assert_eq!(pair.len(), 2, "{log:?}");
        assert_eq!(
            pair[0].replace("start:", ""),
            pair[1].replace("end:", ""),
            "{log:?}"
        );
        assert!(
            pair[0].starts_with("start:") && pair[1].starts_with("end:"),
            "{log:?}"
        );
    }
    assert_eq!(log.first().map(String::as_str), Some("start:false"));
    assert_eq!(log.last().map(String::as_str), Some("end:true"), "{log:?}");
}

/// 只给核心插件用，不进 TS 插件的服务表（插件 SDK 的 `ctx` 上没有它）。
#[test]
fn the_service_is_not_offered_to_ts_plugins() {
    let config = ftai_ext::ts_config();
    let services = ftai_ext::services(&config);
    assert!(
        services
            .iter()
            .all(|service| service.name != "capabilityAvailability"
                && service.key != "capabilityAvailability"),
        "capabilityAvailability must stay out of the TS service table"
    );
}
