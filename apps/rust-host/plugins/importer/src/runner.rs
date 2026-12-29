//! 导入执行器（同 0.12 的 `runImport`）：按类别的先后逐项导入，结果记进台账。
//!
//! - 已完成（done）的项不再执行，除非单元显式要求补跑旧导入器版本的完成记录。按规则不导入（skipped）与失败（failed）的
//!   每一轮都重新判断，除非单元说明了某个跳过的原因就是结论（[`ImportUnit::with_final_skip`]）：规则判断很快，失败也可能只是暂时的（文件被占用）。重复运行因此不重做已完成的项，又能捡起用户回退
//!   旧版期间新增的数据。
//! - 单元执行完才记台账。进程可能恰好在两者之间退出，重跑时同一单元会再执行一次，所以单元必须可重入：新目标的标识由旧数据
//!   确定性地算出，执行前先看目标是否已经存在，存在就核对或续写，不重复建。
//! - 一项失败只记下，其余照跑；一类的旧数据整体读不了时这一类记为失败，后面的类别照跑。
//! - 中止（插件停用、宿主退出）时停在当前项：这一项不记结果，下次启动重做。
//! - 台账写不进去时这一轮停下（返回错误），下次启动重来。

use std::sync::Arc;

use futures::future::BoxFuture;
use indexmap::IndexMap;
use tokio_util::sync::CancellationToken;

use crate::errors::ImportError;
use crate::ledger::{Ledger, UnitRecord};
use crate::types::{ImportFailure, ImportState, ImportStatus, ImportStepProgress, UnitStatus};

/// 一项产生的旧 id 到新 id 的对应。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IdMapping {
    /// id 的类别（如 `session`）。
    pub kind: String,
    pub old_id: String,
    pub new_id: String,
}

/// 单元的结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum UnitOutcome {
    /// 导入完成：`ids` 是这一项产生的 id 对应，`legacy` 是新版没有对应显示、只作为旧内容记录留下的条数（按种类），
    /// `notes` 是没能照原样带过来的部分（原因码），都计入导入报告。
    Done {
        ids: Vec<IdMapping>,
        legacy: Option<IndexMap<String, u64>>,
        notes: Vec<String>,
    },
    /// 按规则不导入；`reason` 是原因码，计入报告。
    Skipped { reason: String },
}

impl UnitOutcome {
    pub fn done() -> UnitOutcome {
        UnitOutcome::Done {
            ids: Vec::new(),
            legacy: None,
            notes: Vec::new(),
        }
    }

    pub fn skipped(reason: impl Into<String>) -> UnitOutcome {
        UnitOutcome::Skipped {
            reason: reason.into(),
        }
    }
}

pub type UnitRun = Box<
    dyn FnOnce(CancellationToken) -> BoxFuture<'static, Result<UnitOutcome, ImportError>> + Send,
>;

/// 一个导入单元：一个会话、一项配置、一条凭据。
pub struct ImportUnit {
    /// 旧数据里认出这一项的键（如旧会话 id）；同一类别里唯一。
    pub key: String,
    /// 低于此导入器版本的完成记录需补跑；只用于修复旧版本误记完成的单元，其他完成项仍跳过。
    pub minimum_importer_version: u64,
    /// 上次因为这个原因跳过的不再判断：新版里已经有了用户自己的，之后用户删掉它，旧的也不能补回来。
    pub final_skip: Option<&'static str>,
    /// 报告里给人看的名字（会话标题、项目名等）；键本身就能看懂的不给。不记进台账，每一轮从旧数据重新取。
    pub label: Option<String>,
    /// 执行导入。预期的失败返回 [`ImportError`]；必须可重入（见文件头）。中止时尽快停下。
    pub run: UnitRun,
}

impl ImportUnit {
    pub fn new<F, Fut>(key: impl Into<String>, run: F) -> ImportUnit
    where
        F: FnOnce(CancellationToken) -> Fut + Send + 'static,
        Fut: Future<Output = Result<UnitOutcome, ImportError>> + Send + 'static,
    {
        ImportUnit {
            key: key.into(),
            minimum_importer_version: 0,
            final_skip: None,
            label: None,
            run: Box::new(move |signal| Box::pin(run(signal))),
        }
    }

