//! 常驻索引：建好后挂着文件系统监听，条目可能变了就在后台整体重新遍历、原子替换，期间的查询照用旧索引。
//!
//! 每个索引一条后台线程（另有监听库自己的线程）。监听在另一条线程上建，首次遍历不等它：macOS 上建 FSEvents 监听要
//! 同步等 fseventsd 应答、没有超时，fseventsd 忙时能卡住几秒到几十秒，而查询都在等首次遍历。监听就位之后，遍历期间的
//! 变化排在队列里，新索引替换上去之后再按新索引判断要不要再建一次，所以不会漏掉遍历途中的变化；某次遍历开始时监听还
//! 不在的，监听就位后再遍历一次，补上之间收不到的变化。
//! 不做增量更新：忽略规则可能随任何一处变化改变（改 `.gitignore`、切分支），整体重新遍历最不容易出错，
//! 20 万文件约 0.3 秒、在后台进行。
//!
//! 监听挂不上时（如某些网络盘），每次查询前重新遍历一次，等新索引建好再查，同不缓存索引。

use std::any::Any;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use notify::event::ModifyKind;
use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use tokio::sync::watch;

use crate::index::Index;
use crate::walk;

/// 第一处变化之后再等多久才重新遍历，把一批变化（保存、`git checkout`）合进一次遍历。
const DEBOUNCE: Duration = Duration::from_millis(200);

/// 索引的状态。就绪后的索引只读，由 `Arc` 在并发的查询间共用。
#[derive(Clone)]
enum State {
    /// 首次遍历中。
    Building,
    /// `generation` 是第几代索引：首次建好为 1，之后每替换一次加一。
    Ready {
        index: Arc<Index>,
        generation: u32,
    },
    Failed(String),
    Closed,
}

/// 发给后台线程的消息。
enum Signal {
    /// 监听线程报来的变化或错误。
    Changed(notify::Result<Event>),
    /// 建监听的线程交回的监听，或建不起来的原因。
    Watching(notify::Result<RecommendedWatcher>),
    /// 没有监听时，查询要求先重新遍历。
    Refresh,
    Close,
}

/// 一组搜索根的常驻索引。关闭或回收时停下遍历与监听，后台线程随之退出。
pub struct LiveIndex {
    state: watch::Receiver<State>,
    publisher: Arc<watch::Sender<State>>,
    signals: Sender<Signal>,
    cancel: Arc<AtomicBool>,
    /// 监听挂不上的原因，后台线程收到建监听的结果时写入。还没写入时照用现有的索引：监听还在建的话，就位后的那次遍历会
    /// 补上之间的变化。
    watch_error: Arc<OnceLock<String>>,
}

/// 建监听：正式用 [`watch`]，测试换成可控的。
type StartWatch =
    Box<dyn FnOnce(&[PathBuf], Sender<Signal>) -> notify::Result<RecommendedWatcher> + Send>;

impl LiveIndex {
    /// 开始建索引并监听。`roots` 是绝对路径的目录，由调用方事先校验。
    pub fn start(roots: Vec<PathBuf>) -> LiveIndex {
        LiveIndex::start_with(roots, Box::new(watch))
    }

    fn start_with(roots: Vec<PathBuf>, start_watch: StartWatch) -> LiveIndex {
        let (publisher, state) = watch::channel(State::Building);
        let publisher = Arc::new(publisher);
        let (signals, inbox) = mpsc::channel();
        let cancel = Arc::new(AtomicBool::new(false));
        let watch_error = Arc::new(OnceLock::new());
        let keeper = Keeper {
            roots,
            inbox,
            publisher: Arc::clone(&publisher),
            cancel: Arc::clone(&cancel),
            watch_error: Arc::clone(&watch_error),
        };
        let watcher_signals = signals.clone();
        std::thread::Builder::new()
            .name("ftai-file-index".into())
            .spawn(move || keeper.run(watcher_signals, start_watch))
            // 同 std::thread::spawn：建不了线程说明进程资源已耗尽
            .expect("spawn file index thread");
        LiveIndex {
            state,
            publisher,
            signals,
            cancel,
            watch_error,
        }
    }

