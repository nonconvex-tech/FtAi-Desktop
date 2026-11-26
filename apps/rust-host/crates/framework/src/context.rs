//! 插件上下文：一个作用域加上整个应用共享的服务表与事件表。所有注册都经它完成并挂在它的作用域上。

use std::any::{Any, TypeId};
use std::future::Future;
use std::sync::atomic::AtomicUsize;
use std::sync::{Arc, OnceLock};

use futures::FutureExt;
use tokio::sync::watch;
use tokio::task::AbortHandle;

use crate::Census;
use crate::event::{self, Event, Events, Handler, Next, Waterfall, WaterfallHandler};
use crate::scope::{self, Scope};
use crate::service::{Injection, Registry, ServiceKey};

pub(crate) struct Shared {
    pub(crate) registry: Registry,
    pub(crate) events: Events,
    pub(crate) live_scopes: Arc<AtomicUsize>,
}

/// 一个作用域撤销的信号，可以克隆。宿主协议与工具注册表经它在插件停用时取消进行中的调用：方法与工具随作用域摘掉，
/// 已经开始的那一次不会自己停，持有的插件状态也就一直不释放。不持有作用域本身。
#[derive(Clone)]
pub struct Disposal(watch::Receiver<bool>);

impl Disposal {
    pub fn is_disposed(&self) -> bool {
        *self.0.borrow()
    }

    /// 跑 `future`；作用域先撤销时丢掉它，返回 None。作用域已撤销时不开始。
    pub async fn until_disposed<F: Future>(mut self, future: F) -> Option<F::Output> {
        if self.is_disposed() {
            return None;
        }
        // 作用域对象被释放（没经过撤销）时发送端随之没了，同样算撤销
        let disposed = async move {
            let _ = self.0.wait_for(|disposed| *disposed).await;
        };
        match futures::future::select(std::pin::pin!(future), std::pin::pin!(disposed)).await {
            futures::future::Either::Left((output, _)) => Some(output),
            futures::future::Either::Right(((), _)) => None,
        }
    }
}

#[derive(Clone)]
pub struct Context {
    pub(crate) scope: Arc<Scope>,
    pub(crate) shared: Arc<Shared>,
}

impl Context {
    pub(crate) fn root() -> Context {
        let live_scopes = Arc::new(AtomicUsize::new(0));
        Context {
            scope: Scope::root("root", live_scopes.clone()),
            shared: Arc::new(Shared {
                registry: Registry::new(),
                events: Events::new(),
                live_scopes,
            }),
        }
    }

    pub fn name(&self) -> &str {
        &self.scope.name
    }

    /// 作用域还没有撤销。
    pub fn is_active(&self) -> bool {
        self.scope.is_active()
    }

    /// 本作用域撤销的信号：交给活得比注册久的调用方，进行中的调用在作用域撤销时结束（见 [`Disposal`]）。
    pub fn disposal(&self) -> Disposal {
        Disposal(self.scope.closed())
    }

    /// 建一个子作用域（如每个 agent 一个），随本作用域撤销，也可以单独撤销。
    pub fn child(&self, name: &str) -> Context {
        Context {
            scope: self.scope.child(name),
            shared: self.shared.clone(),
        }
    }

    /// 建一个带会话过滤的子作用域（借 Cordis 的 `filter`）：挂在它和它的子作用域上的按会话生效的注册（工具、提示词段等）只对
    /// `filter` 认的会话生效。本作用域已有过滤时两层都要认。
    pub fn filtered(&self, name: &str, filter: SessionFilter) -> Context {
        let filter = match &self.scope.filter {
            Some(outer) => outer.and(filter),
            None => filter,
        };
        Context {
            scope: self.scope.child_with(name, Some(filter)),
            shared: self.shared.clone(),
        }
    }

    /// 本作用域的会话过滤；没有时对全部会话生效。
    pub fn session_filter(&self) -> Option<SessionFilter> {
        self.scope.filter.clone()
    }

    /// 撤销本作用域及其上的全部注册。
    pub fn dispose(&self) {
        self.scope.dispose();
    }

    /// 作用域撤销时执行 `cleanup`。作用域已撤销时立即执行。
    pub fn effect(&self, cleanup: impl FnOnce() + Send + 'static) {
        self.scope.add(Box::new(cleanup));
    }

