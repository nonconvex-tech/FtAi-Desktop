//! 停用任一核心插件：用宿主真实的组合（不带插件进程与导入器，临时数据目录、未登录），运行中停用、启用核心插件。
//!
//! - 每个核心插件各一轮：停用期间状态变了的只有它和（传递）依赖它的插件，后者是在等依赖而不是失败；启用后全部回到原样，
//!   注册的东西、协议方法与存活任务数也一样。绑在「功能」行上的核心插件，依赖它的只能是同一行里的，关掉一行不连累别的功能。
//! - 挑几个各十轮，每轮启用时先用上它（建终端、开推送流）：每轮停用后注册的东西、协议方法与存活任务数回到第一轮停用时的
//!   样子，第二轮起存活内存不再增长，十轮之后线程数不比第一轮多。线程数十轮之后才比：macOS 上停掉文件监听（FSEvents）
//!   后系统还会留着空闲线程七八秒，每轮都等太慢。
//!
//! 单独一个测试二进制、只有一个测试：计数分配器与线程数统计整个进程，并行的测试会互相干扰。

#[path = "support/composed.rs"]
mod composed;

use std::alloc::{GlobalAlloc, Layout, System};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use std::sync::atomic::{AtomicIsize, Ordering};
use std::time::{Duration, Instant};

use composed::compose;
use ftai_agent::registry::TOOLS;
use ftai_framework::{App, Census, PluginStatus};
use ftai_remote::Remote;
use serde_json::{Value, json};
use tokio::sync::mpsc;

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

/// 经宿主协议调用的客户端（同渲染进程）。
struct Client {
    send: mpsc::UnboundedSender<String>,
    frames: mpsc::UnboundedReceiver<String>,
    pending: Vec<Value>,
    next: u64,
}

impl Client {
    fn connect(remote: Arc<Remote>) -> Client {
        let (send, incoming) = mpsc::unbounded_channel::<String>();
        let (outgoing, frames) = mpsc::unbounded_channel::<String>();
        let incoming = Box::pin(futures::stream::unfold(
            incoming,
            |mut incoming| async move { incoming.recv().await.map(|frame| (frame, incoming)) },
        ));
        tokio::spawn(ftai_remote::serve_connection(remote, incoming, outgoing));
        Client {
            send,
            frames,
            pending: Vec::new(),
            next: 1,
        }
    }

    fn request(&mut self, method: &str, params: Value) -> u64 {
        let id = self.next;
        self.next += 1;
        self.send
            .send(json!({ "id": id, "method": method, "params": params }).to_string())
            .unwrap();
        id
    }

    /// 这个调用的下一帧（流式的一条，或结束时的答复）。
    async fn frame(&mut self, id: u64) -> Value {
        loop {
            if let Some(index) = self.pending.iter().position(|frame| frame["id"] == id) {
                return self.pending.remove(index);
            }
            let frame = tokio::time::timeout(Duration::from_secs(10), self.frames.recv())
                .await
                .expect("no reply from the host")
                .unwrap();
            self.pending.push(serde_json::from_str(&frame).unwrap());
        }
    }

    /// 等这个调用结束（跳过流式的条目），返回结束的那一帧。
    async fn end(&mut self, id: u64) -> Value {
        loop {
            let frame = self.frame(id).await;
            if frame.get("item").is_none() {
                return frame;
            }
        }
    }
}

fn alive_tasks() -> usize {
    tokio::runtime::Handle::current()
        .metrics()
        .num_alive_tasks()
}

/// 本进程自己起的 OS 线程数；数不了的平台为 None。
///
/// macOS 上不算内核工作队列的线程（GCD 的线程）：FSEvents 等系统框架按需向内核要，闲下来由内核按自己的时机回收，
/// 某一刻留着几个不由我们的代码决定。Skill 的监听每轮重建 FSEvents 流，计入它们会让线程数随机多出一两个、15 秒也
/// 不回落。插件自己起的线程（有名字的与没名字的 `std::thread`、notify 的监听线程、运行时的线程）都还在数里。
fn threads() -> Option<usize> {
    #[cfg(target_os = "linux")]
    {
        return std::fs::read_dir("/proc/self/task")
            .ok()
            .map(|tasks| tasks.count());
    }
    #[cfg(target_os = "macos")]
    {
        return macos::threads();
    }
    #[allow(unreachable_code)]
    None
}

/// 经 libproc 的 `proc_pidinfo` 读本进程的线程数与其中工作队列的线程数（sys/proc_info.h）。
#[cfg(target_os = "macos")]
mod macos {
    use std::ffi::c_void;

    const PROC_PIDTASKINFO: i32 = 4;
    const PROC_PIDWORKQUEUEINFO: i32 = 12;

    /// `struct proc_taskinfo`：6 个 u64、12 个 i32，只读其中的线程数。
    #[repr(C)]
    #[derive(Default)]
    struct ProcTaskInfo {
        _sizes_and_times: [u64; 6],
        _counters: [i32; 9],
        threadnum: i32,
        _running_and_priority: [i32; 2],
    }

