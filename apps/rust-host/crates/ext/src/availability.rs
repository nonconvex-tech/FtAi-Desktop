//! 受管控能力键的可用性。
//!
//! 能力键不是插件行（不进「功能与插件」页、用户不能开关），而是核心插件里由远程开关决定开不开放的一部分，如 Chrome 扩展的
//! `@ftai/browser-extension`。宿主在组合里登记它，远程开关照受管控行的规则给它算出能不能用，安装说明给了强制开关时固定开或关。
//! 核心插件按键订阅，在 [`follow`] 交给它的子作用域里注册当前那一套（能用时一套、不能用时另一套），变化时整个子作用域撤销重建，
//! 旧的注册随之撤下。
//!
//! 这里只认宿主登记过的能力键：插件行的可用性由宿主按行停用、启用，不经这里，拿插件行的包名订阅只会一直是不可用。宿主没提供
//! 服务（测试、只有部分插件的组合）或键没登记时一律按不可用（fail-closed）。只给核心插件用，不进 TS 插件的服务表。

use std::future::Future;

use ftai_framework::{Context, ServiceKey};
use tokio::sync::watch;

/// 可用性的提供方（宿主提供）。
pub trait AvailabilityService: Send + Sync {
    /// 能力键 `key` 此刻能不能用、之后每次变化；没登记的键一直不可用。
    fn subscribe(&self, key: &str) -> watch::Receiver<bool>;
}

pub const CAPABILITY_AVAILABILITY: ServiceKey<dyn AvailabilityService> =
    ServiceKey::new("capabilityAvailability");

/// 订阅能力键 `key`。宿主没提供服务时一直不可用。
pub fn subscribe(ctx: &Context, key: &str) -> watch::Receiver<bool> {
    ctx.get(CAPABILITY_AVAILABILITY)
        .map(|service| service.subscribe(key))
        .unwrap_or_else(|| watch::channel(false).1)
}

/// 在 `ctx` 上跟随能力键 `key`：先按当前值建子作用域 `name` 交给 `apply`，之后值变了就撤销旧的、建新的再交一次；
/// `apply` 依次执行，上一次做完才做下一次。随 `ctx` 撤销停止跟随，子作用域随之撤销。
///
/// 第一次交给 `apply` 是在本函数里同步做的：插件在 `apply` 里同步完成的注册，插件启动完时就已就绪，不必等后台任务。
/// 同 [`crate::switch::follow`]，订阅的是插件启动这一刻的提供方：宿主在插件启动之前提供服务（crates/host 的 src/runtime.rs），
/// 之后才出现的提供方不会被跟上。提供方丢掉发送端（宿主正在退出）时停在最后的值。
pub fn follow<F, Fut>(ctx: &Context, key: &str, name: &'static str, apply: F)
where
    F: Fn(Context, bool) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = ()> + Send + 'static,
{
    let mut changes = subscribe(ctx, key);
    let parent = ctx.clone();
    let mut last = *changes.borrow_and_update();
    let mut work = parent.child(name);
    let first = apply(work.clone(), last);
    ctx.spawn(async move {
        first.await;
        loop {
            if changes.changed().await.is_err() || !parent.is_active() {
                return;
            }
            // 上一次 apply 期间来回切换过：只按此刻的值收尾，同值不重建
            let now = *changes.borrow_and_update();
            if now == last {
                continue;
            }
            last = now;
            work.dispose();
            work = parent.child(name);
            apply(work.clone(), now).await;
        }
    });
}
