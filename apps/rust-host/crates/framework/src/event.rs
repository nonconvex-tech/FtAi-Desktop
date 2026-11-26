//! 事件。一个扩展点是一个标记类型，名字沿用 0.12 的事件名（如 `tools/pre-execute`）。语义同 Cordis：
//!
//! - [`Event`]：监听者是 `Fn(Input) -> Future<Output>`。通知（emit）要求 `Output = ()`，按顺序逐个等待；
//!   能失败的通知（serial，同 Cordis 的 serial）要求 `Output = Result<(), E>`，按顺序逐个等待，第一个失败的错误交回，
//!   后面的不再调用；并行的通知（parallel，同 Cordis 的 parallel）同样要求 `Output = Result<(), E>`，全部一起跑、都等到结束，
//!   一个失败不影响别的，交回全部错误；询问（bail）要求 `Output = Option<T>`，按顺序询问到第一个 `Some`。
//! - [`Waterfall`]：监听者是 `Fn(Input, Next) -> Future<Output>`，包在内层默认处理外面的中间件：调用 `next.run(input)`
//!   交给后面的监听者，最后到默认处理；不调用即否决内层的一切。`Next` 按值消费，只能调用一次（同上游 cordis 的单次 next）；
//!   输出是流的瀑布要多次发起下游（`llm/stream`）时先 `clone`，每次都从后面的第一个监听者开始。
//!
//! 监听者按登记顺序排列，`prepend` 的排到最前（后 prepend 的在更前）。分发时先取快照，等待监听者期间不持有锁；
//! 分发途中被撤销的监听者不再被调用。

use std::any::{Any, TypeId};
use std::collections::HashMap;
use std::fmt;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use futures::FutureExt;
use futures::future::BoxFuture;

/// 通知与询问类扩展点的标记类型。
pub trait Event: 'static {
    /// 扩展点名，与 TS 侧一致。
    const NAME: &'static str;
    type Input: Send + 'static;
    type Output: Send + 'static;
}

/// 瀑布类扩展点的标记类型。
pub trait Waterfall: 'static {
    const NAME: &'static str;
    type Input: Send + 'static;
    type Output: Send + 'static;
}

/// 拦截类扩展点的失败：监听者拒绝或出错。跨进程时原样序列化。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HookError {
    pub message: String,
}

impl HookError {
    pub fn new(message: impl Into<String>) -> HookError {
        HookError {
            message: message.into(),
        }
    }
}

impl fmt::Display for HookError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for HookError {}

pub(crate) type Handler<E> =
    Arc<dyn Fn(<E as Event>::Input) -> BoxFuture<'static, <E as Event>::Output> + Send + Sync>;

pub(crate) type WaterfallHandler<W> = Arc<
    dyn Fn(<W as Waterfall>::Input, Next<W>) -> BoxFuture<'static, <W as Waterfall>::Output>
        + Send
        + Sync,
>;

type Inner<W> = Arc<
    dyn Fn(<W as Waterfall>::Input) -> BoxFuture<'static, <W as Waterfall>::Output> + Send + Sync,
>;

/// 瀑布里「后面的部分」：其余监听者与内层默认处理。
pub struct Next<W: Waterfall> {
    chain: Arc<Vec<(Arc<AtomicBool>, WaterfallHandler<W>)>>,
    index: usize,
    inner: Inner<W>,
}

// 手写：标记类型 `W` 不必能克隆。克隆留给允许重试的扩展点（`tools/execute` 的监听者可以多次调用 `next`）
impl<W: Waterfall> Clone for Next<W> {
    fn clone(&self) -> Self {
        Next {
            chain: self.chain.clone(),
            index: self.index,
            inner: self.inner.clone(),
        }
    }
}

impl<W: Waterfall> Next<W> {
    /// 交给后面的监听者，最后到内层默认处理。
    pub fn run(self, input: W::Input) -> BoxFuture<'static, W::Output> {
        let mut index = self.index;
        while let Some((active, handler)) = self.chain.get(index) {
            if active.load(Ordering::Acquire) {
                let next = Next {
                    chain: self.chain.clone(),
                    index: index + 1,
                    inner: self.inner.clone(),
                };
                return handler(input, next);
            }
            index += 1;
        }
        (self.inner)(input)
    }
}

struct Listener {
    id: u64,
    /// 撤销后置为 false：分发快照里已取到的也不再调用。
    active: Arc<AtomicBool>,
    /// 装着 `Handler<E>` 或 `WaterfallHandler<W>`。
    handler: Box<dyn Any + Send + Sync>,
}

