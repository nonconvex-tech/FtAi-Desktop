//! 插件框架的行为：作用域与 effect、服务与依赖等待、事件的几种分发与顺序、插件的启用与停用。

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use ftai_framework::{
    App, Context, Event, HookError, PLUGINS, PluginSpec, PluginStatus, ServiceKey, Waterfall,
};
use serde::Deserialize;
use serde_json::json;

struct Ping;
impl Event for Ping {
    const NAME: &'static str = "test/ping";
    type Input = u32;
    type Output = ();
}

struct Ask;
impl Event for Ask {
    const NAME: &'static str = "test/ask";
    type Input = u32;
    type Output = Option<String>;
}

struct Check;
impl Event for Check {
    const NAME: &'static str = "test/check";
    type Input = u32;
    type Output = Result<(), String>;
}

/// 审批式的瀑布：监听者可以改判，也可以交给后面的部分。
struct Approve;
impl Waterfall for Approve {
    const NAME: &'static str = "test/approve";
    type Input = Vec<&'static str>;
    type Output = Result<String, HookError>;
}

struct Counter;
const COUNTER: ServiceKey<Counter> = ServiceKey::new("counter");
const LABEL: ServiceKey<String> = ServiceKey::new("label");

trait Greeter: Send + Sync {
    fn greet(&self) -> String;
}
struct English;
impl Greeter for English {
    fn greet(&self) -> String {
        "hello".into()
    }
}
const GREETER: ServiceKey<dyn Greeter> = ServiceKey::new("greeter");

#[tokio::test]
async fn effects_run_in_reverse_order_and_once() {
    let app = App::new();
    let ctx = app.context().child("plugin");
    let log = Arc::new(Mutex::new(Vec::new()));
    for index in 0..3 {
        let log = log.clone();
        ctx.effect(move || log.lock().unwrap().push(index));
    }
    ctx.dispose();
    ctx.dispose();
    assert_eq!(*log.lock().unwrap(), vec![2, 1, 0]);
    // 撤销后的注册立即释放，不会挂上去
    let log2 = log.clone();
    ctx.effect(move || log2.lock().unwrap().push(9));
    assert_eq!(*log.lock().unwrap(), vec![2, 1, 0, 9]);
}

#[tokio::test]
async fn child_scope_disposed_alone_leaves_no_entry_in_parent() {
    let app = App::new();
    let parent = app.context().child("parent");
    let before = app.context().census().scopes;
    for _ in 0..100 {
        let child = parent.child("child");
        child.effect(|| {});
        child.dispose();
    }
    assert_eq!(app.context().census().scopes, before);
    parent.dispose();
}

#[tokio::test]
async fn disposing_parent_disposes_children_first() {
    let app = App::new();
    let parent = app.context().child("parent");
    let log = Arc::new(Mutex::new(Vec::new()));
    let l = log.clone();
    parent.effect(move || l.lock().unwrap().push("parent"));
    let child = parent.child("child");
    let l = log.clone();
    child.effect(move || l.lock().unwrap().push("child"));
    parent.dispose();
    // 子作用域登记在父作用域的 effect 之后，逆序撤销时先撤销
    assert_eq!(*log.lock().unwrap(), vec!["child", "parent"]);
    assert!(!child.is_active());
}

#[tokio::test]
async fn spawned_tasks_abort_with_scope() {
    let app = App::new();
    let ctx = app.context().child("plugin");
    let (tx, mut rx) = tokio::sync::mpsc::channel::<()>(1);
    ctx.spawn(async move {
        let _keep = tx;
        std::future::pending::<()>().await;
    });
    ctx.dispose();
    // 任务被中止，发送端随之释放
    assert!(
        tokio::time::timeout(Duration::from_secs(1), rx.recv())
            .await
            .unwrap()
            .is_none()
    );
}

