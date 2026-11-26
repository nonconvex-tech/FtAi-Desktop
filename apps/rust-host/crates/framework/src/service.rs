//! 服务与依赖等待。服务按名字登记（名字沿用 0.12 的服务名，TS 插件进程按名字路由），值是任意 `Arc<T>`。
//! 依赖等待（`inject`）在依赖全部就绪时建一个子作用域并调用回调；任一依赖撤销或被换掉时撤销这个子作用域，
//! 依赖再次就绪时重新调用。
//!
//! 服务变化引起的重新求值排进一个队列，由当前正在处理的调用依次处理：回调里提供或撤销服务（包括撤销子作用域
//! 引起的撤销）不会重入，求值的顺序就是变化发生的顺序。

use std::any::Any;
use std::collections::{HashMap, VecDeque};
use std::marker::PhantomData;
use std::sync::{Arc, Mutex, Weak};

use crate::context::Context;

/// 带类型的服务名。`T` 可以是具体类型，也可以是 `dyn Trait`。
pub struct ServiceKey<T: ?Sized> {
    name: &'static str,
    _type: PhantomData<fn() -> Arc<T>>,
}

impl<T: ?Sized> ServiceKey<T> {
    pub const fn new(name: &'static str) -> Self {
        ServiceKey {
            name,
            _type: PhantomData,
        }
    }

    pub const fn name(&self) -> &'static str {
        self.name
    }
}

impl<T: ?Sized> Clone for ServiceKey<T> {
    fn clone(&self) -> Self {
        *self
    }
}

impl<T: ?Sized> Copy for ServiceKey<T> {}

struct Entry {
    /// 装着 `Arc<T>`。
    value: Box<dyn Any + Send + Sync>,
    /// 每次提供都不同；依赖方据此判断服务是否被换掉。
    generation: u64,
}

pub(crate) struct Registry {
    services: Mutex<HashMap<&'static str, Entry>>,
    injections: Mutex<HashMap<u64, Weak<Injection>>>,
    queue: Mutex<Queue>,
}

#[derive(Default)]
struct Queue {
    pending: VecDeque<Weak<Injection>>,
    draining: bool,
}

impl Registry {
    pub(crate) fn new() -> Registry {
        Registry {
            services: Mutex::new(HashMap::new()),
            injections: Mutex::new(HashMap::new()),
            queue: Mutex::new(Queue::default()),
        }
    }

    pub(crate) fn get<T: ?Sized + Send + Sync + 'static>(
        &self,
        key: ServiceKey<T>,
    ) -> Option<Arc<T>> {
        let services = self.services.lock().unwrap();
        services
            .get(key.name)?
            .value
            .downcast_ref::<Arc<T>>()
            .cloned()
    }

    /// 登记服务；同名服务已存在时拒绝（不做覆盖与恢复，行为可预测）。
    pub(crate) fn insert<T: ?Sized + Send + Sync + 'static>(
        &self,
        name: &'static str,
        value: Arc<T>,
        generation: u64,
    ) -> anyhow::Result<()> {
        {
            let mut services = self.services.lock().unwrap();
            if services.contains_key(name) {
                anyhow::bail!("service `{name}` is already provided");
            }
            services.insert(
                name,
                Entry {
                    value: Box::new(value),
                    generation,
                },
            );
        }
        self.changed(name);
        Ok(())
    }

    /// 撤销服务；只撤销这一次提供的（`generation` 相同），不会误删之后换上的。
    pub(crate) fn remove(&self, name: &'static str, generation: u64) {
        let removed = {
            let mut services = self.services.lock().unwrap();
            match services.get(name) {
                Some(entry) if entry.generation == generation => services.remove(name),
                _ => None,
            }
        };
        if removed.is_some() {
            drop(removed);
            self.changed(name);
        }
    }

    /// `deps` 是否都已提供。
    pub(crate) fn provided(&self, deps: &[&'static str]) -> bool {
        self.generations(deps).is_some()
    }

    fn generations(&self, deps: &[&'static str]) -> Option<Vec<u64>> {
        let services = self.services.lock().unwrap();
        deps.iter()
            .map(|name| services.get(name).map(|entry| entry.generation))
            .collect()
    }

    pub(crate) fn service_count(&self) -> usize {
        self.services.lock().unwrap().len()
    }

    pub(crate) fn injection_count(&self) -> usize {
        self.injections.lock().unwrap().len()
    }

    pub(crate) fn add_injection(&self, id: u64, injection: &Arc<Injection>) {
        self.injections
            .lock()
            .unwrap()
            .insert(id, Arc::downgrade(injection));
        self.schedule(vec![Arc::downgrade(injection)]);
    }

    pub(crate) fn remove_injection(&self, id: u64) {
        self.injections.lock().unwrap().remove(&id);
    }

    fn changed(&self, name: &'static str) {
        let affected: Vec<Weak<Injection>> = self
            .injections
            .lock()
            .unwrap()
            .values()
            .filter(|injection| {
                injection
                    .upgrade()
                    .is_some_and(|injection| injection.deps.contains(&name))
            })
            .cloned()
            .collect();
        self.schedule(affected);
    }

    /// 把要重新求值的依赖等待排进队列；没有正在处理的调用时由本调用处理到队列为空。别的线程正在处理时直接返回，由那个线程
    /// 处理：提供服务的调用返回时，依赖它的插件可能还没进 Applying（plugin.rs 的 `settled` 据此把这种 Waiting 算作还没定下来）。
    fn schedule(&self, injections: Vec<Weak<Injection>>) {
        {
            let mut queue = self.queue.lock().unwrap();
            queue.pending.extend(injections);
            if queue.draining {
                return;
            }
            queue.draining = true;
        }
        loop {
            let next = {
                let mut queue = self.queue.lock().unwrap();
                match queue.pending.pop_front() {
                    Some(next) => next,
                    None => {
                        queue.draining = false;
                        return;
                    }
                }
            };
            if let Some(injection) = next.upgrade() {
                injection.refresh(self);
            }
        }
    }
}

type Apply = Box<dyn Fn(Context) + Send + Sync>;

/// 一次依赖等待。
pub(crate) struct Injection {
    pub(crate) deps: Vec<&'static str>,
    owner: Context,
    apply: Apply,
    /// 当前生效的子作用域与它依赖的各服务的 generation。
    active: Mutex<Option<(Context, Vec<u64>)>>,
}

impl Injection {
    pub(crate) fn new(deps: Vec<&'static str>, owner: Context, apply: Apply) -> Injection {
        Injection {
            deps,
            owner,
            apply,
            active: Mutex::new(None),
        }
    }

    /// 撤销当前生效的子作用域（依赖等待本身撤销时调用）。
    pub(crate) fn deactivate(&self) {
        let active = self.active.lock().unwrap().take();
        if let Some((child, _)) = active {
            child.dispose();
        }
    }

    fn refresh(&self, registry: &Registry) {
        if !self.owner.is_active() {
            return;
        }
        let current = registry.generations(&self.deps);
        let stale = {
            let mut active = self.active.lock().unwrap();
            match (&*active, &current) {
                (Some((_, generations)), Some(current)) if generations == current => return,
                _ => active.take(),
            }
        };
        // 依赖缺席或被换掉：先撤销旧的子作用域（在锁外，撤销会引起新的服务变化，排进队列）
        if let Some((child, _)) = stale {
            child.dispose();
        }
        let Some(current) = current else { return };
        let child = self
            .owner
            .child(&format!("inject({})", self.deps.join(", ")));
        *self.active.lock().unwrap() = Some((child.clone(), current));
        (self.apply)(child);
    }
}
