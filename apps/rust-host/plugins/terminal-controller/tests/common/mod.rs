//! 测试替身：可控的终端进程、起进程的一方与会话目录（同 0.12 测试里的 fixture）。
#![allow(dead_code)]

use std::collections::VecDeque;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use ftai_plugin_terminal_controller::controller::SessionDirectories;
use ftai_plugin_terminal_controller::process::{
    Activity, ActivityState, Launcher, Platform, ProcessControl, ProcessHandle, ResolveError,
    ShellEnvironment, SpawnSpec,
};
use ftai_remote::RemoteError;
use futures::FutureExt;
use futures::future::BoxFuture;
use tokio::sync::{mpsc, oneshot};

type Hook = Box<dyn FnOnce(&FakeProcess) + Send>;

/// 一个替身进程：测试往输出里写、结束输出、给出退出结果，并能让写入、改尺寸、结束失败或卡住。
pub struct FakeProcess {
    output: Mutex<Option<mpsc::UnboundedSender<Result<Vec<u8>, String>>>>,
    done: Mutex<Option<oneshot::Sender<Result<i32, String>>>>,
    pub writes: Mutex<Vec<String>>,
    pub resizes: Mutex<Vec<(u16, u16)>>,
    pub terminations: AtomicUsize,
    pub terminate_failures: Mutex<VecDeque<String>>,
    pub terminate_gate: Mutex<Option<oneshot::Receiver<()>>>,
    /// 下一次结束时代替默认动作（结束输出、以 0 退出）。
    pub on_terminate: Mutex<Option<Hook>>,
    pub write_failures: Mutex<VecDeque<String>>,
    pub resize_failures: Mutex<VecDeque<String>>,
    pub write_gate: Mutex<Option<(oneshot::Sender<()>, oneshot::Receiver<()>)>>,
    pub activity: Mutex<Result<Activity, String>>,
    pub activity_gate: Mutex<Option<oneshot::Receiver<Result<Activity, String>>>>,
    pub inspections: AtomicUsize,
}

impl FakeProcess {
    pub fn new() -> (Arc<FakeProcess>, ProcessHandle) {
        let (output, received) = mpsc::unbounded_channel();
        let (finished, done) = oneshot::channel();
        let process = Arc::new(FakeProcess {
            output: Mutex::new(Some(output)),
            done: Mutex::new(Some(finished)),
            writes: Mutex::default(),
            resizes: Mutex::default(),
            terminations: AtomicUsize::new(0),
            terminate_failures: Mutex::default(),
            terminate_gate: Mutex::default(),
            on_terminate: Mutex::default(),
            write_failures: Mutex::default(),
            resize_failures: Mutex::default(),
            write_gate: Mutex::default(),
            activity: Mutex::new(Ok(Activity {
                state: ActivityState::Unknown,
                revision: 0,
            })),
            activity_gate: Mutex::default(),
            inspections: AtomicUsize::new(0),
        });
        let handle = ProcessHandle {
            output: received,
            done: async move {
                done.await
                    .unwrap_or_else(|_| Err("process wait was dropped".into()))
            }
            .boxed(),
            control: Arc::new(FakeControl(process.clone())),
        };
        (process, handle)
    }

    pub fn emit(&self, bytes: impl AsRef<[u8]>) {
        if let Some(output) = &*self.output.lock().unwrap() {
            let _ = output.send(Ok(bytes.as_ref().to_vec()));
        }
    }

    pub fn fail_output(&self, error: &str) {
        if let Some(output) = self.output.lock().unwrap().take() {
            let _ = output.send(Err(error.to_owned()));
        }
    }

    pub fn end(&self) {
        self.output.lock().unwrap().take();
    }

    pub fn exit(&self, outcome: Result<i32, String>) {
        if let Some(done) = self.done.lock().unwrap().take() {
            let _ = done.send(outcome);
        }
    }

    pub fn terminated(&self) -> usize {
        self.terminations.load(Ordering::SeqCst)
    }