#[tokio::test]
async fn disposal_cancels_what_is_still_running() {
    let app = App::new();
    let ctx = app.context().child("plugin");
    let disposal = ctx.disposal();
    assert_eq!(disposal.clone().until_disposed(async { 7 }).await, Some(7));
    let running = tokio::spawn(
        disposal
            .clone()
            .until_disposed(std::future::pending::<()>()),
    );
    tokio::task::yield_now().await;
    ctx.dispose();
    assert_eq!(running.await.unwrap(), None);
    // 已撤销时不开始
    assert!(disposal.is_disposed());
    assert_eq!(disposal.until_disposed(async { 7 }).await, None);
}

#[tokio::test]
async fn services_are_typed_and_withdrawn_with_scope() {
    let app = App::new();
    let provider = app.context().child("provider");
    provider
        .provide(GREETER, Arc::new(English) as Arc<dyn Greeter>)
        .unwrap();
    provider.provide(LABEL, Arc::new("a".to_owned())).unwrap();
    assert_eq!(app.context().get(GREETER).unwrap().greet(), "hello");
    // 同名服务不覆盖
    assert!(
        app.context()
            .child("other")
            .provide(LABEL, Arc::new("b".to_owned()))
            .is_err()
    );
    provider.dispose();
    assert!(app.context().get(GREETER).is_none());
    assert!(app.context().get(LABEL).is_none());
}

#[tokio::test]
async fn inject_waits_for_all_deps_and_follows_them() {
    let app = App::new();
    let consumer = app.context().child("consumer");
    let applied = Arc::new(AtomicUsize::new(0));
    let disposed = Arc::new(AtomicUsize::new(0));
    let (a, d) = (applied.clone(), disposed.clone());
    consumer.inject(&[COUNTER.name(), LABEL.name()], move |ctx| {
        a.fetch_add(1, Ordering::SeqCst);
        let d = d.clone();
        ctx.effect(move || {
            d.fetch_add(1, Ordering::SeqCst);
        });
    });
    assert_eq!(applied.load(Ordering::SeqCst), 0);

    let counter = app.context().child("counter");
    counter.provide(COUNTER, Arc::new(Counter)).unwrap();
    assert_eq!(applied.load(Ordering::SeqCst), 0, "still waiting for label");

    let label = app.context().child("label");
    label.provide(LABEL, Arc::new("x".to_owned())).unwrap();
    assert_eq!(applied.load(Ordering::SeqCst), 1);

    // 依赖撤销：依赖方停用；重新提供：再次 apply
    label.dispose();
    assert_eq!(disposed.load(Ordering::SeqCst), 1);
    let label = app.context().child("label");
    label.provide(LABEL, Arc::new("y".to_owned())).unwrap();
    assert_eq!(applied.load(Ordering::SeqCst), 2);

    consumer.dispose();
    assert_eq!(disposed.load(Ordering::SeqCst), 2);
    assert_eq!(app.context().census().injections, 0);
}

#[tokio::test]
async fn inject_chain_cascades_without_reentrancy() {
    // b 依赖 a 并提供 c；c 的依赖方随 a 的撤销连锁停用
    let app = App::new();
    const A: ServiceKey<u32> = ServiceKey::new("a");
    const C: ServiceKey<u32> = ServiceKey::new("c");
    let active = Arc::new(AtomicUsize::new(0));
    app.context().child("b").inject(&[A.name()], |ctx| {
        ctx.provide(C, Arc::new(3)).unwrap();
    });
    let flag = active.clone();
    app.context().child("d").inject(&[C.name()], move |ctx| {
        flag.fetch_add(1, Ordering::SeqCst);
        let flag = flag.clone();
        ctx.effect(move || {
            flag.fetch_sub(1, Ordering::SeqCst);
        });
    });
    let a = app.context().child("a");
    a.provide(A, Arc::new(1)).unwrap();
    assert_eq!(active.load(Ordering::SeqCst), 1);
    assert_eq!(*app.context().get(C).unwrap(), 3);
    a.dispose();
    assert_eq!(active.load(Ordering::SeqCst), 0);
    assert!(app.context().get(C).is_none());
}

