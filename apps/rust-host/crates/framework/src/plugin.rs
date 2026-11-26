//! 插件与应用。插件是一个名字、一份带类型的配置、一组依赖的服务和一个异步的 `apply`；
//! 应用持有全部已登记的插件，运行中按名字启用、停用。停用只撤销插件的作用域，不卸载代码。
//! 组合时记下每个插件的配置，之后按名字停用、再启用（[`App::set_enabled`]）；核心插件经根上下文上的 [`PLUGINS`] 做同样的事。

use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, Mutex, Weak};

use futures::FutureExt;
use futures::future::BoxFuture;
use serde::de::DeserializeOwned;
use serde_json::Value;
use tokio::sync::watch;

use crate::context::Context;
use crate::service::ServiceKey;

type ApplyFn = Arc<dyn Fn(Context, Value) -> BoxFuture<'static, anyhow::Result<()>> + Send + Sync>;
type ValidateFn = Arc<dyn Fn(&Value) -> anyhow::Result<()> + Send + Sync>;

pub struct PluginSpec {
    name: &'static str,
    inject: Vec<&'static str>,
    validate: ValidateFn,
    apply: ApplyFn,
}

impl PluginSpec {
    /// `C` 是插件的配置类型，按 JSON 反序列化；没有配置的插件用 `()`（配置写 `null`）。
    pub fn new<C, F, Fut>(name: &'static str, apply: F) -> PluginSpec
    where
        C: DeserializeOwned + Send + 'static,
        F: Fn(Context, C) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = anyhow::Result<()>> + Send + 'static,
    {
        let apply = Arc::new(apply);
        PluginSpec {
            name,
            inject: Vec::new(),
            validate: Arc::new(|config| {
                serde_json::from_value::<C>(config.clone())?;
                Ok(())
            }),
            apply: Arc::new(move |ctx, config| {
                let apply = apply.clone();
                async move { apply(ctx, serde_json::from_value::<C>(config)?).await }.boxed()
            }),
        }
    }

    /// 依赖的服务：全部就绪才 apply，任一撤销时插件回到等待。
    pub fn inject(mut self, deps: &[&'static str]) -> PluginSpec {
        self.inject = deps.to_vec();
        self
    }

    pub fn name(&self) -> &'static str {
        self.name
    }

    /// 校验配置，组合时调用。
    pub fn validate(&self, config: &Value) -> anyhow::Result<()> {
        (self.validate)(config)
            .map_err(|error| anyhow::anyhow!("invalid config for plugin `{}`: {error}", self.name))
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PluginStatus {
    Disabled,
    /// 已启用，等依赖的服务就绪。
    Waiting,
    Applying,
    Active,
    /// apply 失败；依赖变化时会重试。
    Failed(String),
}

struct Slot {
    spec: Arc<PluginSpec>,
    /// 组合或启用时给的配置；停用后再启用照它。
    config: Option<Value>,
    scope: Option<Context>,
    status: watch::Sender<PluginStatus>,
}

/// 插件表，[`App`] 与 [`Plugins`] 共用。
struct Table {
    root: Context,
    plugins: Mutex<HashMap<&'static str, Slot>>,
}

pub struct App {
    table: Arc<Table>,
}

/// 运行中停用、启用插件的入口，以 [`PLUGINS`] 提供在根上下文上：插件进程那一层（ts-plugins）据此随「功能」页的开关
/// 启停绑在那一行上的核心插件。只持有插件表的弱引用：服务表在根上下文里，强引用会让两者互相持有、谁也释放不了。
pub struct Plugins(Weak<Table>);

pub const PLUGINS: ServiceKey<Plugins> = ServiceKey::new("corePlugins");

impl Default for App {
    fn default() -> Self {
        Self::new()
    }
}

impl App {
    pub fn new() -> App {
        let table = Arc::new(Table {
            root: Context::root(),
            plugins: Mutex::new(HashMap::new()),
        });
        table
            .root
            .provide(PLUGINS, Arc::new(Plugins(Arc::downgrade(&table))))
            .expect("a fresh root context has no services");
        App { table }
    }

    /// 根上下文：宿主自己的注册挂在这里。
    pub fn context(&self) -> &Context {
        &self.table.root
    }

    pub fn register(&self, spec: PluginSpec) -> anyhow::Result<()> {
        let mut plugins = self.table.plugins.lock().unwrap();
        if plugins.contains_key(spec.name) {
            anyhow::bail!("plugin `{}` is already registered", spec.name);
        }
        let (status, _) = watch::channel(PluginStatus::Disabled);
        plugins.insert(
            spec.name,
            Slot {
                spec: Arc::new(spec),
                config: None,
                scope: None,
                status,
            },
        );
        Ok(())
    }

    /// 按组合启用一组插件：先校验全部配置，有一个不过就一个也不启用。
    pub fn compose(&self, entries: &[(&str, Value)]) -> anyhow::Result<()> {
        self.compose_except(entries, &[])
    }

    /// 同 [`App::compose`]，`disabled` 里的插件只记下配置、不启用（停用的「功能」行绑的核心插件），之后经
    /// [`App::set_enabled`] 启用。`disabled` 里的名字都要在组合里。
    pub fn compose_except(
        &self,
        entries: &[(&str, Value)],
        disabled: &[&str],
    ) -> anyhow::Result<()> {
        for name in disabled {
            anyhow::ensure!(
                entries.iter().any(|(entry, _)| entry == name),
                "plugin `{name}` is not in the composition"
            );
        }
        for (name, config) in entries {
            self.table.spec(name)?.validate(config)?;
        }
        for (name, config) in entries {
            if disabled.contains(name) {
                self.table.remember(name, config.clone())?;
            } else {
                self.table.enable(name, config.clone())?;
            }
        }
        Ok(())
    }

    /// 启用插件。依赖就绪时 apply 在后台运行，用 [`App::settled`] 等它结束。
    pub fn enable(&self, name: &str, config: Value) -> anyhow::Result<()> {
        self.table.enable(name, config)
    }

    /// 停用插件：撤销它的作用域与全部注册。
    pub fn disable(&self, name: &str) -> anyhow::Result<()> {
        self.table.disable(name)
    }

    /// 按组合或上次启用时的配置启用，或停用；已经是这个状态时什么也不做。
    pub fn set_enabled(&self, name: &str, enabled: bool) -> anyhow::Result<()> {
        self.table.set_enabled(name, enabled)
    }

    pub fn status(&self, name: &str) -> Option<PluginStatus> {
        self.table.status(name)
    }

    /// 等插件定下来：apply 结束、失败，或在等还没有提供的依赖。
    pub async fn settled(&self, name: &str) -> anyhow::Result<PluginStatus> {
        self.table.settled(name).await
    }

    /// 等全部插件都定下来，见 [`Plugins::all_settled`]。
    pub async fn all_settled(&self) {
        self.table.all_settled().await
    }

    /// 撤销整棵作用域树。
    pub fn shutdown(&self) {
        for slot in self.table.plugins.lock().unwrap().values_mut() {
            slot.scope = None;
            slot.status.send_replace(PluginStatus::Disabled);
        }
        self.table.root.dispose();
    }
}

impl Plugins {
    fn table(&self) -> anyhow::Result<Arc<Table>> {
        self.0
            .upgrade()
            .ok_or_else(|| anyhow::anyhow!("the app has shut down"))
    }

    /// 同 [`App::set_enabled`]。
    pub fn set_enabled(&self, name: &str, enabled: bool) -> anyhow::Result<()> {
        self.table()?.set_enabled(name, enabled)
    }

    pub fn status(&self, name: &str) -> Option<PluginStatus> {
        self.table().ok()?.status(name)
    }

    /// 同 [`App::settled`]。
    pub async fn settled(&self, name: &str) -> anyhow::Result<PluginStatus> {
        self.table()?.settled(name).await
    }

    /// 等全部插件都定下来（见 [`App::settled`]）：之后还在 Waiting 的插件，等的服务不会再出现（服务只在 apply 里、或依赖
    /// 就绪时调用的回调里提供，那时提供者还在 Applying，或它的重新求值还排着），失败的保持失败。宿主据此判断启动完了（插件都
    /// 登记完了宿主协议方法）。应用已经撤销时立即返回。
    pub async fn all_settled(&self) {
        if let Ok(table) = self.table() {
            table.all_settled().await
        }
    }
}

impl Table {
    fn spec(&self, name: &str) -> anyhow::Result<Arc<PluginSpec>> {
        let plugins = self.plugins.lock().unwrap();
        let slot = plugins
            .get(name)
            .ok_or_else(|| anyhow::anyhow!("plugin `{name}` is not registered"))?;
        Ok(slot.spec.clone())
    }

    /// 只记下配置，不启用。
    fn remember(&self, name: &str, config: Value) -> anyhow::Result<()> {
        let mut plugins = self.plugins.lock().unwrap();
        let slot = plugins
            .get_mut(name)
            .ok_or_else(|| anyhow::anyhow!("plugin `{name}` is not registered"))?;
        slot.spec.validate(&config)?;
        slot.config = Some(config);
        Ok(())
    }

    fn set_enabled(&self, name: &str, enabled: bool) -> anyhow::Result<()> {
        let (config, active) = {
            let plugins = self.plugins.lock().unwrap();
            let slot = plugins
                .get(name)
                .ok_or_else(|| anyhow::anyhow!("plugin `{name}` is not registered"))?;
            (slot.config.clone(), slot.scope.is_some())
        };
        match (enabled, active) {
            (true, false) => {
                let config =
                    config.ok_or_else(|| anyhow::anyhow!("plugin `{name}` was never composed"))?;
                self.enable(name, config)
            }
            (false, true) => self.disable(name),
            _ => Ok(()),
        }
    }

    fn enable(&self, name: &str, config: Value) -> anyhow::Result<()> {
        let mut plugins = self.plugins.lock().unwrap();
        let slot = plugins
            .get_mut(name)
            .ok_or_else(|| anyhow::anyhow!("plugin `{name}` is not registered"))?;
        if slot.scope.is_some() {
            anyhow::bail!("plugin `{name}` is already enabled");
        }
        slot.spec.validate(&config)?;
        slot.config = Some(config.clone());
        let scope = self.root.child(slot.spec.name);
        slot.scope = Some(scope.clone());
        slot.status.send_replace(PluginStatus::Waiting);
        let spec = slot.spec.clone();
        let status = slot.status.clone();
        // 锁外的工作（建子作用域、调用 apply）都在 inject 的回调里；inject 可能同步调用回调，先放锁
        drop(plugins);
        scope.inject(&spec.inject.clone(), move |ctx| {
            status.send_replace(PluginStatus::Applying);
            // 依赖撤销、插件停用时子作用域撤销，插件回到等待；停用随后再改成 Disabled，失败的保持失败
            let waiting = status.clone();
            ctx.effect(move || {
                waiting.send_if_modified(|status| {
                    let leave = matches!(status, PluginStatus::Applying | PluginStatus::Active);
                    if leave {
                        *status = PluginStatus::Waiting;
                    }
                    leave
                });
            });
            let (spec, status, config, scope) =
                (spec.clone(), status.clone(), config.clone(), ctx.clone());
            ctx.spawn(async move {
                match (spec.apply)(scope.clone(), config).await {
                    Ok(()) => {
                        status.send_replace(PluginStatus::Active);
                    }
                    Err(error) => {
                        tracing::error!(plugin = spec.name, "apply failed: {error:#}");
                        // 先记失败再撤销已经做了一半的注册，等待者不会先看到一个过渡的 Waiting
                        status.send_replace(PluginStatus::Failed(format!("{error:#}")));
                        scope.dispose();
                    }
                }
            });
        });
        Ok(())
    }

    fn disable(&self, name: &str) -> anyhow::Result<()> {
        let (scope, status) = {
            let mut plugins = self.plugins.lock().unwrap();
            let slot = plugins
                .get_mut(name)
                .ok_or_else(|| anyhow::anyhow!("plugin `{name}` is not registered"))?;
            let scope = slot
                .scope
                .take()
                .ok_or_else(|| anyhow::anyhow!("plugin `{name}` is not enabled"))?;
            (scope, slot.status.clone())
        };
        scope.dispose();
        status.send_replace(PluginStatus::Disabled);
        Ok(())
    }

    fn status(&self, name: &str) -> Option<PluginStatus> {
        self.plugins
            .lock()
            .unwrap()
            .get(name)
            .map(|slot| slot.status.borrow().clone())
    }

    /// 插件是否定下来了。依赖都已提供却还是 Waiting，是它的重新求值排在别的线程正在处理的队列里（service.rs 的
    /// `schedule`），随后就进 Applying，不算定下来；等的变化会改它的状态，等待者照常被唤醒。
    fn settles(&self, spec: &PluginSpec, status: &PluginStatus) -> bool {
        match status {
            PluginStatus::Applying => false,
            PluginStatus::Waiting => !self.root.provided(&spec.inject),
            _ => true,
        }
    }

    async fn settled(&self, name: &str) -> anyhow::Result<PluginStatus> {
        let (spec, mut receiver) = {
            let plugins = self.plugins.lock().unwrap();
            let slot = plugins
                .get(name)
                .ok_or_else(|| anyhow::anyhow!("plugin `{name}` is not registered"))?;
            (slot.spec.clone(), slot.status.subscribe())
        };
        let status = receiver
            .wait_for(|status| self.settles(&spec, status))
            .await?;
        Ok(status.clone())
    }

    async fn all_settled(&self) {
        loop {
            // 先订阅再看状态：看过之后的变化都会唤醒下面的等待，不会漏掉
            let mut receivers: Vec<_> = self
                .plugins
                .lock()
                .unwrap()
                .values()
                .map(|slot| (slot.spec.clone(), slot.status.subscribe()))
                .collect();
            if receivers
                .iter()
                .all(|(spec, receiver)| self.settles(spec, &receiver.borrow()))
            {
                return;
            }
            let changes = receivers
                .iter_mut()
                .map(|(_, receiver)| Box::pin(receiver.changed()));
            let _ = futures::future::select_all(changes).await;
        }
    }
}
