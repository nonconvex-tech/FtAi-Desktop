//! 给 TS 插件的后台任务服务（扩展点表的 `jobs`，0.12 的 `ctx.jobs`）。工作跑在插件进程里，0.12 的 `run` 闭包过不了线，换成一个
//! 小协议：
//!
//! - `start` 是一个流，它的生命就是生产方的生命：先给 `started` 带 id，之后每次有人要任务停下给一条 `cancel`，任务结束时流结束；
//! - 插件拿到 id 后跑 `run`，跑完调 `commit`，任务从此可见。`run` 抛错时插件丢掉流，什么也不留（同 0.12）；
//! - `append`、`updateProgress`、`reportSpill`、`finish` 是调用。它们在分派时就地生效（不等返回的 future），而分派按到达顺序进行，
//!   插件不用等答复也不会乱序：`append` 之后紧跟的 `finish` 不会丢掉那段输出。
//! - 流被丢掉而任务还没结果：插件撤销时插件进程先给结局再丢流，走到这里的只有进程退出，任务按失败结束（[`super::PRODUCER_GONE`]）。

use std::sync::Arc;

use ftai_ext::{ApiError, Caller, JobControl, JobDeclaration, JobsApi};
use ftai_framework::Context;
use futures::future::BoxFuture;
use futures::stream::{self, BoxStream};
use futures::{FutureExt, StreamExt};
use tokio::sync::mpsc;

use super::{
    JobAppendOptions, JobError, JobEvent, JobOutcome, JobOutputRead, JobRead, JobRegistry, JobSpec,
    JobView, KillOutcome, Staged,
};
use crate::remote::ENGINE;

pub(super) struct Service {
    pub(super) registry: Arc<JobRegistry>,
    pub(super) ctx: Context,
}

fn api_error(error: JobError) -> anyhow::Error {
    ApiError::new(error.code, error.message).into()
}

/// 已经就地做完的调用。
fn done<T: Send + 'static>(result: Result<T, JobError>) -> BoxFuture<'static, anyhow::Result<T>> {
    let result = result.map_err(api_error);
    async move { result }.boxed()
}

/// 生产方的这条流：丢掉时告诉注册表生产方不在了。
struct Producing {
    registry: Arc<JobRegistry>,
    id: String,
}

impl Drop for Producing {
    fn drop(&mut self) {
        self.registry.producer_gone(&self.id);
    }
}

/// 事件的订阅：丢掉流即退订。
struct Subscription {
    registry: Arc<JobRegistry>,
    id: u64,
}

impl Drop for Subscription {
    fn drop(&mut self) {
        self.registry.unsubscribe(self.id);
    }
}

impl Service {
    /// 归属的会话要真的存在：不存在时任务谁也读不到、停不了。不把它读进内存，只看在不在。
    fn stage(&self, caller: &Caller, declaration: JobDeclaration) -> anyhow::Result<Staged> {
        if let Some(owner) = &declaration.owner {
            let known = self.ctx.get(ENGINE).is_some_and(|engine| {
                engine.live(owner).is_some() || engine.store.find(owner).is_some()
            });
            if !known {
                return Err(ApiError::new(
                    "agent/session-not-found",
                    format!("session {owner} does not exist"),
                )
                .into());
            }
        }
        self.registry
            .stage(
                JobSpec {
                    kind: declaration.kind,
                    label: declaration.label,
                    owner: declaration.owner,
                    output_limit_bytes: declaration.output_limit_bytes,
                },
                caller.plugin.clone(),
            )
            .map_err(api_error)
    }
}