    /// 取可查询的索引：首次遍历还没完成时等它；没有监听时先重新遍历一次再取。已关闭时为 `None`。
    pub async fn current(&self) -> Result<Option<Arc<Index>>, String> {
        let mut state = self.state.clone();
        let stale = match &*state.borrow() {
            State::Ready { generation, .. } if self.watch_error.get().is_some() => {
                Some(*generation)
            }
            _ => None,
        };
        if stale.is_some() {
            // 后台线程已退出时发不出去，状态也已是关闭或失败，下面立即返回
            let _ = self.signals.send(Signal::Refresh);
        }
        let current = state
            .wait_for(|state| match state {
                State::Building => false,
                State::Ready { generation, .. } => stale.is_none_or(|stale| *generation > stale),
                State::Failed(_) | State::Closed => true,
            })
            .await
            // 发送端由本对象持有，等待期间不会关闭
            .map_err(|_| "file index state channel closed".to_string())?
            .clone();
        match current {
            State::Ready { index, .. } => Ok(Some(index)),
            State::Building | State::Closed => Ok(None),
            State::Failed(reason) => Err(reason),
        }
    }

    /// 当前是第几代索引；首次遍历完成前与关闭后为 0。只有测试用它确认重建发生过（0.12 经 Node-API 交给 JS 测试）。
    #[cfg(test)]
    pub fn generation(&self) -> u32 {
        match &*self.state.borrow() {
            State::Ready { generation, .. } => *generation,
            _ => 0,
        }
    }

    /// 当前索引因文件数达到上限而不完整。
    pub fn truncated(&self) -> bool {
        match &*self.state.borrow() {
            State::Ready { index, .. } => index.truncated(),
            _ => false,
        }
    }

    /// 监听挂不上的原因；挂上了或还没试过时为 `None`。
    pub fn watch_error(&self) -> Option<String> {
        self.watch_error.get().cloned()
    }

    /// 关闭：停下遍历与监听并释放索引，之后的查询没有结果。可重复调用。
    pub fn close(&self) {
        self.cancel.store(true, Ordering::Relaxed);
        self.publisher.send_replace(State::Closed);
        let _ = self.signals.send(Signal::Close);
    }
}

impl Drop for LiveIndex {
    /// JS 侧没有关闭就回收时，同样停下后台线程。
    fn drop(&mut self) {
        self.close();
    }
}

/// 后台线程：遍历、发布，再等下一次变化。
struct Keeper {
    roots: Vec<PathBuf>,
    inbox: Receiver<Signal>,
    publisher: Arc<watch::Sender<State>>,
    cancel: Arc<AtomicBool>,
    watch_error: Arc<OnceLock<String>>,
}

impl Keeper {
    fn run(self, watcher_signals: Sender<Signal>, start_watch: StartWatch) {
        // 监听在另一条线程上建（见模块说明），建好后经队列交回，随本线程退出而释放。本线程先退出时交不回来，丢掉即可
        let roots = self.roots.clone();
        let delivery = watcher_signals.clone();
        std::thread::Builder::new()
            .name("ftai-file-index-watch".into())
            .spawn(move || {
                let _ = delivery.send(Signal::Watching(start_watch(&roots, watcher_signals)));
            })
            // 同 std::thread::spawn：建不了线程说明进程资源已耗尽
            .expect("spawn file index watch thread");
        let mut watcher = None;
        let mut generation = 0;
        loop {
            // 这次遍历开始时监听还不在：开始之后、就位之前的变化收不到，就位后要再遍历一次
            let before_watch = watcher.is_none();
            let built = catch_unwind(AssertUnwindSafe(|| {
                Index::build(&self.roots, walk::MAX_FILES, &self.cancel)
            }));
            if self.cancel.load(Ordering::Relaxed) {
                return;
            }
            let index = match built {
                Ok(index) => Arc::new(index),
                Err(panic) => {
                    self.publish(State::Failed(panic_message(&panic)));
                    return;
                }
            };
            generation += 1;
            self.publish(State::Ready {
                index: Arc::clone(&index),
                generation,
            });
            if !self.wait_for_change(&index, before_watch, &mut watcher) {
                return;
            }
        }
    }

    /// 记下建监听的结果，返回监听是否就位。建不起来时之后的查询各自要求重新遍历（见 [`LiveIndex::current`]）。
    fn install(
        &self,
        result: notify::Result<RecommendedWatcher>,
        watcher: &mut Option<RecommendedWatcher>,
    ) -> bool {
        match result {
            Ok(installed) => {
                *watcher = Some(installed);
                true
            }
            Err(error) => {
                let _ = self.watch_error.set(error.to_string());
                false
            }
        }
    }

    /// 已关闭的不再改写：关闭就是要释放它。
    fn publish(&self, next: State) {
        self.publisher.send_if_modified(|state| {
            if matches!(state, State::Closed) {
                return false;
            }
            *state = next;
            true
        });
    }