    /// 把 `value` 留到作用域撤销时释放（由它的 `Drop` 做清理）。
    pub fn hold<T: Send + 'static>(&self, value: T) {
        self.effect(move || drop(value));
    }

    /// 在作用域上起一个任务：作用域撤销时中止；任务自己结束时从作用域摘掉。
    pub fn spawn<F>(&self, future: F)
    where
        F: Future<Output = ()> + Send + 'static,
    {
        let handle: Arc<OnceLock<AbortHandle>> = Arc::new(OnceLock::new());
        let abort = handle.clone();
        let Some(slot) = self.scope.add(Box::new(move || {
            if let Some(handle) = abort.get() {
                handle.abort();
            }
        })) else {
            return;
        };
        let scope = Arc::downgrade(&self.scope);
        let task = tokio::spawn(async move {
            future.await;
            if let Some(scope) = scope.upgrade() {
                scope.remove(slot);
            }
        });
        let _ = handle.set(task.abort_handle());
        // 在登记与记下中止句柄之间作用域被撤销了：撤销函数没拿到句柄，这里补上中止
        if !self.scope.is_active() {
            task.abort();
        }
    }

    /// 提供服务，随作用域撤销。同名服务已存在时返回错误。
    pub fn provide<T: ?Sized + Send + Sync + 'static>(
        &self,
        key: ServiceKey<T>,
        value: Arc<T>,
    ) -> anyhow::Result<()> {
        if !self.is_active() {
            anyhow::bail!("scope `{}` is disposed", self.name());
        }
        let generation = scope::next_slot();
        self.shared.registry.insert(key.name(), value, generation)?;
        let shared = self.shared.clone();
        self.effect(move || shared.registry.remove(key.name(), generation));
        Ok(())
    }

    /// 取当前的服务；没有时为 None。需要随服务出现、消失而启停的逻辑用 [`Context::inject`]。
    pub fn get<T: ?Sized + Send + Sync + 'static>(&self, key: ServiceKey<T>) -> Option<Arc<T>> {
        self.shared.registry.get(key)
    }

    /// `deps` 是否都已提供。
    pub(crate) fn provided(&self, deps: &[&'static str]) -> bool {
        self.shared.registry.provided(deps)
    }

    /// 依赖等待：`deps` 全部就绪时建子作用域并调用 `apply`；任一依赖撤销或被换掉时撤销子作用域，再次就绪时重新调用。
    pub fn inject(&self, deps: &[&'static str], apply: impl Fn(Context) + Send + Sync + 'static) {
        let injection = Arc::new(Injection::new(deps.to_vec(), self.clone(), Box::new(apply)));
        let id = scope::next_slot();
        let shared = self.shared.clone();
        let held = injection.clone();
        if self
            .scope
            .add(Box::new(move || {
                shared.registry.remove_injection(id);
                held.deactivate();
            }))
            .is_some()
        {
            self.shared.registry.add_injection(id, &injection);
        }
    }

    /// 监听通知或询问类扩展点，排在已有监听者之后。
    pub fn on<E, F, Fut>(&self, handler: F)
    where
        E: Event,
        F: Fn(E::Input) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = E::Output> + Send + 'static,
    {
        let handler: Handler<E> = Arc::new(move |input| handler(input).boxed());
        self.listen(TypeId::of::<E>(), false, Box::new(handler));
    }

    /// 同 [`Context::on`]，排到最前。
    pub fn on_prepend<E, F, Fut>(&self, handler: F)
    where
        E: Event,
        F: Fn(E::Input) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = E::Output> + Send + 'static,
    {
        let handler: Handler<E> = Arc::new(move |input| handler(input).boxed());
        self.listen(TypeId::of::<E>(), true, Box::new(handler));
    }

    /// 监听瀑布类扩展点，排在已有监听者之后：调用 `next.run(input)` 交给后面的部分，不调用即否决。
    pub fn on_waterfall<W, F, Fut>(&self, handler: F)
    where
        W: Waterfall,
        F: Fn(W::Input, Next<W>) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = W::Output> + Send + 'static,
    {
        let handler: WaterfallHandler<W> =
            Arc::new(move |input, next| handler(input, next).boxed());
        self.listen(TypeId::of::<W>(), false, Box::new(handler));
    }

    /// 同 [`Context::on_waterfall`]，排到最前。
    pub fn on_waterfall_prepend<W, F, Fut>(&self, handler: F)
    where
        W: Waterfall,
        F: Fn(W::Input, Next<W>) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = W::Output> + Send + 'static,
    {
        let handler: WaterfallHandler<W> =
            Arc::new(move |input, next| handler(input, next).boxed());
        self.listen(TypeId::of::<W>(), true, Box::new(handler));
    }

    fn listen(&self, point: TypeId, prepend: bool, handler: Box<dyn Any + Send + Sync>) {
        if !self.is_active() {
            return;
        }
        let id = scope::next_slot();
        self.shared.events.add(point, id, prepend, handler);
        let shared = self.shared.clone();
        self.effect(move || shared.events.remove(point, id));
    }

    /// 通知：按顺序逐个等待监听者。
    pub async fn emit<E>(&self, input: E::Input)
    where
        E: Event<Output = ()>,
        E::Input: Clone,
    {
        event::emit::<E>(&self.shared.events, input).await
    }

    /// 能失败的通知：按顺序逐个等待监听者，第一个失败的错误交回，后面的不再调用。
    pub async fn serial<E, Err>(&self, input: E::Input) -> Result<(), Err>
    where
        E: Event<Output = Result<(), Err>>,
        E::Input: Clone,
        Err: Send + 'static,
    {
        event::serial::<E, Err>(&self.shared.events, input).await
    }

    /// 并行的通知：全部监听者一起跑，都等到结束；一个失败不影响别的，交回全部错误。
    pub async fn parallel<E, Err>(&self, input: E::Input) -> Vec<Err>
    where
        E: Event<Output = Result<(), Err>>,
        E::Input: Clone,
        Err: Send + 'static,
    {
        event::parallel::<E, Err>(&self.shared.events, input).await
    }

    /// 询问：按顺序询问到第一个给出结果的监听者。
    pub async fn bail<E, T>(&self, input: E::Input) -> Option<T>
    where
        E: Event<Output = Option<T>>,
        E::Input: Clone,
        T: Send + 'static,
    {
        event::bail::<E, T>(&self.shared.events, input).await
    }

    /// 这个扩展点（[`Event`] 或 [`Waterfall`] 的标记类型）现在有监听者：没有时调用方可以连载荷都不准备。
    pub fn listened<P: 'static>(&self) -> bool {
        self.shared.events.listened(std::any::TypeId::of::<P>())
    }

    /// 瀑布：从第一个监听者开始，`inner` 是最内层的默认处理。
    pub async fn waterfall<W, F, Fut>(&self, input: W::Input, inner: F) -> W::Output
    where
        W: Waterfall,
        F: Fn(W::Input) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = W::Output> + Send + 'static,
    {
        event::waterfall::<W, F, Fut>(&self.shared.events, input, inner).await
    }

    /// 框架内部对象的存活数。
    pub fn census(&self) -> Census {
        Census {
            scopes: self
                .shared
                .live_scopes
                .load(std::sync::atomic::Ordering::Relaxed),
            listeners: self.shared.events.count(),
            services: self.shared.registry.service_count(),
            injections: self.shared.registry.injection_count(),
        }
    }
}