    pub fn set_activity(&self, state: ActivityState, revision: u64) {
        *self.activity.lock().unwrap() = Ok(Activity { state, revision });
    }
}

struct FakeControl(Arc<FakeProcess>);

impl ProcessControl for FakeControl {
    fn write(&self, data: String) -> BoxFuture<'static, Result<(), String>> {
        let process = self.0.clone();
        async move {
            process.writes.lock().unwrap().push(data);
            let gate = process.write_gate.lock().unwrap().take();
            if let Some((entered, release)) = gate {
                let _ = entered.send(());
                let _ = release.await;
            }
            match process.write_failures.lock().unwrap().pop_front() {
                Some(error) => Err(error),
                None => Ok(()),
            }
        }
        .boxed()
    }

    fn resize(&self, cols: u16, rows: u16) -> BoxFuture<'static, Result<(), String>> {
        let process = self.0.clone();
        async move {
            process.resizes.lock().unwrap().push((cols, rows));
            match process.resize_failures.lock().unwrap().pop_front() {
                Some(error) => Err(error),
                None => Ok(()),
            }
        }
        .boxed()
    }

    fn terminate(&self) -> BoxFuture<'static, Result<(), String>> {
        let process = self.0.clone();
        async move {
            process.terminations.fetch_add(1, Ordering::SeqCst);
            let gate = process.terminate_gate.lock().unwrap().take();
            if let Some(gate) = gate {
                let _ = gate.await;
            }
            if let Some(error) = process.terminate_failures.lock().unwrap().pop_front() {
                return Err(error);
            }
            let hook = process.on_terminate.lock().unwrap().take();
            match hook {
                Some(hook) => hook(&process),
                None => {
                    process.end();
                    process.exit(Ok(0));
                }
            }
            Ok(())
        }
        .boxed()
    }

    fn inspect_activity(&self) -> BoxFuture<'static, Result<Activity, String>> {
        let process = self.0.clone();
        async move {
            process.inspections.fetch_add(1, Ordering::SeqCst);
            let gate = process.activity_gate.lock().unwrap().take();
            if let Some(gate) = gate {
                return gate.await.unwrap_or(Err("dropped".into()));
            }
            process.activity.lock().unwrap().clone()
        }
        .boxed()
    }
}

/// 起进程的一方：每次起进程给出一个新的替身进程（先经 [`FakeLauncher::next_process`] 准备好的优先）。
pub struct FakeLauncher {
    pub environment: Mutex<Result<ShellEnvironment, String>>,
    pub environment_calls: AtomicUsize,
    pub resolve: Mutex<Box<dyn Fn(&str) -> Result<String, ResolveError> + Send>>,
    pub resolved: Mutex<Vec<String>>,
    pub spawns: Mutex<Vec<SpawnSpec>>,
    pub processes: Mutex<Vec<Arc<FakeProcess>>>,
    next: Mutex<Option<(Arc<FakeProcess>, ProcessHandle)>>,
    /// 下一次起进程先通知「已进入」，再等放行。
    pub spawn_gate: Mutex<Option<(oneshot::Sender<()>, oneshot::Receiver<()>)>>,
    /// 下一次起进程时先执行（例如取消这次请求）。
    pub on_spawn: Mutex<Option<Box<dyn FnOnce() + Send>>>,
}

impl FakeLauncher {
    pub fn new() -> Arc<FakeLauncher> {
        Arc::new(FakeLauncher {
            environment: Mutex::new(Ok(ShellEnvironment {
                platform: Platform::Posix,
                default_shell: Some("/bin/bash".into()),
            })),
            environment_calls: AtomicUsize::new(0),
            resolve: Mutex::new(Box::new(|path| Ok(path.to_owned()))),
            resolved: Mutex::default(),
            spawns: Mutex::default(),
            processes: Mutex::default(),
            next: Mutex::default(),
            spawn_gate: Mutex::default(),
            on_spawn: Mutex::default(),
        })
    }

