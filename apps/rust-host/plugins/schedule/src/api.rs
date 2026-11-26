//! 给 TS 插件的已安排任务（服务 `schedule`，0.12 的 `ctx.schedule`）：与宿主协议 `ftaiSchedule.*` 同一条路径，只开放 0.12 有的方法。
//! 请求与结果按 JSON 过扩展点表（表所在的 crate 不依赖本插件），形状是 [`types`](crate::types) 里的类型，SDK 的类型由它们生成。
//! 与界面的差别同 0.12 的服务：`create` 输入不对时报错，不是把错误放进结果。

use std::sync::{Arc, Weak};

use anyhow::Context as _;
use ftai_ext::{ApiError, Caller, SCHEDULE_API, ScheduleApi};
use ftai_framework::Context;
use futures::FutureExt;
use futures::future::BoxFuture;
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::Value;

use crate::service::{Failure, Schedule};
use crate::types::{
    ScheduleCreateRequest, ScheduleDeliveryHistoryRequest, ScheduleTaskRequest,
    ScheduleUpdateRequest,
};

/// 只持有服务的弱引用（同宿主协议的方法）：插件停用之后还在路上的调用报 stopping。
struct Service(Weak<Schedule>);

pub(crate) fn provide(ctx: &Context, schedule: &Arc<Schedule>) -> anyhow::Result<()> {
    ctx.provide(
        SCHEDULE_API,
        Arc::new(Service(Arc::downgrade(schedule))) as Arc<dyn ScheduleApi>,
    )?;
    Ok(())
}

/// 输入不合规的错误码同 0.12 的 `ScheduleInputError`。
fn api_error(failure: Failure) -> anyhow::Error {
    match failure {
        Failure::Input { code, message } => ApiError::new(code, message).into(),
        Failure::Stopping => stopping(),
        Failure::Internal(error) => error,
    }
}

fn stopping() -> anyhow::Error {
    ApiError::new("schedule/stopping", "the schedule service is stopping").into()
}

fn decode<T: DeserializeOwned>(request: Value) -> anyhow::Result<T> {
    serde_json::from_value(request)
        .map_err(|error| ApiError::new("invalid_params", error.to_string()).into())
}

fn encode<T: Serialize>(value: T) -> anyhow::Result<Value> {
    serde_json::to_value(value).context("the schedule result does not serialize")
}

impl Service {
    fn with<T, F, Fut>(&self, run: F) -> BoxFuture<'static, anyhow::Result<Value>>
    where
        T: Serialize,
        F: FnOnce(Arc<Schedule>) -> Fut + Send + 'static,
        Fut: Future<Output = anyhow::Result<T>> + Send + 'static,
    {
        let schedule = self.0.upgrade();
        async move {
            let schedule = schedule.ok_or_else(stopping)?;
            encode(run(schedule).await?)
        }
        .boxed()
    }
}

impl ScheduleApi for Service {
    fn create(
        &self,
        _caller: &Caller,
        session_id: String,
        request: Value,
    ) -> BoxFuture<'static, anyhow::Result<Value>> {
        self.with(move |schedule| async move {
            // 先按类型核对形状，再写回 JSON 交给与模型工具共用的校验（同界面的 `create_task`）
            let request: ScheduleCreateRequest = decode(request)?;
            let selectors = encode(&request)?;
            schedule
                .create(&session_id, &selectors)
                .await
                .map_err(api_error)
        })
    }

    fn list(
        &self,
        _caller: &Caller,
        session_id: String,
    ) -> BoxFuture<'static, anyhow::Result<Value>> {
        self.with(move |schedule| async move { schedule.list(&session_id).map_err(api_error) })
    }

    fn catalog(&self, _caller: &Caller) -> BoxFuture<'static, anyhow::Result<Value>> {
        self.with(|schedule| async move { schedule.catalog().map_err(api_error) })
    }

    fn history(
        &self,
        _caller: &Caller,
        request: Value,
    ) -> BoxFuture<'static, anyhow::Result<Value>> {
        self.with(move |schedule| async move {
            let request: ScheduleDeliveryHistoryRequest = decode(request)?;
            schedule
                .history(
                    &request.session_id,
                    &request.id,
                    &Value::from(request.limit),
                    request.before.as_deref(),
                )
                .map_err(api_error)
        })
    }

    fn delete(
        &self,
        _caller: &Caller,
        request: Value,
    ) -> BoxFuture<'static, anyhow::Result<Value>> {
        self.with(move |schedule| async move {
            let request: ScheduleTaskRequest = decode(request)?;
            schedule
                .delete(&request.session_id, &request.id)
                .await
                .map_err(api_error)
        })
    }

    fn update(
        &self,
        _caller: &Caller,
        request: Value,
    ) -> BoxFuture<'static, anyhow::Result<Value>> {
        self.with(move |schedule| async move {
            let request: ScheduleUpdateRequest = decode(request)?;
            schedule.update_task(&request).await.map_err(api_error)
        })
    }
}