impl JobsApi for Service {
    fn start(
        &self,
        caller: &Caller,
        declaration: JobDeclaration,
    ) -> BoxStream<'static, anyhow::Result<JobControl>> {
        let Staged {
            id,
            cancels,
            settled,
        } = match self.stage(caller, declaration) {
            Ok(staged) => staged,
            Err(error) => return stream::iter([Err(error)]).boxed(),
        };
        let started = JobControl::Started { id: id.clone() };
        let producing = Producing {
            registry: self.registry.clone(),
            id,
        };
        let controls = stream::unfold(
            (producing, cancels, settled),
            |(producing, mut cancels, mut settled)| async move {
                let reason = tokio::select! {
                    reason = cancels.recv() => reason,
                    // 结束了：流随之结束，插件那边的循环退出
                    _ = settled.wait_for(|settled| *settled) => None,
                }?;
                Some((
                    Ok(JobControl::Cancel { reason }),
                    (producing, cancels, settled),
                ))
            },
        );
        stream::iter([Ok(started)]).chain(controls).boxed()
    }

    fn commit(&self, caller: &Caller, id: String) -> BoxFuture<'static, anyhow::Result<()>> {
        done(self.registry.commit(&id, caller.plugin.as_deref()))
    }

    fn append(
        &self,
        caller: &Caller,
        id: String,
        text: String,
        options: Option<JobAppendOptions>,
    ) -> BoxFuture<'static, anyhow::Result<()>> {
        done(self.registry.append(
            &id,
            caller.plugin.as_deref(),
            text,
            options.unwrap_or_default(),
        ))
    }

    fn update_progress(
        &self,
        caller: &Caller,
        id: String,
        line: String,
    ) -> BoxFuture<'static, anyhow::Result<()>> {
        done(
            self.registry
                .update_progress(&id, caller.plugin.as_deref(), line),
        )
    }

    fn report_spill(
        &self,
        caller: &Caller,
        id: String,
        paths: Vec<Option<String>>,
    ) -> BoxFuture<'static, anyhow::Result<()>> {
        done(
            self.registry
                .report_spill(&id, caller.plugin.as_deref(), paths),
        )
    }

    fn finish(
        &self,
        caller: &Caller,
        id: String,
        outcome: JobOutcome,
    ) -> BoxFuture<'static, anyhow::Result<()>> {
        done(self.registry.finish(&id, caller.plugin.as_deref(), outcome))
    }

    fn list(
        &self,
        _caller: &Caller,
        caller: Option<String>,
    ) -> BoxFuture<'static, anyhow::Result<Vec<JobView>>> {
        done(Ok(self.registry.list(caller.as_deref())))
    }

    fn get(
        &self,
        _caller: &Caller,
        id: String,
        caller: Option<String>,
    ) -> BoxFuture<'static, anyhow::Result<JobView>> {
        done(self.registry.get(&id, caller.as_deref()))
    }

    fn read(
        &self,
        _caller: &Caller,
        id: String,
        caller: Option<String>,
    ) -> BoxFuture<'static, anyhow::Result<JobRead>> {
        done(self.registry.read(&id, caller.as_deref()))
    }

    fn read_at(
        &self,
        _caller: &Caller,
        id: String,
        from: u64,
        caller: Option<String>,
    ) -> BoxFuture<'static, anyhow::Result<JobOutputRead>> {
        done(self.registry.read_at(&id, from, caller.as_deref()))
    }

    fn kill(
        &self,
        _caller: &Caller,
        id: String,
        caller: Option<String>,
        reason: Option<String>,
    ) -> BoxFuture<'static, anyhow::Result<KillOutcome>> {
        done(
            self.registry
                .kill(&id, caller.as_deref(), reason.as_deref()),
        )
    }

    fn wait(
        &self,
        _caller: &Caller,
        id: String,
        timeout_ms: f64,
        caller: Option<String>,
    ) -> BoxFuture<'static, anyhow::Result<JobView>> {
        let registry = self.registry.clone();
        async move {
            registry
                .wait(&id, timeout_ms, caller.as_deref())
                .await
                .map_err(api_error)
        }
        .boxed()
    }

    fn remove(
        &self,
        _caller: &Caller,
        id: String,
        caller: Option<String>,
    ) -> BoxFuture<'static, anyhow::Result<()>> {
        done(self.registry.remove(&id, caller.as_deref()))
    }

    fn events(
        &self,
        _caller: &Caller,
        owner: Option<String>,
    ) -> BoxStream<'static, anyhow::Result<JobEvent>> {
        // 分派时就订阅：插件紧接着发出的 `start` 的事件都收得到
        let (send, receive) = mpsc::unbounded_channel();
        let id = self.registry.subscribe(move |event: &JobEvent| {
            let wanted = match (&owner, event.owner()) {
                (Some(owner), Some(of_job)) => owner == of_job,
                _ => true,
            };
            if wanted {
                let _ = send.send(event.clone());
            }
        });
        let subscription = Subscription {
            registry: self.registry.clone(),
            id,
        };
        stream::unfold(
            (receive, subscription),
            |(mut receive, subscription)| async move {
                let event = receive.recv().await?;
                Some((Ok(event), (receive, subscription)))
            },
        )
        .boxed()
    }
}
