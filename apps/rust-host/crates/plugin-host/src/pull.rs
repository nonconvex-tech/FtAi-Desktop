//! 按批拉取的流（跨进程的流式瀑布）：`llm/stream` 的监听者与自带流式实现的路由。
//!
//! 两个方向都是一问一答，只有对方问了才给下一批，所以顺序与背压自然成立：
//!
//! - 宿主拉插件（监听者或适配器的输出）：`iter.open` 让插件开始，`iter.next` 取一批。宿主丢掉流时发 `callback.cancel`，插件那边的 `signal`
//!   触发、迭代器收尾。超时或插件进程不在时流以错误结束，调用方按错误 finish 收尾（fail-closed）。给出 finish 这次调用就结束了，插件那边
//!   自己跑完剩下的代码，不算取消。
//! - 插件拉宿主（监听者的 `next()`）：`next.pull` 取一批下游的输出，第一次取时才发起下游请求；`next.close` 丢掉它，上游随之断开。这一环
//!   结束或被丢掉时它开的下游全部丢掉，插件忘了关也不会留着 HTTP 请求。
//!
//! 一批：等到第一条，再带上此刻已经就绪的，最多 [`MAX_BATCH`] 条。模型一口气给出的增量一次过去，慢的时候逐条过去，不用等凑够。

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use ftai_ext::{StreamCallback, Waterfall, checked_chunks};
use ftai_framework::Next;
use futures::future::BoxFuture;
use futures::stream::{self, BoxStream};
use futures::{FutureExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::watch;
use tokio::time::Instant;

use crate::peer::{Peer, PeerError};
use crate::{Bridge, CancelOnDrop};

/// 一批最多这么多条。
const MAX_BATCH: usize = 64;
/// 监听者多久没有产出、也没有在等下游算超时。模型自己的沉默由下游的空闲超时管，不算在这里。
const LISTENER_STALL_LIMIT: Duration = Duration::from_secs(60);
/// 自带流式实现的路由多久没有产出算超时（同协议层的空闲超时）。
const ADAPTER_STALL_LIMIT: Duration = Duration::from_secs(300);
/// 监听者出错（抛错、进程不在、超时）时 finish 的错误码。
const LISTENER_FAILED: &str = "LLM_STREAM_LISTENER_FAILED";

pub(crate) type StreamChains = Arc<Mutex<HashMap<u64, Weak<StreamChain>>>>;

type Downstream = Arc<tokio::sync::Mutex<Option<BoxStream<'static, Value>>>>;

/// 流式瀑布里的一环：插件的 `next()` 经它回到宿主的监听链。
pub(crate) struct StreamChain {
    /// 发起一次下游：后面的监听者，最后是模型。每次调用都是一次新的下游请求。
    run: Box<dyn Fn() -> BoxFuture<'static, BoxStream<'static, Value>> + Send + Sync>,
    /// 插件分配编号的下游。
    downstreams: Mutex<HashMap<u64, Downstream>>,
    /// 这一环结束了：还在进行的 `next.pull` 不再等。
    closed: watch::Sender<bool>,
    /// 在途的 `next.pull`：有的时候监听者是在等下游，不算它停住。
    waiting: AtomicUsize,
    /// 上一次把下游的输出交给监听者的时刻。
    served: Mutex<Instant>,
}

impl StreamChain {
    fn new(
        run: Box<dyn Fn() -> BoxFuture<'static, BoxStream<'static, Value>> + Send + Sync>,
    ) -> StreamChain {
        StreamChain {
            run,
            downstreams: Mutex::default(),
            closed: watch::channel(false).0,
            waiting: AtomicUsize::new(0),
            served: Mutex::new(Instant::now()),
        }
    }

    fn slot(&self, id: u64) -> Downstream {
        self.downstreams
            .lock()
            .unwrap()
            .entry(id)
            .or_default()
            .clone()
    }

    /// 监听者此刻能算停住的起点；在等下游时是现在。
    fn stalled_since(&self) -> Instant {
        if self.waiting.load(Ordering::Acquire) > 0 {
            Instant::now()
        } else {
            *self.served.lock().unwrap()
        }
    }
}

/// 在途的 `next.pull` 记一笔。
struct Waiting(Arc<StreamChain>);

impl Waiting {
    fn new(chain: Arc<StreamChain>) -> Waiting {
        chain.waiting.fetch_add(1, Ordering::AcqRel);
        Waiting(chain)
    }
}

impl Drop for Waiting {
    fn drop(&mut self) {
        *self.0.served.lock().unwrap() = Instant::now();
        self.0.waiting.fetch_sub(1, Ordering::AcqRel);
    }
}

#[derive(Deserialize)]
pub(crate) struct DownstreamId {
    chain: u64,
    downstream: u64,
}

/// 取一批下游的输出；第一次取时才发起下游。
pub(crate) async fn next_pull(
    chains: StreamChains,
    DownstreamId { chain, downstream }: DownstreamId,
) -> Result<Value, PeerError> {
    let chain = chains
        .lock()
        .unwrap()
        .get(&chain)
        .and_then(Weak::upgrade)
        .ok_or_else(|| PeerError::new("invalid_chain", "next() called after the listener ended"))?;
    let waiting = Waiting::new(chain.clone());
    let slot = chain.slot(downstream);
    let mut closed = chain.closed.subscribe();
    let pulled = async {
        let mut guard = slot.lock().await;
        if guard.is_none() {
            *guard = Some((chain.run)().await);
        }
        let stream = guard.as_mut().expect("just set");
        batch(stream).await
    };
    let (items, done) = tokio::select! {
        biased;
        _ = closed.wait_for(|closed| *closed) => {
            return Err(PeerError::new("cancelled", "the listener ended"));
        }
        batch = pulled => batch,
    };
    drop(waiting);
    if done {
        chain.downstreams.lock().unwrap().remove(&downstream);
    }
    Ok(json!({ "items": items, "done": done }))
}

/// 丢掉一个下游，上游随之断开（在途的 `next.pull` 拿着它时，等那一批结束）。
pub(crate) fn next_close(chains: &StreamChains, DownstreamId { chain, downstream }: DownstreamId) {
    let chain = chains.lock().unwrap().get(&chain).and_then(Weak::upgrade);
    if let Some(chain) = chain {
        let dropped = chain.downstreams.lock().unwrap().remove(&downstream);
        drop(dropped);
    }
}

/// 等到第一条，再带上此刻已经就绪的。
async fn batch(stream: &mut BoxStream<'static, Value>) -> (Vec<Value>, bool) {
    let Some(first) = stream.next().await else {
        return (Vec::new(), true);
    };
    let mut items = vec![first];
    while items.len() < MAX_BATCH {
        match stream.next().now_or_never() {
            Some(Some(item)) => items.push(item),
            Some(None) => return (items, true),
            None => break,
        }
    }
    (items, false)
}

/// 等 `future`，监听者停住超过 `limit` 时放弃。`stalled_since` 给出此刻能算停住的起点。
async fn within_limit<F: Future>(
    future: F,
    limit: Duration,
    stalled_since: impl Fn() -> Instant,
) -> Option<F::Output> {
    tokio::pin!(future);
    let mut deadline = stalled_since() + limit;
    loop {
        match tokio::time::timeout_at(deadline, &mut future).await {
            Ok(output) => return Some(output),
            Err(_) => {
                deadline = stalled_since() + limit;
                if deadline <= Instant::now() {
                    return None;
                }
            }
        }
    }
}

/// 拉取的一方被丢掉时收尾：摘掉这一环，告诉还在进行的 `next.pull` 不用等了，下游随这一环释放。
struct ChainGuard {
    chains: StreamChains,
    id: u64,
    chain: Arc<StreamChain>,
}

impl Drop for ChainGuard {
    fn drop(&mut self) {
        self.chains.lock().unwrap().remove(&self.id);
        self.chain.closed.send_replace(true);
    }
}

/// 拉取的状态。
struct Pull {
    peer: Arc<Peer>,
    call: u64,
    /// 还没发的 `iter.open` 的参数。
    open: Option<Value>,
    limit: Duration,
    chain: Option<ChainGuard>,
    buffer: VecDeque<Value>,
    done: bool,
    cancel: CancelOnDrop,
}

#[derive(Deserialize)]
struct Batch {
    items: Vec<Value>,
    done: bool,
}

impl Pull {
    /// 发一个请求，等到答复；超时或进程不在时是错误。
    async fn ask(&self, method: &str, params: Value) -> anyhow::Result<Value> {
        let request = self.peer.request(method, params);
        let reply = match &self.chain {
            Some(guard) => {
                let chain = guard.chain.clone();
                within_limit(request, self.limit, move || chain.stalled_since()).await
            }
            None => {
                let started = Instant::now();
                within_limit(request, self.limit, move || started).await
            }
        };
        match reply {
            Some(reply) => reply.map_err(|error| anyhow::anyhow!("{error}")),
            None => Err(anyhow::anyhow!(
                "plugin produced no stream output for {} seconds",
                self.limit.as_secs()
            )),
        }
    }

    /// 取下一条。
    async fn next(&mut self) -> Option<anyhow::Result<Value>> {
        loop {
            if let Some(item) = self.buffer.pop_front() {
                return Some(Ok(item));
            }
            if self.done {
                return None;
            }
            if let Some(open) = self.open.take()
                && let Err(error) = self.ask("iter.open", open).await
            {
                self.done = true;
                return Some(Err(error));
            }
            let reply = self.ask("iter.next", json!({ "call": self.call })).await;
            let batch = reply.and_then(|reply| Ok(serde_json::from_value::<Batch>(reply)?));
            match batch {
                Ok(batch) => {
                    self.buffer = batch.items.into();
                    self.done = batch.done;
                    // 插件那边已经结束：丢掉流时不用再通知
                    self.cancel.finished = batch.done;
                }
                Err(error) => {
                    self.done = true;
                    return Some(Err(error));
                }
            }
        }
    }
}

impl Bridge {
    fn pull_stream(
        &self,
        mut open: Value,
        limit: Duration,
        chain: Option<ChainGuard>,
    ) -> BoxStream<'static, anyhow::Result<Value>> {
        let peer = self.peer();
        let call = self.calls.fetch_add(1, Ordering::Relaxed);
        open["call"] = call.into();
        let cancel = CancelOnDrop::new(peer.clone(), call);
        let pull = Pull {
            peer,
            call,
            open: Some(open),
            limit,
            chain,
            buffer: VecDeque::new(),
            done: false,
            cancel,
        };
        stream::unfold(pull, |mut pull| async move {
            let item = pull.next().await?;
            Some((item, pull))
        })
        .boxed()
    }

    /// 一项注册的回调的拉取方式（自带流式实现的路由）。
    pub(crate) fn pull_callback(self: &Arc<Self>, registration: u64) -> StreamCallback {
        let bridge = self.clone();
        Arc::new(move |input| {
            bridge.pull_stream(
                json!({ "registration": registration, "input": input }),
                ADAPTER_STALL_LIMIT,
                None,
            )
        })
    }

    /// TS 的一个流式瀑布监听者：它的输出核对过形状，以 finish 结束；出错、超时或进程不在时以 `error` 的 finish 结束。
    pub(crate) fn listener_stream<W>(
        self: &Arc<Self>,
        listener: u64,
        point: &str,
        input: W::Input,
        next: Next<W>,
    ) -> BoxStream<'static, Value>
    where
        W: Waterfall<Output = BoxStream<'static, Value>>,
        W::Input: Serialize + Clone + Send + Sync,
    {
        let payload = serde_json::to_value(&input).expect("payload serializes");
        // 下游可以发起多次：每次都从后面的第一个监听者开始
        let chain = Arc::new(StreamChain::new(Box::new(move || {
            next.clone().run(input.clone())
        })));
        let id = self.next_chain.fetch_add(1, Ordering::Relaxed);
        self.stream_chains
            .lock()
            .unwrap()
            .insert(id, Arc::downgrade(&chain));
        let guard = ChainGuard {
            chains: self.stream_chains.clone(),
            id,
            chain,
        };
        let items = self.pull_stream(
            json!({ "listener": listener, "point": point, "input": payload, "chain": id }),
            LISTENER_STALL_LIMIT,
            Some(guard),
        );
        checked_chunks(items, LISTENER_FAILED)
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::AtomicBool;

    use super::*;

    fn chain_of(items: Vec<Value>, dropped: Arc<AtomicBool>) -> Arc<StreamChain> {
        struct Drops(Arc<AtomicBool>);
        impl Drop for Drops {
            fn drop(&mut self) {
                self.0.store(true, Ordering::SeqCst);
            }
        }
        let items = Arc::new(items);
        Arc::new(StreamChain::new(Box::new(move || {
            let (items, drops) = (items.clone(), Drops(dropped.clone()));
            async move {
                stream::iter(items.as_ref().clone())
                    .chain(stream::once(async move {
                        let _drops = drops;
                        std::future::pending::<Value>().await
                    }))
                    .boxed()
            }
            .boxed()
        })))
    }

    #[tokio::test]
    async fn each_downstream_is_its_own_request_and_closing_drops_it() {
        let dropped = Arc::new(AtomicBool::new(false));
        let chain = chain_of(vec![json!(1), json!(2)], dropped.clone());
        let chains: StreamChains = Arc::default();
        chains.lock().unwrap().insert(7, Arc::downgrade(&chain));
        let pull = |downstream| {
            next_pull(
                chains.clone(),
                DownstreamId {
                    chain: 7,
                    downstream,
                },
            )
        };

        // 一批带上就绪的；两个下游互不相干
        assert_eq!(
            pull(1).await.unwrap(),
            json!({ "items": [1, 2], "done": false })
        );
        assert_eq!(
            pull(2).await.unwrap(),
            json!({ "items": [1, 2], "done": false })
        );
        assert!(!dropped.load(Ordering::SeqCst));
        next_close(
            &chains,
            DownstreamId {
                chain: 7,
                downstream: 2,
            },
        );
        assert!(dropped.load(Ordering::SeqCst));

        // 这一环结束：在途的 next.pull 不再等
        let waiting = tokio::spawn(next_pull(
            chains.clone(),
            DownstreamId {
                chain: 7,
                downstream: 1,
            },
        ));
        tokio::task::yield_now().await;
        chain.closed.send_replace(true);
        assert_eq!(waiting.await.unwrap().unwrap_err().code, "cancelled");
        // 这一环不在了
        drop(chain);
        assert_eq!(pull(1).await.unwrap_err().code, "invalid_chain");
    }

    #[tokio::test]
    async fn the_stall_limit_pauses_while_waiting_on_the_downstream() {
        let limit = Duration::from_millis(40);
        // 一直没有产出：到时限放弃
        let start = Instant::now();
        assert!(
            within_limit(std::future::pending::<()>(), limit, || start)
                .await
                .is_none()
        );
        // 在等下游时不算停住，等到结果为止
        let chain = Arc::new(StreamChain::new(Box::new(|| {
            async { stream::empty().boxed() }.boxed()
        })));
        let waiting = Waiting::new(chain.clone());
        let slow = tokio::time::sleep(limit * 3);
        assert!(
            within_limit(slow, limit, || chain.stalled_since())
                .await
                .is_some()
        );
        // 下游答复之后重新计时
        drop(waiting);
        assert!(
            within_limit(std::future::pending::<()>(), limit, || chain
                .stalled_since())
            .await
            .is_none()
        );
    }
}
