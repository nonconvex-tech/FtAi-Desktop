//! 导入台账（`$FTAI_HOST_HOME/storages/ftai_import/`），与 0.12 的台账同一个存储域、同一种记录：每个导入单元的结果，以及旧 id 到新 id 的
//! 对应。0.12 导过的项这里照台账跳过，这里导的装回 0.12 也认。
//!
//! - 按记录存（每条记录一个文件，[`ftai_storage::records`]）：会话多的用户每记一条也只写一个小文件。
//! - 记录的文件名只能用 `[a-zA-Z0-9_-]`，旧数据的键（会话 id、路径、提供方名称）什么字符都可能有，所以文件名取「类别-键的摘要」，
//!   原键存在记录里。摘要用小写十六进制，大小写不敏感的文件系统上也不会撞名。
//! - id 对应永久保留：定时任务、远程控制等引用旧 id 的数据靠它改写，将来恢复 AIQA、ACN 时也靠它接回已导入的会话。
//! - 改记录形状时要升版本并把旧版本列进兼容版本：版本不认的记录读作没有，台账一丢就会重新导入、导出重复的会话。

use std::path::Path;

use ftai_storage::records::{RecordDomain, RecordDomainSpec};
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::types::{ImportFailure, UnitStatus};

/// 同 0.12：2 给单元记录加了 `legacy`，3 加了 `notes`。
const LEDGER: RecordDomainSpec = RecordDomainSpec {
    name: "ftai_import",
    version: 3,
    compatible_versions: &[1, 2],
    tables: &["units", "ids"],
};

/// 一个单元的结果。键的顺序同 0.12 写出的记录。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UnitRecord {
    pub kind: String,
    /// 旧数据里认出这一项的键（如旧会话 id）。
    pub key: String,
    pub status: UnitStatus,
    /// 写这条记录的导入器版本。
    pub importer: u64,
    /// 毫秒时间戳：结果最近一次变化的时间。
    pub at: u64,
    /// `skipped` 的原因码（如 `remote-project`）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    /// `failed` 的原因。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<ImportFailure>,
    /// `done` 的项里只作为旧内容记录留下的条数（按种类），计入导入报告。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub legacy: Option<IndexMap<String, u64>>,
    /// `done` 的项里没能照原样带过来的部分（原因码），计入导入报告。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notes: Option<Vec<String>>,
}

impl UnitRecord {
    /// 与另一条结果相同（不计时间）：相同时不再写，重复运行因此不改动台账。旧内容条数不计顺序，同 0.12。
    fn same_result(&self, other: &UnitRecord) -> bool {
        let counts = |record: &UnitRecord| {
            record
                .legacy
                .as_ref()
                .map(|legacy| {
                    legacy
                        .iter()
                        .map(|(kind, count)| (kind.clone(), *count))
                        .collect()
                })
                .unwrap_or_else(std::collections::BTreeMap::new)
        };
        self.status == other.status
            && self.importer == other.importer
            && self.reason == other.reason
            && self.error == other.error
            && counts(self) == counts(other)
            && self.notes.as_deref().unwrap_or_default()
                == other.notes.as_deref().unwrap_or_default()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct IdRecord {
    kind: String,
    old_id: String,
    new_id: String,
}

/// 记录的文件名：类别加原键的摘要（截取 128 位，同一类别里撞名的概率可以不计）。类别只用小写字母、数字与连字符：
/// 它是文件名的一部分，不合规是导入器的编程错误。
pub fn record_key(kind: &str, key: &str) -> String {
    let mut chars = kind.chars();
    assert!(
        chars.next().is_some_and(|first| first.is_ascii_lowercase())
            && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-'),
        "import kind \"{kind}\" must match /^[a-z][a-z0-9-]*$/"
    );
    let digest = Sha256::digest(key.as_bytes());
    let hex: String = digest[..16]
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    format!("{kind}-{hex}")
}

pub struct Ledger {
    domain: RecordDomain,
}

impl Ledger {
    /// 打开 `storages/ftai_import/`。
    pub fn open(storages: &Path) -> anyhow::Result<Ledger> {
        Ok(Ledger {
            domain: RecordDomain::open(storages, LEDGER)?,
        })
    }

    /// 一个单元上次的结果。
    pub fn unit(&self, kind: &str, key: &str) -> anyhow::Result<Option<UnitRecord>> {
        self.domain.record("units", &record_key(kind, key))
    }

    /// 记下一个单元的结果。与上次相同（不计时间）时不写。
    pub fn record(&self, record: &UnitRecord) -> anyhow::Result<()> {
        let key = record_key(&record.kind, &record.key);
        if let Some(previous) = self.domain.record::<UnitRecord>("units", &key)?
            && previous.same_result(record)
        {
            return Ok(());
        }
        self.domain.put("units", &key, record)
    }

    /// 旧 id 对应的新 id。
    pub fn new_id(&self, kind: &str, old_id: &str) -> anyhow::Result<Option<String>> {
        Ok(self
            .domain
            .record::<IdRecord>("ids", &record_key(kind, old_id))?
            .map(|record| record.new_id))
    }

    /// 记下旧 id 到新 id 的对应。已有相同的对应时不写；已有不同的对应时报错：新 id 由旧数据确定性地算出，同一个旧 id
    /// 算出两个新 id 说明单元有错，覆盖会让已经引用旧对应的数据失去着落。
    pub fn map_id(&self, kind: &str, old_id: &str, new_id: &str) -> anyhow::Result<()> {
        let key = record_key(kind, old_id);
        match self.domain.record::<IdRecord>("ids", &key)? {
            Some(previous) if previous.new_id == new_id => Ok(()),
            Some(previous) => anyhow::bail!(
                "{kind} \"{old_id}\" is already mapped to \"{}\", not \"{new_id}\"",
                previous.new_id
            ),
            None => self.domain.put(
                "ids",
                &key,
                &IdRecord {
                    kind: kind.to_owned(),
                    old_id: old_id.to_owned(),
                    new_id: new_id.to_owned(),
                },
            ),
        }
    }
}