    /// 下一次起进程要给出的替身进程（没有就现在建一个）。
    pub fn next_process(&self) -> Arc<FakeProcess> {
        let mut next = self.next.lock().unwrap();
        if next.is_none() {
            *next = Some(FakeProcess::new());
        }
        next.as_ref().unwrap().0.clone()
    }

    pub fn process(&self, index: usize) -> Arc<FakeProcess> {
        self.processes.lock().unwrap()[index].clone()
    }

    pub fn spawned(&self) -> usize {
        self.spawns.lock().unwrap().len()
    }

    /// 让下一次起进程卡住：返回「已进入」与「放行」。
    pub fn gate_spawn(&self) -> (oneshot::Receiver<()>, oneshot::Sender<()>) {
        let (entered, entering) = oneshot::channel();
        let (release, released) = oneshot::channel();
        *self.spawn_gate.lock().unwrap() = Some((entered, released));
        (entering, release)
    }

    pub fn set_resolve(
        &self,
        resolve: impl Fn(&str) -> Result<String, ResolveError> + Send + 'static,
    ) {
        *self.resolve.lock().unwrap() = Box::new(resolve);
    }
}

impl Launcher for FakeLauncher {
    fn environment(&self) -> BoxFuture<'static, Result<ShellEnvironment, String>> {
        self.environment_calls.fetch_add(1, Ordering::SeqCst);
        futures::future::ready(self.environment.lock().unwrap().clone()).boxed()
    }

    fn resolve_executable(&self, path: String) -> BoxFuture<'static, Result<String, ResolveError>> {
        self.resolved.lock().unwrap().push(path.clone());
        futures::future::ready((self.resolve.lock().unwrap())(&path)).boxed()
    }

    fn spawn(&self, spec: SpawnSpec) -> BoxFuture<'static, Result<ProcessHandle, String>> {
        self.spawns.lock().unwrap().push(spec);
        let gate = self.spawn_gate.lock().unwrap().take();
        let hook = self.on_spawn.lock().unwrap().take();
        let (process, handle) = self
            .next
            .lock()
            .unwrap()
            .take()
            .unwrap_or_else(FakeProcess::new);
        self.processes.lock().unwrap().push(process);
        async move {
            if let Some((entered, release)) = gate {
                let _ = entered.send(());
                let _ = release.await;
            }
            if let Some(hook) = hook {
                hook();
            }
            Ok(handle)
        }
        .boxed()
    }
}

/// 会话目录：环境查询读 `current`，新建终端读 `ensure`。
pub struct FakeDirectories {
    pub current: Mutex<String>,
    pub ensure: Mutex<Result<String, String>>,
    pub ensured: AtomicUsize,
}

impl FakeDirectories {
    pub fn new(cwd: &str) -> Arc<FakeDirectories> {
        Arc::new(FakeDirectories {
            current: Mutex::new(cwd.into()),
            ensure: Mutex::new(Ok(cwd.into())),
            ensured: AtomicUsize::new(0),
        })
    }
}

impl SessionDirectories for FakeDirectories {
    fn current(&self, _session_id: &str) -> String {
        self.current.lock().unwrap().clone()
    }

    fn ensure(&self, _session_id: &str) -> BoxFuture<'static, Result<String, RemoteError>> {
        self.ensured.fetch_add(1, Ordering::SeqCst);
        let result = self
            .ensure
            .lock()
            .unwrap()
            .clone()
            .map_err(RemoteError::internal);
        futures::future::ready(result).boxed()
    }
}

/// 让后台任务跑完一轮（暂停的时钟下推进 `millis` 毫秒）。
pub async fn settle(millis: u64) {
    tokio::time::advance(Duration::from_millis(millis)).await;
    for _ in 0..50 {
        tokio::task::yield_now().await;
    }
}

/// 不推进时钟，只让任务跑。
pub async fn spin() {
    for _ in 0..50 {
        tokio::task::yield_now().await;
    }
}

/// 等条件成立（真实时钟，最多 5 秒）。
pub async fn eventually(mut condition: impl FnMut() -> bool) {
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    while !condition() {
        assert!(
            std::time::Instant::now() < deadline,
            "condition was never met"
        );
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}