/// 全部扩展点的监听者，按标记类型分表。
pub(crate) struct Events {
    listeners: Mutex<HashMap<TypeId, Vec<Listener>>>,
}

impl Events {
    pub(crate) fn new() -> Events {
        Events {
            listeners: Mutex::new(HashMap::new()),
        }
    }

    pub(crate) fn add(
        &self,
        point: TypeId,
        id: u64,
        prepend: bool,
        handler: Box<dyn Any + Send + Sync>,
    ) {
        let listener = Listener {
            id,
            active: Arc::new(AtomicBool::new(true)),
            handler,
        };
        let mut listeners = self.listeners.lock().unwrap();
        let list = listeners.entry(point).or_default();
        if prepend {
            list.insert(0, listener);
        } else {
            list.push(listener);
        }
    }

    pub(crate) fn remove(&self, point: TypeId, id: u64) {
        let removed = {
            let mut listeners = self.listeners.lock().unwrap();
            let Some(list) = listeners.get_mut(&point) else {
                return;
            };
            let removed = list
                .iter()
                .position(|listener| listener.id == id)
                .map(|index| list.remove(index));
            if list.is_empty() {
                listeners.remove(&point);
            }
            removed
        };
        if let Some(listener) = removed {
            listener.active.store(false, Ordering::Release);
        }
    }

    pub(crate) fn count(&self) -> usize {
        self.listeners.lock().unwrap().values().map(Vec::len).sum()
    }

    pub(crate) fn listened(&self, point: TypeId) -> bool {
        self.listeners.lock().unwrap().contains_key(&point)
    }

    /// 某个扩展点当前监听者的快照；`H` 是登记时的处理函数类型。
    fn snapshot<H: Clone + 'static>(&self, point: TypeId) -> Vec<(Arc<AtomicBool>, H)> {
        let listeners = self.listeners.lock().unwrap();
        let Some(list) = listeners.get(&point) else {
            return Vec::new();
        };
        list.iter()
            .filter_map(|listener| {
                Some((
                    listener.active.clone(),
                    listener.handler.downcast_ref::<H>()?.clone(),
                ))
            })
            .collect()
    }
}

pub(crate) async fn emit<E>(events: &Events, input: E::Input)
where
    E: Event<Output = ()>,
    E::Input: Clone,
{
    for (active, handler) in events.snapshot::<Handler<E>>(TypeId::of::<E>()) {
        if active.load(Ordering::Acquire) {
            handler(input.clone()).await;
        }
    }
}

pub(crate) async fn serial<E, Err>(events: &Events, input: E::Input) -> Result<(), Err>
where
    E: Event<Output = Result<(), Err>>,
    E::Input: Clone,
    Err: Send + 'static,
{
    for (active, handler) in events.snapshot::<Handler<E>>(TypeId::of::<E>()) {
        if active.load(Ordering::Acquire) {
            handler(input.clone()).await?;
        }
    }
    Ok(())
}

pub(crate) async fn parallel<E, Err>(events: &Events, input: E::Input) -> Vec<Err>
where
    E: Event<Output = Result<(), Err>>,
    E::Input: Clone,
    Err: Send + 'static,
{
    let running = events
        .snapshot::<Handler<E>>(TypeId::of::<E>())
        .into_iter()
        .filter(|(active, _)| active.load(Ordering::Acquire))
        .map(|(_, handler)| handler(input.clone()));
    futures::future::join_all(running)
        .await
        .into_iter()
        .filter_map(Result::err)
        .collect()
}

pub(crate) async fn bail<E, T>(events: &Events, input: E::Input) -> Option<T>
where
    E: Event<Output = Option<T>>,
    E::Input: Clone,
    T: Send + 'static,
{
    for (active, handler) in events.snapshot::<Handler<E>>(TypeId::of::<E>()) {
        if active.load(Ordering::Acquire)
            && let Some(result) = handler(input.clone()).await
        {
            return Some(result);
        }
    }
    None
}

pub(crate) fn waterfall<W, F, Fut>(
    events: &Events,
    input: W::Input,
    inner: F,
) -> BoxFuture<'static, W::Output>
where
    W: Waterfall,
    F: Fn(W::Input) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = W::Output> + Send + 'static,
{
    let chain = Arc::new(events.snapshot::<WaterfallHandler<W>>(TypeId::of::<W>()));
    let inner: Inner<W> = Arc::new(move |input| inner(input).boxed());
    Next {
        chain,
        index: 0,
        inner,
    }
    .run(input)
}
