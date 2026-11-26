//! 导入报告（完成后给出各类计数、失败项及原因、不支持而未导入的项），同 0.12 的 `ReportBuilder`：一轮里每一项的结果逐项累积。
//! 计数在进度里；这里只留界面要逐条列出的——没导入的（跳过、失败）与导入了但带说明的，以及会话里只作为旧内容记录留下的总条数。
//! 跳过与失败的每一轮都重新判断，所以报告反映的是这一轮看到的旧数据。

use indexmap::IndexMap;

use crate::ledger::UnitRecord;
use crate::types::{ImportReport, ImportReportItem, ImportStatus, UnitStatus};

#[derive(Debug, Clone, Default)]
pub struct ReportBuilder {
    items: Vec<ImportReportItem>,
    legacy: IndexMap<String, u64>,
}

impl ReportBuilder {
    /// 记下一项这一轮的结果（执行器的 `on_result`）：这一轮的结果，或以前几轮已完成时台账里的记录。
    pub fn add(&mut self, kind: &str, key: &str, label: Option<&str>, record: &UnitRecord) {
        for (legacy_kind, count) in record.legacy.iter().flatten() {
            *self.legacy.entry(legacy_kind.clone()).or_default() += count;
        }
        let notes = record.notes.clone().filter(|notes| !notes.is_empty());
        if record.status == UnitStatus::Done && notes.is_none() {
            return;
        }
        self.items.push(ImportReportItem {
            kind: kind.to_owned(),
            key: key.to_owned(),
            label: label.map(str::to_owned),
            status: record.status,
            reason: record.reason.clone(),
            error: record.error.clone(),
            notes,
        });
    }

    pub fn report(&self, status: ImportStatus) -> ImportReport {
        ImportReport {
            status,
            items: self.items.clone(),
            legacy: self.legacy.clone(),
        }
    }
}