    pub fn with_label(mut self, label: impl Into<String>) -> ImportUnit {
        self.label = Some(label.into());
        self
    }

    pub fn with_minimum_importer_version(mut self, version: u64) -> ImportUnit {
        self.minimum_importer_version = version;
        self
    }

    pub fn with_final_skip(mut self, reason: &'static str) -> ImportUnit {
        self.final_skip = Some(reason);
        self
    }

    /// 以前的结果就是结论，不必再执行。
    fn settled_by(&self, previous: &UnitRecord) -> bool {
        match previous.status {
            UnitStatus::Done => previous.importer >= self.minimum_importer_version,
            UnitStatus::Skipped => {
                self.final_skip.is_some() && previous.reason.as_deref() == self.final_skip
            }
            UnitStatus::Failed => false,
        }
    }
}

/// 这一类单元在台账里的记录（按键）：全都导完时，只有导入才用得到的大块旧数据可以不读。
#[derive(Clone)]
pub struct Recorded {
    ledger: Arc<Ledger>,
    kind: String,
}

impl Recorded {
    pub fn get(&self, key: &str) -> Option<UnitRecord> {
        // 读不出的记录当作没有：只影响要不要读大块旧数据，执行时会再按台账判断
        self.ledger.unit(&self.kind, key).ok().flatten()
    }
}

pub type Discover = Box<
    dyn Fn(CancellationToken, Recorded) -> BoxFuture<'static, Result<Vec<ImportUnit>, ImportError>>
        + Send
        + Sync,
>;

/// 一类数据。
pub struct ImportStep {
    /// 类别，台账记录名的一部分：只用小写字母、数字与连字符。
    pub kind: String,
    /// 列出这一类要导入的单元，按执行顺序（如会话按最近更新倒序，常用的先可用）。旧数据里没有这一类时为空列表；有却读不了时
    /// 返回错误，整类记为失败。
    pub discover: Discover,
}

impl ImportStep {
    pub fn new<F, Fut>(kind: impl Into<String>, discover: F) -> ImportStep
    where
        F: Fn(CancellationToken, Recorded) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<Vec<ImportUnit>, ImportError>> + Send + 'static,
    {
        ImportStep {
            kind: kind.into(),
            discover: Box::new(move |signal, recorded| Box::pin(discover(signal, recorded))),
        }
    }
}

/// 一轮的回调与参数。
pub struct RunOptions<'a> {
    /// 导入器版本，记进台账。
    pub importer: u64,
    pub signal: CancellationToken,
    /// 每完成一项（或一类开始、结束）后的进度。
    pub on_progress: &'a mut (dyn FnMut(ImportStatus) + Send),
    /// 失败的一项（`key` 为 None 时是整类读不了），供记日志。
    pub on_failure: &'a mut (dyn FnMut(&str, Option<&str>, &ImportFailure) + Send),
    /// 每一项这一轮的结果，以前几轮已有结论、这一轮没再执行的给台账里的记录；供导入报告。
    pub on_result: &'a mut (dyn FnMut(&str, &str, Option<&str>, &UnitRecord) + Send),
    pub now: &'a (dyn Fn() -> u64 + Send + Sync),
}

fn snapshot(state: ImportState, progress: &[ImportStepProgress]) -> ImportStatus {
    ImportStatus {
        state,
        steps: progress.to_vec(),
    }
}