/// 会话过滤：只认一部分会话（外部应用的应用进程只认它自己建的、续上的会话）。按会话生效的注册据此决定在哪些会话上生效，
/// 见 [`Context::filtered`]。
#[derive(Clone)]
pub struct SessionFilter(Arc<dyn Fn(&str) -> bool + Send + Sync>);

impl SessionFilter {
    pub fn new(admits: impl Fn(&str) -> bool + Send + Sync + 'static) -> SessionFilter {
        SessionFilter(Arc::new(admits))
    }

    /// 认不认这个会话。
    pub fn admits(&self, session: &str) -> bool {
        (self.0)(session)
    }

    fn and(&self, inner: SessionFilter) -> SessionFilter {
        let outer = self.clone();
        SessionFilter::new(move |session| outer.admits(session) && inner.admits(session))
    }
}

impl std::fmt::Debug for SessionFilter {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("SessionFilter")
    }
}

#[cfg(test)]
mod tests {
    use crate::{App, SessionFilter};

    /// 子作用域继承会话过滤；再加一层时两层都要认；没有过滤的作用域对全部会话。
    #[test]
    fn session_filters_are_inherited_and_narrowed() {
        let app = App::new();
        assert!(app.context().session_filter().is_none());
        let outer = app.context().filtered(
            "app",
            SessionFilter::new(|session| session.starts_with("a")),
        );
        let child = outer.child("plugin");
        let filter = child.session_filter().unwrap();
        assert!(filter.admits("a1") && !filter.admits("b1"));
        let narrowed = child.filtered(
            "inner",
            SessionFilter::new(|session| session.ends_with("2")),
        );
        let filter = narrowed.session_filter().unwrap();
        assert!(filter.admits("a2") && !filter.admits("a1") && !filter.admits("b2"));
    }
}