    /// 等到条目可能变了（返回 `true`）或索引关闭（`false`）。变化要再等一个去抖窗口才返回，
    /// 窗口内的变化都由随后的遍历看到。`before_watch` 是这份索引开始遍历时监听还不在：监听就位时立即返回，再遍历一次。
    fn wait_for_change(
        &self,
        index: &Index,
        before_watch: bool,
        watcher: &mut Option<RecommendedWatcher>,
    ) -> bool {
        loop {
            match self.inbox.recv() {
                Ok(Signal::Close) | Err(_) => return false,
                Ok(Signal::Refresh) => return true,
                Ok(Signal::Watching(result)) => {
                    if self.install(result, watcher) && before_watch {
                        return true;
                    }
                }
                // 监听出错时可能漏了变化，当作变了
                Ok(Signal::Changed(Err(_))) => break,
                Ok(Signal::Changed(Ok(event))) => {
                    if affects(&event, index, &self.roots) {
                        break;
                    }
                }
            }
        }
        let deadline = Instant::now() + DEBOUNCE;
        loop {
            match self
                .inbox
                .recv_timeout(deadline.saturating_duration_since(Instant::now()))
            {
                Ok(Signal::Close) | Err(RecvTimeoutError::Disconnected) => return false,
                // 随后照样重新遍历，监听在不在都一样
                Ok(Signal::Watching(result)) => {
                    self.install(result, watcher);
                }
                Ok(_) => {}
                Err(RecvTimeoutError::Timeout) => return true,
            }
        }
    }
}

/// 递归监听全部搜索根。
fn watch(roots: &[PathBuf], signals: Sender<Signal>) -> notify::Result<RecommendedWatcher> {
    let mut watcher = notify::recommended_watcher(move |change| {
        // 后台线程退出后队列已关，丢掉即可
        let _ = signals.send(Signal::Changed(change));
    })?;
    for root in roots {
        watcher.watch(root, RecursiveMode::Recursive)?;
    }
    Ok(watcher)
}

/// 一处变化会不会改变列出的条目。只认两类：
/// - 增删与改名才会；内容与属性的变化不改变有哪些文件。
/// - 只认遍历进过的目录里的直接子项：被忽略的目录（构建产物、`node_modules`、`.git`）里的变化
///   不会进索引，不必为它重新遍历。新建的目录本身在进过的上级目录里，所以照样认得出来。
///
/// 拿不准的都当作变了：监听库要求重扫、事件没有路径、路径不在任何搜索根下（如大小写写法不同）。
fn affects(event: &Event, index: &Index, roots: &[PathBuf]) -> bool {
    if event.need_rescan() {
        return true;
    }
    let names_changed = match event.kind {
        EventKind::Create(_) | EventKind::Remove(_) | EventKind::Modify(ModifyKind::Name(_)) => {
            true
        }
        // Windows 把内容与属性的变化都报成 Modify(Any)，改名另有 Name 事件
        EventKind::Modify(_) | EventKind::Access(_) => false,
        EventKind::Any | EventKind::Other => true,
    };
    names_changed
        && (event.paths.is_empty()
            || event
                .paths
                .iter()
                .any(|path| path_affects(path, index, roots)))
}

/// 路径是搜索根本身、或不在任何搜索根下时拿不准，当作变了；否则看它的上级目录遍历时进没进过。
fn path_affects(path: &Path, index: &Index, roots: &[PathBuf]) -> bool {
    if !roots.iter().any(|root| path.starts_with(root)) || roots.iter().any(|root| root == path) {
        return true;
    }
    path.parent().is_none_or(|parent| index.visited(parent))
}

fn panic_message(panic: &Box<dyn Any + Send>) -> String {
    panic
        .downcast_ref::<&str>()
        .map(|message| message.to_string())
        .or_else(|| panic.downcast_ref::<String>().cloned())
        .unwrap_or_else(|| "unknown panic".to_string())
}

#[cfg(test)]
mod tests {
    use std::fs;

    use notify::event::{CreateKind, DataChange, Flag, RemoveKind, RenameMode};

    use super::*;

    /// 在临时目录里建出文件；`.ignore` 让 `build/` 被忽略（不在 git 仓库里也生效）。
    fn fixture() -> tempfile::TempDir {
        let dir = tempfile::tempdir().expect("temp dir");
        for (path, content) in [
            (".ignore", "build/\n"),
            ("src/main.rs", ""),
            ("build/out.o", ""),
        ] {
            let target = dir.path().join(path);
            fs::create_dir_all(target.parent().expect("parent dir")).expect("create dir");
            fs::write(target, content).expect("write file");
        }
        fs::create_dir(dir.path().join("empty")).expect("create dir");
        dir
    }