fn recorder(ctx: &Context, log: &Arc<Mutex<Vec<String>>>, label: &'static str, prepend: bool) {
    let log = log.clone();
    let handler = move |value: u32| {
        let log = log.clone();
        async move { log.lock().unwrap().push(format!("{label}:{value}")) }
    };
    if prepend {
        ctx.on_prepend::<Ping, _, _>(handler)
    } else {
        ctx.on::<Ping, _, _>(handler)
    }
}

#[tokio::test]
async fn emit_runs_listeners_in_order_with_prepend() {
    let app = App::new();
    let ctx = app.context().child("plugin");
    let log = Arc::new(Mutex::new(Vec::new()));
    recorder(&ctx, &log, "a", false);
    recorder(&ctx, &log, "b", false);
    recorder(&ctx, &log, "p1", true);
    recorder(&ctx, &log, "p2", true);
    app.context().emit::<Ping>(7).await;
    assert_eq!(*log.lock().unwrap(), vec!["p2:7", "p1:7", "a:7", "b:7"]);
    ctx.dispose();
    app.context().emit::<Ping>(8).await;
    assert_eq!(log.lock().unwrap().len(), 4);
    assert_eq!(app.context().census().listeners, 0);
}

#[tokio::test]
async fn bail_returns_first_answer() {
    let app = App::new();
    let ctx = app.context();
    let calls = Arc::new(AtomicUsize::new(0));
    let c = calls.clone();
    ctx.on::<Ask, _, _>(move |_| {
        c.fetch_add(1, Ordering::SeqCst);
        async { None }
    });
    ctx.on::<Ask, _, _>(|n| async move { (n > 1).then(|| format!("second:{n}")) });
    let c = calls.clone();
    ctx.on::<Ask, _, _>(move |_| {
        c.fetch_add(100, Ordering::SeqCst);
        async { Some("third".to_owned()) }
    });
    assert_eq!(
        ctx.bail::<Ask, String>(2).await.as_deref(),
        Some("second:2")
    );
    assert_eq!(calls.load(Ordering::SeqCst), 1, "third not asked");
    assert_eq!(ctx.bail::<Ask, String>(1).await.as_deref(), Some("third"));
}

/// 能失败的通知：按顺序逐个等待，第一个失败的错误交回，后面的不再调用；都通过时是 Ok。
#[tokio::test]
async fn serial_stops_at_the_first_failure() {
    let app = App::new();
    let ctx = app.context();
    let trail = Arc::new(Mutex::new(Vec::new()));
    for (name, fails_on) in [("first", None), ("second", Some(2)), ("third", Some(3))] {
        let trail = trail.clone();
        ctx.on::<Check, _, _>(move |n: u32| {
            trail.lock().unwrap().push(name);
            async move {
                match fails_on {
                    Some(on) if n >= on => Err(format!("{name} refused {n}")),
                    _ => Ok(()),
                }
            }
        });
    }
    assert_eq!(
        ctx.serial::<Check, String>(2).await,
        Err("second refused 2".to_owned())
    );
    assert_eq!(*trail.lock().unwrap(), ["first", "second"]);
    trail.lock().unwrap().clear();
    assert_eq!(ctx.serial::<Check, String>(1).await, Ok(()));
    assert_eq!(*trail.lock().unwrap(), ["first", "second", "third"]);
}

/// 并行的通知：全部监听者一起跑，一个失败不影响别的，交回全部错误。
#[tokio::test]
async fn parallel_runs_every_listener_and_collects_the_failures() {
    let app = App::new();
    let ctx = app.context();
    let (release, released) = tokio::sync::watch::channel(false);
    // 第一个监听者等到后面的跑了才结束：不是逐个等
    ctx.on::<Check, _, _>(move |_| {
        let mut waiting = released.clone();
        async move {
            let _ = waiting.wait_for(|released| *released).await;
            Err("first failed".to_owned())
        }
    });
    ctx.on::<Check, _, _>(move |_| {
        release.send_replace(true);
        async { Err("second failed".to_owned()) }
    });
    ctx.on::<Check, _, _>(|_| async { Ok(()) });
    assert_eq!(
        ctx.parallel::<Check, String>(1).await,
        ["first failed".to_owned(), "second failed".to_owned()]
    );
}