/// 跑一轮导入，返回这一轮结束时的进度：跑完为 `finished`，中止为 `stopped`。台账写不进去时返回错误。
pub async fn run_import(
    steps: &[ImportStep],
    ledger: &Arc<Ledger>,
    options: RunOptions<'_>,
) -> anyhow::Result<ImportStatus> {
    let RunOptions {
        importer,
        signal,
        on_progress,
        on_failure,
        on_result,
        now,
    } = options;
    let mut progress: Vec<ImportStepProgress> = Vec::new();

    for step in steps {
        if signal.is_cancelled() {
            return Ok(snapshot(ImportState::Stopped, &progress));
        }
        progress.push(ImportStepProgress::new(&step.kind));
        let current = progress.len() - 1;
        on_progress(snapshot(ImportState::Running, &progress));

        let recorded = Recorded {
            ledger: ledger.clone(),
            kind: step.kind.clone(),
        };
        let units = match (step.discover)(signal.clone(), recorded).await {
            Ok(units) => units,
            Err(_) if signal.is_cancelled() => {
                return Ok(snapshot(ImportState::Stopped, &progress));
            }
            Err(error) => {
                let failure = error.failure();
                on_failure(&step.kind, None, &failure);
                progress[current].error = Some(failure);
                on_progress(snapshot(ImportState::Running, &progress));
                continue;
            }
        };
        progress[current].total = units.len() as u64;
        on_progress(snapshot(ImportState::Running, &progress));

        for unit in units {
            if signal.is_cancelled() {
                return Ok(snapshot(ImportState::Stopped, &progress));
            }
            if let Some(previous) = ledger.unit(&step.kind, &unit.key)?
                && unit.settled_by(&previous)
            {
                match previous.status {
                    UnitStatus::Done => progress[current].done += 1,
                    _ => progress[current].skipped += 1,
                }
                on_result(&step.kind, &unit.key, unit.label.as_deref(), &previous);
                continue;
            }
            let ImportUnit {
                key, label, run, ..
            } = unit;
            let outcome = run(signal.clone()).await;
            // 记完成之前的 id 对应与记录写不进去（如同一个旧 id 算出了不同的新 id）时，这一项记为失败（同 0.12）
            let settled = match outcome {
                Ok(UnitOutcome::Done { ids, legacy, notes }) => {
                    let record = UnitRecord {
                        kind: step.kind.clone(),
                        key: key.clone(),
                        status: UnitStatus::Done,
                        importer,
                        at: now(),
                        reason: None,
                        error: None,
                        legacy,
                        notes: (!notes.is_empty()).then_some(notes),
                    };
                    // 先记 id 对应再记完成：两者之间退出时，重跑会算出同样的对应
                    let written = ids
                        .iter()
                        .try_for_each(|id| ledger.map_id(&id.kind, &id.old_id, &id.new_id))
                        .and_then(|()| ledger.record(&record));
                    written.map(|()| record).map_err(ImportError::unexpected)
                }
                Ok(UnitOutcome::Skipped { reason }) => {
                    let record = UnitRecord {
                        kind: step.kind.clone(),
                        key: key.clone(),
                        status: UnitStatus::Skipped,
                        importer,
                        at: now(),
                        reason: Some(reason),
                        error: None,
                        legacy: None,
                        notes: None,
                    };
                    ledger
                        .record(&record)
                        .map(|()| record)
                        .map_err(ImportError::unexpected)
                }
                Err(error) => Err(error),
            };
            match settled {
                Ok(record) => {
                    match record.status {
                        UnitStatus::Done => {
                            progress[current].done += 1;
                            progress[current].imported += 1;
                        }
                        _ => progress[current].skipped += 1,
                    }
                    on_result(&step.kind, &key, label.as_deref(), &record);
                }
                Err(_) if signal.is_cancelled() => {
                    return Ok(snapshot(ImportState::Stopped, &progress));
                }
                Err(error) => {
                    let failure = error.failure();
                    let record = UnitRecord {
                        kind: step.kind.clone(),
                        key: key.clone(),
                        status: UnitStatus::Failed,
                        importer,
                        at: now(),
                        reason: None,
                        error: Some(failure.clone()),
                        legacy: None,
                        notes: None,
                    };
                    ledger.record(&record)?;
                    progress[current].failed += 1;
                    on_failure(&step.kind, Some(&key), &failure);
                    on_result(&step.kind, &key, label.as_deref(), &record);
                }
            }
            on_progress(snapshot(ImportState::Running, &progress));
        }
        on_progress(snapshot(ImportState::Running, &progress));
    }
    Ok(snapshot(ImportState::Finished, &progress))
}
