//! 一方功能的开关（docs/features/feature-pages.md 的「功能开关」）。
//!
//! 一方功能的插件常驻，开关只管它的工作部分：关着时不读外部数据（如其他应用的文件与内存）、不在后台运行、不连外部服务、
//! 不给模型工具；设置、本地数据与状态照常可用。「功能与插件」页、功能页与命令行（`ftai remote-control on | off`）改的都是
//! 同一份，由宿主记在插件目录的 `disabled.json`（crates/plugin-host 的 `Switches`），桌面端与只有命令行的宿主都提供。
//!
//! 核心插件按自己的组合名跟随所在的那一行：[`scope`] 在开着时建一个子作用域交给插件，工作都挂在它上面，关上时撤销，其上的注册、
//! effect 与任务一起释放——关着时工作的代码没有作用域可挂，不靠各处判断开关。要自己排先后的插件用 [`follow`]。
//!
//! 宿主没提供（测试、只有部分插件的组合）或插件不在有开关的行上时一律按关着，插件不工作（fail-closed）。只给核心插件用，
//! 不进 TS 插件的服务表。

use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, Mutex};

use ftai_framework::{Context, ServiceKey};
use tokio::sync::watch;

/// 开关的保存方（宿主提供）。
pub trait FeatureSwitches: Send + Sync {
    /// 核心插件 `plugin`（组合名）所在那一行开没开；不在有开关的行上时为 None。
    fn subscribe(&self, plugin: &str) -> Option<watch::Receiver<bool>>;
    /// 打开或关上 `plugin` 所在的那一行：记下之后才返回，跟随者随后收到。
    fn set(&self, plugin: &str, on: bool) -> anyhow::Result<()>;
}

pub const FEATURE_SWITCHES: ServiceKey<dyn FeatureSwitches> = ServiceKey::new("featureSwitches");

/// 订阅 `plugin` 所在那一行的开关。宿主没提供或不在有开关的行上时一直关着。
pub fn subscribe(ctx: &Context, plugin: &str) -> watch::Receiver<bool> {
    ctx.get(FEATURE_SWITCHES)
        .and_then(|switches| switches.subscribe(plugin))
        .unwrap_or_else(|| watch::channel(false).1)
}

/// 此刻开没开：插件起来时据此定初值（[`follow`] 的第一次调用随后才到）。
pub fn current(ctx: &Context, plugin: &str) -> bool {
    *subscribe(ctx, plugin).borrow()
}

/// 打开或关上 `plugin` 所在的那一行（命令行与插件自己的入口用，如远程控制的 `turnOn`）。宿主没提供时失败。
pub fn set(ctx: &Context, plugin: &str, on: bool) -> anyhow::Result<()> {
    let switches = ctx
        .get(FEATURE_SWITCHES)
        .ok_or_else(|| anyhow::anyhow!("feature switches are not provided"))?;
    switches.set(plugin, on)
}

/// 在 `ctx` 上跟随 `plugin` 的开关：先按当前的调一次 `apply`，之后变了才再调；`apply` 依次执行，上一次做完才做下一次。
/// 随 `ctx` 撤销停止跟随。
pub fn follow<F, Fut>(ctx: &Context, plugin: &str, apply: F)
where
    F: Fn(bool) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = ()> + Send + 'static,
{
    let mut switch = subscribe(ctx, plugin);
    ctx.spawn(async move {
        let mut last = None;
        loop {
            let now = *switch.borrow_and_update();
            if last != Some(now) {
                last = Some(now);
                apply(now).await;
            }
            // 保存方已丢掉（宿主正在退出）：停在当前状态，作用域随插件撤销
            if switch.changed().await.is_err() {
                return;
            }
        }
    });
}

/// 开着时在 `ctx` 下建子作用域 `name` 交给 `apply`，关上时撤销它（其上的注册、effect 与任务一起释放）；`apply` 依次执行。
/// 随 `ctx` 撤销停止跟随，子作用域随之撤销。
pub fn scope<F, Fut>(ctx: &Context, plugin: &str, name: &'static str, apply: F)
where
    F: Fn(Context) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = ()> + Send + 'static,
{
    let parent = ctx.clone();
    let work: Arc<Mutex<Option<Context>>> = Arc::default();
    follow(ctx, plugin, move |on| {
        let previous = work.lock().unwrap().take();
        if let Some(previous) = previous {
            previous.dispose();
        }
        let started = on.then(|| {
            let child = parent.child(name);
            *work.lock().unwrap() = Some(child.clone());
            apply(child)
        });
        async move {
            if let Some(started) = started {
                started.await;
            }
        }
    });
}

/// 内存里的开关：测试与只有部分插件的组合用。每个插件名一个开关，没设过的按 `initial`。
pub struct MemorySwitches {
    initial: bool,
    switches: Mutex<HashMap<String, watch::Sender<bool>>>,
}

impl MemorySwitches {
    pub fn new(initial: bool) -> Arc<MemorySwitches> {
        Arc::new(MemorySwitches {
            initial,
            switches: Mutex::default(),
        })
    }

    /// 此刻开没开。
    pub fn get(&self, plugin: &str) -> bool {
        *self.sender(plugin).borrow()
    }

    fn sender(&self, plugin: &str) -> watch::Sender<bool> {
        self.switches
            .lock()
            .unwrap()
            .entry(plugin.to_owned())
            .or_insert_with(|| watch::Sender::new(self.initial))
            .clone()
    }
}

impl FeatureSwitches for MemorySwitches {
    fn subscribe(&self, plugin: &str) -> Option<watch::Receiver<bool>> {
        Some(self.sender(plugin).subscribe())
    }

    fn set(&self, plugin: &str, on: bool) -> anyhow::Result<()> {
        self.sender(plugin).send_replace(on);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    async fn settle() {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    /// 宿主没提供时按关着，`set` 失败。
    #[tokio::test]
    async fn without_switches_everything_stays_off() {
        let app = ftai_framework::App::new();
        assert!(!current(&app.context(), "x"));
        assert!(set(&app.context(), "x", true).is_err());
    }

    /// 开着时有子作用域，关上时撤销（挂在上面的 effect 随之执行），再开时是新的一个。
    #[tokio::test]
    async fn the_scope_exists_only_while_on() {
        let app = ftai_framework::App::new();
        let switches = MemorySwitches::new(false);
        app.context()
            .provide(
                FEATURE_SWITCHES,
                switches.clone() as Arc<dyn FeatureSwitches>,
            )
            .unwrap();
        let events = Arc::new(Mutex::new(Vec::<&str>::new()));
        let record = events.clone();
        scope(&app.context(), "x", "work", move |work| {
            let record = record.clone();
            record.lock().unwrap().push("on");
            work.effect(move || record.lock().unwrap().push("off"));
            async {}
        });
        settle().await;
        assert!(events.lock().unwrap().is_empty());
        set(&app.context(), "x", true).unwrap();
        settle().await;
        set(&app.context(), "x", false).unwrap();
        settle().await;
        set(&app.context(), "x", true).unwrap();
        settle().await;
        assert_eq!(*events.lock().unwrap(), ["on", "off", "on"]);
        app.context().dispose();
        assert_eq!(*events.lock().unwrap(), ["on", "off", "on", "off"]);
    }
}