/// 内层默认处理：把经过的监听者拼起来，看出调用顺序。
async fn approve_inner(trail: Vec<&'static str>) -> Result<String, HookError> {
    Ok(format!("default after {}", trail.join(",")))
}

#[tokio::test]
async fn waterfall_wraps_listeners_around_the_default() {
    let app = App::new();
    let ctx = app.context().child("plugin");
    ctx.on_waterfall::<Approve, _, _>(|mut trail, next| async move {
        trail.push("a");
        next.run(trail).await
    });
    ctx.on_waterfall_prepend::<Approve, _, _>(|mut trail, next| async move {
        trail.push("first");
        // 环绕：内层结果出来后还能改写
        next.run(trail).await.map(|outcome| format!("[{outcome}]"))
    });
    assert_eq!(
        app.context()
            .waterfall::<Approve, _, _>(vec![], approve_inner)
            .await
            .unwrap(),
        "[default after first,a]"
    );

    // 不调用 next 即否决内层：默认处理与后面的监听者都不运行
    let veto = ctx.child("veto");
    veto.on_waterfall::<Approve, _, _>(|_, _next| async { Err(HookError::new("denied")) });
    ctx.on_waterfall::<Approve, _, _>(|_, _| async { panic!("inside a veto") });
    assert_eq!(
        app.context()
            .waterfall::<Approve, _, _>(vec![], approve_inner)
            .await
            .unwrap_err()
            .message,
        "denied"
    );
    veto.dispose();
}

#[tokio::test]
async fn waterfall_without_listeners_runs_default() {
    let app = App::new();
    assert_eq!(
        app.context()
            .waterfall::<Approve, _, _>(vec!["x"], approve_inner)
            .await
            .unwrap(),
        "default after x"
    );
}

