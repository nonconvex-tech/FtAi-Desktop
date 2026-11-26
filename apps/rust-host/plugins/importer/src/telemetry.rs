//! 导入结果埋点（灰度时监控导入），同 0.12 的 `telemetry.ts`：第一轮跑完的导入汇总上报一次，事件 [`IMPORT_SUMMARY_EVENT`]。
//!
//! - 只报第一轮跑完的那一轮：之后每次启动的复查大多没有新数据，报了只是噪声。汇总在第一轮跑完时就存下、之后不改，因为用户
//!   登录后点「重试」会改写跳过的原因（如「没读到旧令牌」变成「已登录」）。
//! - 埋点要登录身份（ftai-account 未登录时丢弃）。没登录时汇总先存着，之后哪一轮跑完时已登录就补报（下次启动或点「重试」）；
//!   一直不登录的用户不报。
//! - 只报数量、原因码与错误码，不报旧数据的键与名字（会话 id、标题、项目路径）。
//! - 存在自己的存储域里（`storages/ftai_import_telemetry.json`，与 0.12 同一个文件），不动导入台账：台账升版本后，回退到旧版本
//!   的应用就打不开它了。

use std::path::Path;
use std::sync::Arc;

use ftai_storage::{Domain, DomainSpec};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::targets::Account;
use crate::types::{ImportReport, UnitStatus};

pub const IMPORT_SUMMARY_EVENT: &str = "desktop.import.summary";

const DOMAIN: DomainSpec = DomainSpec {
    name: "ftai_import_telemetry",
    version: 1,
    tables: &[],
};

/// 埋点属性：只有标量。
pub type ImportSummary = Map<String, Value>;

/// 存下的状态，键与 0.12 的相同。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Saved {
    /// 第一轮跑完时的汇总；还没有跑完过一轮时为 None。
    first_round: Option<ImportSummary>,
    reported: bool,
}

/// 一轮的汇总：每类的计数（`<类别>.total` 等），整类读不了时的错误码（`<类别>.unreadable`），跳过按原因、失败按错误码计数
/// （`skipped.<类别>.<原因>`、`failed.<类别>.<错误码>`）。
pub fn summarize_round(report: &ImportReport, importer: u64, duration_ms: u64) -> ImportSummary {
    let mut summary = Map::new();
    summary.insert("importer".into(), json!(importer));
    summary.insert("duration_ms".into(), json!(duration_ms));
    for step in &report.status.steps {
        let kind = &step.kind;
        summary.insert(format!("{kind}.total"), json!(step.total));
        summary.insert(format!("{kind}.done"), json!(step.done));
        summary.insert(format!("{kind}.imported"), json!(step.imported));
        summary.insert(format!("{kind}.skipped"), json!(step.skipped));
        summary.insert(format!("{kind}.failed"), json!(step.failed));
        if let Some(error) = &step.error {
            summary.insert(format!("{kind}.unreadable"), json!(error.code));
        }
    }
    for item in &report.items {
        let key = match item.status {
            UnitStatus::Skipped => format!(
                "skipped.{}.{}",
                item.kind,
                item.reason.as_deref().unwrap_or("unknown")
            ),
            UnitStatus::Failed => format!(
                "failed.{}.{}",
                item.kind,
                item.error
                    .as_ref()
                    .map_or("unexpected", |error| error.code.as_str())
            ),
            UnitStatus::Done => continue,
        };
        let count = summary.get(&key).and_then(Value::as_u64).unwrap_or(0);
        summary.insert(key, json!(count + 1));
    }
    summary
}

pub struct ImportTelemetry {
    domain: Domain<Saved>,
    account: Arc<dyn Account>,
    /// 各轮的收尾排队执行：界面看到「跑完」时这一轮的收尾可能还在等登录恢复，用户随即点「重试」的话，下一轮的收尾不能在它
    /// 之前读到「还没存、还没报」，否则会存下第二轮的汇总或报两次。
    queue: tokio::sync::Mutex<()>,
}

impl ImportTelemetry {
    /// 打开存储域（`storages` 是宿主的存储目录）。
    pub fn open(storages: &Path, account: Arc<dyn Account>) -> anyhow::Result<ImportTelemetry> {
        Ok(ImportTelemetry {
            domain: Domain::open(storages, DOMAIN, Saved::default())?,
            account,
            queue: tokio::sync::Mutex::new(()),
        })
    }

    /// 一轮跑完：第一轮的汇总存下；还没报过、且已登录时报出去。埋点即发即忘，送没送到不再追究。`summary` 只在第一轮时取。
    pub async fn round_finished(
        &self,
        summary: impl FnOnce() -> ImportSummary,
    ) -> anyhow::Result<()> {
        let _turn = self.queue.lock().await;
        let saved = self.domain.global()?;
        if saved.reported {
            return Ok(());
        }
        let first_round = match saved.first_round {
            Some(first_round) => first_round,
            None => {
                let first_round = summary();
                self.domain.set_global(&Saved {
                    first_round: Some(first_round.clone()),
                    reported: false,
                })?;
                first_round
            }
        };
        self.account.restored().await;
        if self.account.current_user_id().is_none() {
            return Ok(());
        }
        self.account
            .track(IMPORT_SUMMARY_EVENT, first_round.clone());
        self.domain.set_global(&Saved {
            first_round: Some(first_round),
            reported: true,
        })
    }
}