    /// `struct proc_workqueueinfo`：只读工作队列线程的总数（空闲的也算）。
    #[repr(C)]
    #[derive(Default)]
    struct ProcWorkqueueInfo {
        nthreads: u32,
        _running_blocked_state: [u32; 3],
    }

    unsafe extern "C" {
        fn proc_pidinfo(pid: i32, flavor: i32, arg: u64, buffer: *mut c_void, size: i32) -> i32;
    }

    /// 读一份 `flavor` 的信息；读不到（如还没有工作队列）为 None。
    fn read<T: Default>(flavor: i32) -> Option<T> {
        let mut info = T::default();
        let size = std::mem::size_of::<T>() as i32;
        // SAFETY: 缓冲区是一个按 C 布局、大小为 size 的 T
        let written = unsafe {
            proc_pidinfo(
                std::process::id() as i32,
                flavor,
                0,
                &mut info as *mut T as *mut c_void,
                size,
            )
        };
        (written == size).then_some(info)
    }

    pub fn threads() -> Option<usize> {
        let all = read::<ProcTaskInfo>(PROC_PIDTASKINFO)?.threadnum as usize;
        // 进程还没用过 GCD 时没有工作队列，读不到即没有这种线程
        let workqueue = read::<ProcWorkqueueInfo>(PROC_PIDWORKQUEUEINFO)
            .map_or(0, |info| info.nthreads as usize);
        Some(all.saturating_sub(workqueue))
    }
}

/// 等 `probe` 回落到 `expected` 以下，最多等 `limit`：被中止的任务、退出的线程要过一会儿才回收。别的插件的定时任务此刻
/// 恰好不在时会比第一轮少，不算问题；泄漏会让它逐轮超过第一轮。
async fn settle<T: PartialOrd + Copy>(expected: T, limit: Duration, probe: impl Fn() -> T) -> T {
    let deadline = Instant::now() + limit;
    while probe() > expected && Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    probe()
}

/// 等 `probe` 连续 300 毫秒不变（第一轮还没有可比的值）。
async fn stable<T: PartialEq + Copy>(probe: impl Fn() -> T) -> T {
    let mut last = probe();
    loop {
        tokio::time::sleep(Duration::from_millis(300)).await;
        let now = probe();
        if now == last {
            return now;
        }
        last = now;
    }
}

