//! 先读后改（0.12 的 `fs-observation-policy`）：按会话记下文件工具确定看到过的每个目标（在，带版本；或确认不在），写入与编辑据此
//! 带上条件，由文件服务在写入的临界区里核对：
//!
//! - 写入：读过的按读到的版本替换（之后被别人改了就拒绝），没读过或确认不在的只许新建（已有的文件不能直接覆盖）。
//! - 编辑：必须读过（`FS_NOT_OBSERVED`），确认不在的报 `FS_NOT_FOUND`，读过的核对读到的版本。
//!
//! 只在内存里：宿主重启后要重新读。不是工具调用发起的改动（没有会话）可以写新文件，但满足不了编辑的条件。0.12 按会话对象
//! 弱引用、会话释放后丢掉，0.12 的顶层会话在宿主运行期间不释放；Rust 宿主空闲时卸下会话（见 crate::engine），记录按会话
//! id 留着、不随卸下丢掉，模型读过的照旧算数。每条只是一个版本号。

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use ftai_ext::{
    FsEditIntentPoint, FsError, FsErrorCode, FsIntent, FsObservation, FsObservedPoint,
    FsWriteIntent, FsWriteIntentPoint,
};
use ftai_framework::{Context, PluginSpec};

/// 会话 id → 目标的 `targetKey` → 最近一次确定的观察。
type Observed = Arc<Mutex<HashMap<String, HashMap<String, FsObservation>>>>;

fn prior(observed: &Observed, intent: &FsIntent) -> (bool, Option<FsObservation>) {
    let Some(session) = intent.execution.as_ref().map(|exec| &exec.agent.id) else {
        return (false, None);
    };
    let prior = observed
        .lock()
        .unwrap()
        .get(session)
        .and_then(|targets| targets.get(&intent.target.target_key))
        .cloned();
    (true, prior)
}

/// 作为一个核心插件注册（0.12 组合里的 fs-observation-policy）。只决定条件，不调用后面的监听者（同 0.12：这个位置只有一个
/// 决定者）。
pub fn plugin() -> PluginSpec {
    PluginSpec::new("fs-observation-policy", |ctx: Context, (): ()| async move {
        let observed: Observed = Arc::default();
        let state = observed.clone();
        ctx.on_waterfall::<FsWriteIntentPoint, _, _>(move |intent, _next| {
            let decision = match prior(&state, &intent).1 {
                Some(FsObservation::Present { version }) => {
                    FsWriteIntent::ReplaceIfVersion { version }
                }
                _ => FsWriteIntent::CreateIfAbsent,
            };
            async move { Ok(Some(decision)) }
        });
        let state = observed.clone();
        ctx.on_waterfall::<FsEditIntentPoint, _, _>(move |intent, _next| {
            let display = &intent.target.display_path;
            let decision = match prior(&state, &intent) {
                (_, Some(FsObservation::Present { version })) => Ok(Some(version)),
                (true, Some(FsObservation::Absent)) => Err(FsError::new(
                    FsErrorCode::NotFound,
                    format!("cannot edit \"{display}\": not found"),
                )),
                _ => Err(FsError::new(
                    FsErrorCode::NotObserved,
                    format!("edit requires reading \"{display}\" first"),
                )),
            };
            async move { decision }
        });
        ctx.on::<FsObservedPoint, _, _>(move |seen| {
            if let Some(exec) = &seen.execution {
                observed
                    .lock()
                    .unwrap()
                    .entry(exec.agent.id.clone())
                    .or_default()
                    .insert(seen.target.target_key.clone(), seen.observation);
            }
            async {}
        });
        Ok(())
    })
}
