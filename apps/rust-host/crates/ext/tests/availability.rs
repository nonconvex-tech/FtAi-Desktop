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
