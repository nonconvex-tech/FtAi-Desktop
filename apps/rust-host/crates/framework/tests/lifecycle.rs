//! 运行中把一个插件停用、启用各十轮，它注册的服务、监听、依赖等待、子作用域与后台任务全部撤销又恢复，
//! 内存与任务数不增长。单独一个测试二进制：计数分配器统计整个进程，与其他测试并行会互相干扰。

use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::Arc;
use std::sync::atomic::{AtomicIsize, Ordering};
use std::time::Duration;

use ftai_framework::{App, Census, Context, Event, PluginSpec, PluginStatus, ServiceKey};
use serde_json::json;

struct Counting;

static LIVE_BYTES: AtomicIsize = AtomicIsize::new(0);

unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        LIVE_BYTES.fetch_add(layout.size() as isize, Ordering::Relaxed);
        unsafe { System.alloc(layout) }
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        LIVE_BYTES.fetch_sub(layout.size() as isize, Ordering::Relaxed);
        unsafe { System.dealloc(ptr, layout) }
    }
}

#[global_allocator]
static ALLOCATOR: Counting = Counting;

struct Tick;
impl Event for Tick {
    const NAME: &'static str = "test/tick";
    type Input = ();
    type Output = ();
}

struct Tools(Vec<String>);
const TOOLS: ServiceKey<Tools> = ServiceKey::new("test-tools");
const CLOCK: ServiceKey<u64> = ServiceKey::new("test-clock");

/// 模拟一个核心插件：提供服务、监听事件、依赖另一项服务、开子作用域、起常驻后台任务。
fn sample_plugin() -> PluginSpec {
    PluginSpec::new("sample", |ctx: Context, _: ()| async move {
        ctx.provide(TOOLS, Arc::new(Tools(vec!["shell".into(), "read".into()])))?;
        ctx.on::<Tick, _, _>(|()| async {});
        ctx.inject(&[CLOCK.name()], |inner| {
            inner.on::<Tick, _, _>(|()| async {});
        });
        let agent = ctx.child("agent");
        agent.on::<Tick, _, _>(|()| async {});
        ctx.spawn(async {
            loop {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        });
        Ok(())
    })
}

fn alive_tasks() -> usize {
    tokio::runtime::Handle::current()
        .metrics()
        .num_alive_tasks()
}

/// 等存活任务数回到 `expected`：跑完或被中止的任务要等运行时下一次调度才回收（apply 本身也是一个任务）。
async fn settle_tasks(expected: usize) -> usize {
    for _ in 0..100 {
        if alive_tasks() == expected {
            break;
        }
        tokio::time::sleep(Duration::from_millis(1)).await;
    }
    alive_tasks()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ten_rounds_of_disable_enable_leave_nothing_behind() {
    let app = App::new();
    app.context().provide(CLOCK, Arc::new(0)).unwrap();
    app.register(sample_plugin()).unwrap();
    let baseline: Census = app.context().census();
    let baseline_tasks = alive_tasks();

    let mut bytes_after_round = Vec::new();
    for _ in 0..10 {
        app.enable("sample", json!(null)).unwrap();
        assert_eq!(app.settled("sample").await.unwrap(), PluginStatus::Active);
        let census = app.context().census();
        assert_eq!(app.context().get(TOOLS).unwrap().0, ["shell", "read"]);
        assert_eq!(census.listeners, baseline.listeners + 3);
        assert_eq!(census.services, baseline.services + 1);
        assert_eq!(
            census.injections,
            baseline.injections + 2,
            "plugin's own inject plus its inner one"
        );
        assert_eq!(settle_tasks(baseline_tasks + 1).await, baseline_tasks + 1);

        app.disable("sample").unwrap();
        assert_eq!(app.status("sample"), Some(PluginStatus::Disabled));
        assert!(app.context().get(TOOLS).is_none());
        assert_eq!(app.context().census(), baseline);
        assert_eq!(settle_tasks(baseline_tasks).await, baseline_tasks);
        bytes_after_round.push(LIVE_BYTES.load(Ordering::Relaxed));
    }

    // 第一轮会留下一次性的分配（哈希表扩容、运行时的定时器轮等）；之后每轮结束时的存活内存不再增长
    let settled = bytes_after_round[1];
    let last = *bytes_after_round.last().unwrap();
    assert!(
        last - settled < 4 * 1024,
        "live bytes grew from {settled} to {last}: {bytes_after_round:?}"
    );
}