    fn event(kind: EventKind, path: PathBuf) -> Event {
        Event::new(kind).add_path(path)
    }

    fn block_on<T>(future: impl Future<Output = T>) -> T {
        tokio::runtime::Builder::new_current_thread()
            .build()
            .expect("tokio runtime")
            .block_on(future)
    }

    /// 轮询到条件成立。fseventsd 积压时（并行构建多个工作树）FSEvents 的投递实测能晚到三十多秒，所以给足 60 秒。
    fn eventually(mut condition: impl FnMut() -> bool) -> bool {
        let deadline = Instant::now() + Duration::from_secs(60);
        while Instant::now() < deadline {
            if condition() {
                return true;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        false
    }

    /// 不挂监听的后台线程，事件由测试直接喂进队列。
    fn keeper(root: &Path) -> (Keeper, Sender<Signal>) {
        let (signals, inbox) = mpsc::channel();
        let (publisher, _) = watch::channel(State::Building);
        let keeper = Keeper {
            roots: vec![root.to_path_buf()],
            inbox,
            publisher: Arc::new(publisher),
            cancel: Arc::new(AtomicBool::new(false)),
            watch_error: Arc::new(OnceLock::new()),
        };
        (keeper, signals)
    }

    #[test]
    fn only_name_changes_in_visited_directories_affect_the_listing() {
        let dir = fixture();
        let root = dir.path().to_path_buf();
        let roots = [root.clone()];
        let index = Index::build(&roots, walk::MAX_FILES, &AtomicBool::new(false));
        let check = |event: Event| affects(&event, &index, &roots);

        let create = EventKind::Create(CreateKind::File);
        assert!(check(event(create, root.join("src/new.rs"))));
        assert!(check(event(create, root.join("top-level.txt"))));
        assert!(check(event(create, root.join("empty/first.txt"))));
        assert!(check(event(
            EventKind::Create(CreateKind::Folder),
            root.join("src/fresh")
        )));
        assert!(check(event(
            EventKind::Remove(RemoveKind::File),
            root.join("src/main.rs")
        )));
        assert!(check(event(
            EventKind::Modify(ModifyKind::Name(RenameMode::To)),
            root.join("src/renamed.rs")
        )));
        // 被忽略的目录里的增删不影响；它本身被建、被删时（上级是搜索根）才影响
        assert!(!check(event(create, root.join("build/next.o"))));
        assert!(!check(event(
            EventKind::Create(CreateKind::Folder),
            root.join("build/deep")
        )));
        assert!(!check(event(create, root.join(".git/index.lock"))));
        assert!(check(event(
            EventKind::Remove(RemoveKind::Folder),
            root.join("build")
        )));
        // 内容与属性的变化不影响
        let data = EventKind::Modify(ModifyKind::Data(DataChange::Content));
        assert!(!check(event(data, root.join("src/main.rs"))));
        assert!(!check(event(
            EventKind::Modify(ModifyKind::Any),
            root.join("src/main.rs")
        )));
        // 拿不准的当作变了
        assert!(check(Event::new(EventKind::Other).set_flag(Flag::Rescan)));
        assert!(check(Event::new(EventKind::Any)));
        assert!(check(event(create, PathBuf::from("/elsewhere/file"))));
        assert!(check(event(
            EventKind::Remove(RemoveKind::Folder),
            root.clone()
        )));
    }

    #[test]
    fn irrelevant_changes_keep_waiting_and_relevant_ones_are_debounced() {
        let dir = fixture();
        let root = dir.path().to_path_buf();
        let index = Index::build(&[root.clone()], walk::MAX_FILES, &AtomicBool::new(false));
        let (keeper, signals) = keeper(&root);
        let create = EventKind::Create(CreateKind::File);
        let changed = |path: &str| Signal::Changed(Ok(event(create, root.join(path))));

        // 被忽略目录里的变化不开始去抖：随后的重建请求立即生效
        signals.send(changed("build/next.o")).expect("send");
        signals.send(Signal::Refresh).expect("send");
        let started = Instant::now();
        assert!(keeper.wait_for_change(&index, false, &mut None));
        assert!(started.elapsed() < DEBOUNCE);

        // 进过的目录里的变化等满一个去抖窗口，窗口内的变化一并收掉
        signals.send(changed("src/a.rs")).expect("send");
        signals.send(changed("src/b.rs")).expect("send");
        let started = Instant::now();
        assert!(keeper.wait_for_change(&index, false, &mut None));
        assert!(started.elapsed() >= DEBOUNCE);
        assert!(keeper.inbox.try_recv().is_err());

        // 监听出错可能漏了变化，当作变了
        signals
            .send(Signal::Changed(Err(notify::Error::generic("overflow"))))
            .expect("send");
        assert!(keeper.wait_for_change(&index, false, &mut None));

        // 关闭随时结束等待，去抖窗口内也一样
        signals.send(changed("src/c.rs")).expect("send");
        signals.send(Signal::Close).expect("send");
        assert!(!keeper.wait_for_change(&index, false, &mut None));
    }

    #[test]
    fn new_files_become_searchable_after_the_rebuild() {
        let dir = fixture();
        let live = LiveIndex::start(vec![dir.path().to_path_buf()]);
        let first = block_on(live.current()).expect("index").expect("open");
        assert!(first.search("'brand-new", 10).is_empty());
        assert!(live.watch_error().is_none());

        let mut created = 0;
        let found = eventually(|| {
            // 每轮新建一个：fseventsd 积压时刚挂上监听的那一次变化可能收不到，只建一次就再也等不到
            fs::write(dir.path().join(format!("src/brand-new-{created}.rs")), "")
                .expect("write file");
            created += 1;
            let current = block_on(live.current()).expect("index").expect("open");
            !current.search("'brand-new", 10).is_empty()
        });
        assert!(found, "new file never became searchable");
        assert!(live.generation() > 1);
        // 先前取到的旧索引不受影响：替换是整体换掉
        assert!(first.search("'brand-new", 10).is_empty());
    }

    #[test]
    fn without_a_watch_every_query_walks_again() {
        let dir = fixture();
        // 不存在的根挂不上监听；遍历时跳过它，同 rg
        let live = LiveIndex::start(vec![dir.path().to_path_buf(), dir.path().join("missing")]);
        let first = block_on(live.current()).expect("index").expect("open");
        // 监听在另一条线程上建，首次遍历不等它：建不起来的结果稍后才到
        assert!(eventually(|| live.watch_error().is_some()));
        assert!(first.search("'unwatched", 10).is_empty());

        fs::write(dir.path().join("src/unwatched.rs"), "").expect("write file");
        let current = block_on(live.current()).expect("index").expect("open");
        assert_eq!(current.search("'unwatched", 10)[0].path, "src/unwatched.rs");
        assert_eq!(live.generation(), 2);
    }

    /// 查询不等监听：建监听卡住（fseventsd 迟迟不应答）时首次查询照常返回；监听就位之前的改动收不到事件，由就位后的
    /// 那次遍历补上。
    #[test]
    fn queries_do_not_wait_for_the_watch_and_changes_before_it_are_caught_up() {
        let dir = fixture();
        let (release, gate) = mpsc::channel::<()>();
        let live = LiveIndex::start_with(
            vec![dir.path().to_path_buf()],
            Box::new(move |roots, signals| {
                let _ = gate.recv();
                watch(roots, signals)
            }),
        );
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .expect("tokio runtime");
        let first = runtime
            .block_on(async { tokio::time::timeout(Duration::from_secs(10), live.current()).await })
            .expect("the first query waited for the watch")
            .expect("index")
            .expect("open");
        assert!(first.search("'before-watch", 10).is_empty());

        fs::write(dir.path().join("src/before-watch.rs"), "").expect("write file");
        std::thread::sleep(DEBOUNCE * 2);
        assert_eq!(live.generation(), 1);
        release.send(()).expect("release the watch");
        assert!(eventually(|| {
            let current = block_on(live.current()).expect("index").expect("open");
            !current.search("'before-watch", 10).is_empty()
        }));
        assert!(live.watch_error().is_none());
    }

    #[test]
    fn closing_stops_rebuilding_and_ends_queries() {
        let dir = fixture();
        let live = LiveIndex::start(vec![dir.path().to_path_buf()]);
        block_on(live.current()).expect("index").expect("open");
        live.close();
        assert!(block_on(live.current()).expect("closed").is_none());
        assert_eq!(live.generation(), 0);
        fs::write(dir.path().join("src/after-close.rs"), "").expect("write file");
        std::thread::sleep(DEBOUNCE * 2);
        assert_eq!(live.generation(), 0);
    }

    #[test]
    fn closing_during_the_first_walk_ends_waiting_queries() {
        let dir = fixture();
        let live = LiveIndex::start(vec![dir.path().to_path_buf()]);
        live.close();
        assert!(block_on(live.current()).expect("closed").is_none());
    }
}