#[tokio::test]
async fn listener_removed_during_dispatch_is_skipped() {
    let app = App::new();
    let first = app.context().child("first");
    let second = app.context().child("second");
    let ran = Arc::new(AtomicUsize::new(0));
    let victim = second.clone();
    first.on::<Ping, _, _>(move |_| {
        victim.dispose();
        async {}
    });
    let r = ran.clone();
    second.on::<Ping, _, _>(move |_| {
        r.fetch_add(1, Ordering::SeqCst);
        async {}
    });
    app.context().emit::<Ping>(1).await;
    assert_eq!(ran.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn dispatch_holds_no_lock_while_awaiting_listener() {
    // 监听者在等待期间注册新监听、提供服务（模拟 TS 插件处理钩子时回调宿主），不死锁
    let app = App::new();
    let ctx = app.context().child("plugin");
    let inner = ctx.clone();
    ctx.on::<Ping, _, _>(move |n| {
        let inner = inner.clone();
        async move {
            tokio::task::yield_now().await;
            inner.on::<Ask, _, _>(|_| async { None });
            inner
                .provide(ServiceKey::<u32>::new("late"), Arc::new(n))
                .unwrap();
        }
    });
    tokio::time::timeout(Duration::from_secs(1), app.context().emit::<Ping>(5))
        .await
        .unwrap();
    assert_eq!(
        *app.context().get(ServiceKey::<u32>::new("late")).unwrap(),
        5
    );
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct GreetConfig {
    greeting: String,
}

#[tokio::test]
async fn plugin_config_is_validated_at_composition() {
    let app = App::new();
    app.register(PluginSpec::new(
        "greet",
        |_ctx, config: GreetConfig| async move {
            anyhow::ensure!(!config.greeting.is_empty());
            Ok(())
        },
    ))
    .unwrap();
    app.register(PluginSpec::new("plain", |_ctx, _config: ()| async {
        Ok(())
    }))
    .unwrap();
    let error = app
        .compose(&[
            ("plain", json!(null)),
            ("greet", json!({ "greting": "hi" })),
        ])
        .unwrap_err();
    assert!(format!("{error:#}").contains("greet"));
    // 一个不过就一个也不启用
    assert_eq!(app.status("plain"), Some(PluginStatus::Disabled));
    app.compose(&[
        ("plain", json!(null)),
        ("greet", json!({ "greeting": "hi" })),
    ])
    .unwrap();
    assert_eq!(app.settled("greet").await.unwrap(), PluginStatus::Active);
}

#[tokio::test]
async fn plugin_waits_for_deps_and_failed_apply_releases_registrations() {
    let app = App::new();
    app.register(
        PluginSpec::new("needs-label", |ctx: Context, _: ()| async move {
            ctx.on::<Ping, _, _>(|_| async {});
            anyhow::bail!("boom")
        })
        .inject(&[LABEL.name()]),
    )
    .unwrap();
    app.enable("needs-label", json!(null)).unwrap();
    assert_eq!(
        app.settled("needs-label").await.unwrap(),
        PluginStatus::Waiting
    );
    app.context()
        .provide(LABEL, Arc::new("x".to_owned()))
        .unwrap();
    assert_eq!(
        app.settled("needs-label").await.unwrap(),
        PluginStatus::Failed("boom".into())
    );
    assert_eq!(app.context().census().listeners, 0);
}

/// 宿主据此判断启动完了：等每个插件的 apply，包括 apply 途中提供服务而解开的依赖方；失败的、等着没人提供的服务的不拦着。
#[tokio::test]
async fn all_settled_waits_for_every_apply_including_the_ones_it_unblocks() {
    const NOBODY: ServiceKey<String> = ServiceKey::new("nobody");
    let app = App::new();
    let (release, released) = tokio::sync::oneshot::channel::<()>();
    let released = Arc::new(Mutex::new(Some(released)));
    app.register(PluginSpec::new("slow", move |ctx: Context, _: ()| {
        let released = released.lock().unwrap().take();
        async move {
            released.unwrap().await?;
            ctx.provide(LABEL, Arc::new("slow".to_owned()))?;
            Ok(())
        }
    }))
    .unwrap();
    app.register(
        PluginSpec::new("after-slow", |_ctx, _: ()| async { Ok(()) }).inject(&[LABEL.name()]),
    )
    .unwrap();
    app.register(PluginSpec::new("broken", |_ctx, _: ()| async {
        anyhow::bail!("boom")
    }))
    .unwrap();
    app.register(
        PluginSpec::new("orphan", |_ctx, _: ()| async { Ok(()) }).inject(&[NOBODY.name()]),
    )
    .unwrap();
    app.compose(&[
        ("slow", json!(null)),
        ("after-slow", json!(null)),
        ("broken", json!(null)),
        ("orphan", json!(null)),
    ])
    .unwrap();
    let mut settled = std::pin::pin!(app.all_settled());
    assert!(futures::poll!(settled.as_mut()).is_pending());
    release.send(()).unwrap();
    settled.await;
    assert_eq!(app.status("slow"), Some(PluginStatus::Active));
    assert_eq!(app.status("after-slow"), Some(PluginStatus::Active));
    assert_eq!(
        app.status("broken"),
        Some(PluginStatus::Failed("boom".into()))
    );
    assert_eq!(app.status("orphan"), Some(PluginStatus::Waiting));
}

/// 别的线程正在处理依赖的重新求值时，在这边提供服务的调用直接返回，依赖它的插件稍后才进 Applying：这段时间它还是 Waiting，
/// 但等的服务已经有了，`settled` 不能把它当成定下来。
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn settled_waits_for_a_refresh_queued_on_another_thread() {
    const GATE: ServiceKey<String> = ServiceKey::new("gate");
    let (entered, entering) = std::sync::mpsc::channel::<()>();
    let (release, released) = std::sync::mpsc::channel::<()>();
    let gate = Arc::new(Mutex::new((entered, released)));
    let app = App::new();
    // 它的依赖等待回调卡住处理队列的那个线程，直到放行
    app.register(PluginSpec::new("blocker", move |ctx: Context, _: ()| {
        let gate = gate.clone();
        async move {
            ctx.inject(&[GATE.name()], move |_| {
                let gate = gate.lock().unwrap();
                gate.0.send(()).unwrap();
                gate.1.recv().unwrap();
            });
            Ok(())
        }
    }))
    .unwrap();
    app.register(
        PluginSpec::new("needs-label", |_ctx, _: ()| async { Ok(()) }).inject(&[LABEL.name()]),
    )
    .unwrap();
    app.compose(&[("blocker", json!(null)), ("needs-label", json!(null))])
        .unwrap();
    assert_eq!(app.settled("blocker").await.unwrap(), PluginStatus::Active);
    assert_eq!(
        app.settled("needs-label").await.unwrap(),
        PluginStatus::Waiting
    );

    // 在另一个线程上提供：那边处理队列（依赖方 apply 时要 spawn，进入运行时）
    let (root, runtime) = (app.context().clone(), tokio::runtime::Handle::current());
    let draining = std::thread::spawn(move || {
        let _runtime = runtime.enter();
        root.provide(GATE, Arc::new("open".to_owned())).unwrap()
    });
    entering.recv().unwrap();
    // 这边提供的服务排进那个线程的队列，调用返回时依赖方还没求值
    app.context()
        .provide(LABEL, Arc::new("label".to_owned()))
        .unwrap();
    assert_eq!(app.status("needs-label"), Some(PluginStatus::Waiting));
    let mut settled = std::pin::pin!(app.settled("needs-label"));
    assert!(futures::poll!(settled.as_mut()).is_pending());
    let mut all = std::pin::pin!(app.all_settled());
    assert!(futures::poll!(all.as_mut()).is_pending());

    release.send(()).unwrap();
    draining.join().unwrap();
    assert_eq!(settled.await.unwrap(), PluginStatus::Active);
    all.await;
}

#[tokio::test]
async fn composed_config_is_reused_when_enabled_again() {
    let app = App::new();
    let seen = Arc::new(Mutex::new(Vec::new()));
    let recorded = seen.clone();
    app.register(PluginSpec::new(
        "greet",
        move |ctx: Context, config: GreetConfig| {
            let seen = recorded.clone();
            async move {
                seen.lock().unwrap().push(config.greeting);
                ctx.provide(LABEL, Arc::new("greeted".to_owned()))?;
                Ok(())
            }
        },
    ))
    .unwrap();
    app.register(PluginSpec::new("plain", |_ctx, _: ()| async { Ok(()) }))
        .unwrap();
    // 不在组合里的名字不能停用
    assert!(
        app.compose_except(&[("plain", json!(null))], &["greet"])
            .is_err()
    );
    app.compose_except(
        &[
            ("plain", json!(null)),
            ("greet", json!({ "greeting": "hi" })),
        ],
        &["greet"],
    )
    .unwrap();
    assert_eq!(app.settled("plain").await.unwrap(), PluginStatus::Active);
    assert_eq!(app.status("greet"), Some(PluginStatus::Disabled));
    assert!(seen.lock().unwrap().is_empty());

    // 核心插件经根上下文上的入口启停，用的是组合时的配置；重复设成同一状态什么也不做
    let plugins = app.context().get(PLUGINS).unwrap();
    for _ in 0..2 {
        plugins.set_enabled("greet", true).unwrap();
        assert_eq!(
            plugins.settled("greet").await.unwrap(),
            PluginStatus::Active
        );
        plugins.set_enabled("greet", true).unwrap();
        assert!(app.context().get(LABEL).is_some());
        plugins.set_enabled("greet", false).unwrap();
        plugins.set_enabled("greet", false).unwrap();
        assert_eq!(plugins.status("greet"), Some(PluginStatus::Disabled));
        assert!(app.context().get(LABEL).is_none());
    }
    assert_eq!(*seen.lock().unwrap(), ["hi", "hi"]);

    app.register(PluginSpec::new("loose", |_ctx, _: ()| async { Ok(()) }))
        .unwrap();
    assert!(
        format!("{:#}", app.set_enabled("loose", true).unwrap_err()).contains("never composed")
    );
}