fn statuses(app: &App, names: &[&'static str]) -> BTreeMap<&'static str, PluginStatus> {
    names
        .iter()
        .map(|name| (*name, app.status(name).unwrap()))
        .collect()
}

/// 等全部插件回到 `expected`（启用后依赖方逐个重新 apply）。
async fn back_to(
    app: &App,
    names: &[&'static str],
    expected: &BTreeMap<&'static str, PluginStatus>,
) {
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        let now = statuses(app, names);
        if &now == expected {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "plugins did not come back: {:?}",
            now.iter()
                .filter(|(name, status)| expected.get(*name) != Some(status))
                .collect::<Vec<_>>()
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// 停用状态下的一份快照。
#[derive(Debug, Clone, Copy, PartialEq)]
struct Snapshot {
    census: Census,
    methods: usize,
    tools: usize,
    tasks: usize,
}

fn snapshot(app: &App, remote: &Remote) -> Snapshot {
    Snapshot {
        census: app.context().census(),
        methods: remote.method_count(),
        tools: app.context().get(TOOLS).unwrap().view("probe").len(),
        tasks: alive_tasks(),
    }
}

/// 启用时先用上它：起一个真实的 shell 终端，或开着它的推送流（停用时由宿主协议结束，见第 2 步）。返回开着的流，以及它是否
/// 确定已经开始：浏览器的流先推一条 `ready`，等到了才停用；Skill 与 MCP 的流平时不推，等一会儿再停用，宿主协议还没来得及
/// 处理请求时答的是 `unknown_method`（进行中的调用被取消在 ftai-remote 的测试里确定地验过）。
async fn exercise(plugin: &str, client: &mut Client, round: usize) -> Option<(u64, bool)> {
    match plugin {
        "terminal-controller" => {
            let create = client.request(
                "terminal.create",
                json!({ "sessionId": "probe", "id": format!("t{round}"), "cols": 80, "rows": 24 }),
            );
            let created = client.frame(create).await;
            assert!(created.get("error").is_none(), "{created}");
            None
        }
        "browser" => {
            let serve = client.request("ftaiBrowser.serve", Value::Null);
            assert_eq!(client.frame(serve).await["item"]["type"], "ready");
            Some((serve, true))
        }
        "skills" | "mcp" => {
            let method = if plugin == "skills" {
                "ftaiSkills.watch"
            } else {
                "ftaiMcp.watch"
            };
            let watch = client.request(method, Value::Null);
            tokio::time::sleep(Duration::from_millis(100)).await;
            Some((watch, false))
        }
        _ => None,
    }
}

#[test]
fn core_plugins_stop_and_start_while_running() {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        // 阻塞池的空闲线程早点退出，线程数才回得到基线
        .thread_keep_alive(Duration::from_millis(50))
        .enable_all()
        .build()
        .unwrap();
    runtime.block_on(async {
        let root = tempfile::tempdir().unwrap();
        let workspace = root.path().join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        let paths = ftai_host::Paths {
            data_home: root.path().join("host"),
            ftai_home: root.path().join("ftai"),
            agents_home: root.path().join("agents"),
            install: Default::default(),
        };
        let (app, remote, names) = compose(&paths, &workspace).await;
        let all_active: BTreeMap<_, _> = names
            .iter()
            .map(|name| (*name, PluginStatus::Active))
            .collect();
        back_to(&app, &names, &all_active).await;
        stable(alive_tasks).await;
        let baseline = snapshot(&app, &remote);

        // 每个核心插件各一轮
        let rows: Vec<(&str, BTreeSet<&str>)> = ftai_host::bundled_ts_plugins(&paths)
            .unwrap()
            .into_iter()
            .map(|row| (row.name, row.core.iter().copied().collect()))
            .collect();
        let mut dependents = BTreeMap::new();
        for name in &names {
            app.set_enabled(name, false).unwrap();
            let now = statuses(&app, &names);
            assert_eq!(now[name], PluginStatus::Disabled);
            let waiting: BTreeSet<&str> = now
                .iter()
                .filter(|(other, _)| *other != name)
                .filter(|(_, status)| **status != PluginStatus::Active)
                .map(|(other, status)| {
                    assert_eq!(
                        *status,
                        PluginStatus::Waiting,
                        "{other} after disabling {name}"
                    );
                    *other
                })
                .collect();
            for (row, core) in &rows {
                if core.contains(name) {
                    assert!(
                        waiting.is_subset(core),
                        "turning off {row} also stops {waiting:?}"
                    );
                }
            }
            app.set_enabled(name, true).unwrap();
            back_to(&app, &names, &all_active).await;
            settle(baseline.tasks, Duration::from_secs(5), alive_tasks).await;
            let now = snapshot(&app, &remote);
            assert_eq!(now.census, baseline.census, "after {name}");
            assert_eq!(now.methods, baseline.methods, "after {name}");
            assert_eq!(now.tools, baseline.tools, "after {name}");
            assert!(
                now.tasks <= baseline.tasks,
                "after {name}: {now:?} vs {baseline:?}"
            );
            dependents.insert(*name, waiting);
        }
        // 依赖关系留在测试输出里，报告里引用
        for (name, waiting) in &dependents {
            if !waiting.is_empty() {
                eprintln!("{name}: {waiting:?}");
            }
        }

        // 挑几个各十轮
        let mut client = Client::connect(remote.clone());
        for plugin in [
            "terminal-controller",
            "mcp",
            "skills",
            "browser",
            "web-search",
            "memory",
        ] {
            let mut first: Option<Snapshot> = None;
            let mut first_threads = None;
            let mut bytes = Vec::new();
            for round in 0..10 {
                let open = exercise(plugin, &mut client, round).await;
                app.set_enabled(plugin, false).unwrap();
                if let Some((id, started)) = open {
                    let code = client.end(id).await["error"]["code"].clone();
                    if started {
                        assert_eq!(code, "unavailable", "{plugin}");
                    } else {
                        assert!(
                            code == "unavailable" || code == "unknown_method",
                            "{plugin}: {code}"
                        );
                    }
                }
                let now = match first {
                    None => {
                        stable(alive_tasks).await;
                        first_threads = stable(threads).await;
                        snapshot(&app, &remote)
                    }
                    Some(first) => {
                        settle(first.tasks, Duration::from_secs(5), alive_tasks).await;
                        snapshot(&app, &remote)
                    }
                };
                match first {
                    None => first = Some(now),
                    Some(first) => {
                        let context = format!("{plugin} round {round}: {now:?} vs {first:?}");
                        assert_eq!(now.census, first.census, "{context}");
                        assert_eq!(now.methods, first.methods, "{context}");
                        assert_eq!(now.tools, first.tools, "{context}");
                        assert!(now.tasks <= first.tasks, "{context}");
                    }
                }
                bytes.push(LIVE_BYTES.load(Ordering::Relaxed));
                app.set_enabled(plugin, true).unwrap();
                back_to(&app, &names, &all_active).await;
            }
            app.set_enabled(plugin, false).unwrap();
            let left = settle(first_threads, Duration::from_secs(15), threads).await;
            assert!(
                left <= first_threads,
                "{plugin}: {left:?} threads, {first_threads:?} after the first round"
            );
            app.set_enabled(plugin, true).unwrap();
            back_to(&app, &names, &all_active).await;
            // 第一轮留下一次性的分配（缓存、哈希表扩容等）；之后每轮停用时的存活内存不再增长。上限留给两处与启停无关的：
            // 这里的 `bytes` 自己扩容；终端每建一个约多 150 字节（不启停、只建再关也一样，启停而不建终端则一字节不涨），
            // 是终端插件里单个终端的问题，另行处理
            let grown = bytes[9] - bytes[1];
            eprintln!("{plugin}: live bytes after each round {bytes:?}");
            assert!(
                grown < 16 * 1024,
                "{plugin} grew by {grown} bytes: {bytes:?}"
            );
        }
        app.shutdown();
    });
}
