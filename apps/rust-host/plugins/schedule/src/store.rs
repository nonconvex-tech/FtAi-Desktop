//! 任务存储（0.12 的 storage.ts 与 delivery-history.ts）：存储域 `schedule` v1、表 `tasks`，文件是
//! `$FTAI_HOST_HOME/storages/schedule.json`，与 0.12 同一个。
//!
//! - 一行是一个任务：绑定的会话、记录、状态（`active`、`paused`、`inactive`，没有时是 `active`）、最后一次投递与发送记录。
//! - 解码是严格的：多出的键、坏掉的记录、发送记录里重复的消息 id、最后一次投递与发送记录的最后一条不一致，都让整个域
//!   打不开（同 0.12，服务不起）；表里的键与记录 id 不一致同样打不开。
//! - 发送记录只在追加时按天数窗口与条数上限裁剪（两者取更严的），读的时候不裁。

use ftai_storage::{Domain, DomainSpec};
use parking_lot::Mutex;
use serde::Serialize;
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use ts_rs::TS;

use crate::rules::{RunOptions, ScheduleRecord, js_trim};
use crate::time::{DAY_MS, parse_canonical_instant};
use crate::types::{ScheduleCatalogEntry, ScheduleDeliveryHistoryPage};

pub const DOMAIN: DomainSpec = DomainSpec {
    name: "schedule",
    version: 1,
    tables: &["tasks"],
};
const TASKS: &str = "tasks";

/// 任务的状态：`active` 按时投递，`paused` 由用户暂停（不投递、不参与定时），`inactive` 已经结束（一次性任务投递之后，
/// 或重复任务没有可表示的下一次）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(rename = "ScheduleTaskStatus")]
pub enum Status {
    Active,
    Paused,
    Inactive,
}

impl Status {
    pub fn as_str(self) -> &'static str {
        match self {
            Status::Active => "active",
            Status::Paused => "paused",
            Status::Inactive => "inactive",
        }
    }
}

/// 一次投递的回执：投的是哪一次、什么时候投进会话、消息 id（同一批一起到期的重复任务共用一条消息）。
// 宿主协议上的形状由 serde 产出，存储文件用 `to_json`，两者相同。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename = "ScheduleDeliveryReceipt")]
pub struct Receipt {
    pub scheduled_at: String,
    pub delivered_at: String,
    pub message_id: String,
    /// 只有另开会话的投递才有；否则投进主会话。
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub session_id: Option<String>,
}

impl Receipt {
    fn to_json(&self) -> Map<String, Value> {
        let mut object = Map::new();
        object.insert("scheduledAt".into(), self.scheduled_at.clone().into());
        object.insert("deliveredAt".into(), self.delivered_at.clone().into());
        object.insert("messageId".into(), self.message_id.clone().into());
        if let Some(id) = &self.session_id {
            object.insert("sessionId".into(), id.clone().into());
        }
        object
    }
}

/// 发送记录里的一条：回执加上当时发出的指令（旧数据只记了回执，没有指令）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[ts(rename = "ScheduleDeliveryRecord")]
pub struct Delivery {
    #[serde(flatten)]
    pub receipt: Receipt,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub prompt: Option<String>,
}

impl Delivery {
    fn to_json(&self) -> Map<String, Value> {
        let mut object = self.receipt.to_json();
        if let Some(prompt) = &self.prompt {
            object.insert("prompt".into(), prompt.clone().into());
        }
        object
    }
}

/// 保留下来的发送记录（从旧到新）。
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct DeliveryHistory {
    pub records: Vec<Delivery>,
    /// 更早的记录看不到了（旧数据只有最后一次，或者被裁掉过）。
    pub earlier_unavailable: bool,
    /// 被裁掉过（0.12 后加的字段，旧数据里没有）。
    pub earlier_pruned: Option<bool>,
}

/// 存下的一个任务。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Task {
    pub session_id: String,
    pub record: ScheduleRecord,
    pub status: Status,
    pub last_delivery: Option<Receipt>,
    pub delivery_history: Option<DeliveryHistory>,
}

/// 发送记录的保留：天数窗口（从追加的这次投递往回算）与每个任务的条数上限（留最新的）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[ts(rename = "DeliveryRetentionBounds")]
pub struct Retention {
    pub days: i64,
    pub records: usize,
}

impl Task {
    /// 发送记录里另开了运行会话的回执。
    fn run_receipts(&self) -> impl Iterator<Item = &Receipt> {
        self.delivery_history
            .iter()
            .flat_map(|history| &history.records)
            .map(|entry| &entry.receipt)
            .filter(|receipt| receipt.session_id.is_some())
    }

    /// 这个会话是不是某次运行另开的聊天。
    pub(crate) fn ran_in(&self, session_id: &str) -> bool {
        self.run_receipts()
            .any(|receipt| receipt.session_id.as_deref() == Some(session_id))
    }

    pub(crate) fn has_run(&self, session_id: &str, message_id: &str) -> bool {
        self.run_receipts().any(|receipt| {
            receipt.session_id.as_deref() == Some(session_id) && receipt.message_id == message_id
        })
    }

    pub fn new(session_id: &str, record: ScheduleRecord) -> Task {
        Task {
            session_id: session_id.to_owned(),
            record,
            status: Status::Active,
            last_delivery: None,
            delivery_history: Some(DeliveryHistory::default()),
        }
    }

    pub fn to_json(&self) -> Value {
        let mut object = Map::new();
        object.insert("sessionId".into(), self.session_id.clone().into());
        object.insert("record".into(), Value::Object(self.record.timing_json()));
        object.insert("status".into(), self.status.as_str().into());
        if let Some(receipt) = &self.last_delivery {
            object.insert("lastDelivery".into(), Value::Object(receipt.to_json()));
        }
        if let Some(history) = &self.delivery_history {
            let mut value = Map::new();
            value.insert(
                "records".into(),
                history
                    .records
                    .iter()
                    .map(|delivery| Value::Object(delivery.to_json()))
                    .collect(),
            );
            value.insert(
                "earlierRecordsUnavailable".into(),
                history.earlier_unavailable.into(),
            );
            if let Some(pruned) = history.earlier_pruned {
                value.insert("earlierRecordsPruned".into(), pruned.into());
            }
            object.insert("deliveryHistory".into(), Value::Object(value));
        }
        self.record.run.write(&mut object);
        Value::Object(object)
    }

    /// 界面的目录里的一项：记录加上会话、状态与最后一次投递。
    pub fn catalog_entry(&self) -> ScheduleCatalogEntry {
        ScheduleCatalogEntry {
            record: self.record.clone(),
            session_id: self.session_id.clone(),
            status: self.status,
            last_delivery: self.last_delivery.clone(),
        }
    }

    pub fn decode(value: &Value) -> anyhow::Result<Task> {
        let object = value
            .as_object()
            .ok_or_else(|| anyhow::anyhow!("task must be an object"))?;
        only_keys(
            object,
            &[
                "sessionId",
                "record",
                "status",
                "lastDelivery",
                "deliveryHistory",
                "newChatPerRun",
                "archiveSuccessfulRuns",
            ],
        )?;
        let session_id = object
            .get("sessionId")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())
            .ok_or_else(|| anyhow::anyhow!("sessionId must be a non-empty string"))?;
        let mut record =
            ScheduleRecord::decode_timing(object.get("record").unwrap_or(&Value::Null))?;
        record.run = RunOptions::decode(object)?;
        let status = match object.get("status") {
            None => Status::Active,
            Some(status) => match status.as_str() {
                Some("active") => Status::Active,
                Some("paused") => Status::Paused,
                Some("inactive") => Status::Inactive,
                _ => anyhow::bail!("status must be active, paused, or inactive"),
            },
        };
        let last_delivery = object.get("lastDelivery").map(decode_receipt).transpose()?;
        let delivery_history = object
            .get("deliveryHistory")
            .map(decode_history)
            .transpose()?;
        if let Some(history) = &delivery_history {
            let consistent = match history.records.last() {
                None => last_delivery.is_none(),
                Some(latest) => last_delivery.as_ref() == Some(&latest.receipt),
            };
            anyhow::ensure!(
                consistent,
                "Last delivery must match the latest saved delivery receipt"
            );
        }
        Ok(Task {
            session_id: session_id.to_owned(),
            record,
            status,
            last_delivery,
            delivery_history,
        })
    }

    /// 发送记录：没有时只有旧数据里的最后一次（更早的看不到）。
    fn history(&self) -> DeliveryHistory {
        self.delivery_history
            .clone()
            .unwrap_or_else(|| DeliveryHistory {
                records: self
                    .last_delivery
                    .iter()
                    .map(|receipt| Delivery {
                        receipt: receipt.clone(),
                        prompt: None,
                    })
                    .collect(),
                earlier_unavailable: true,
                earlier_pruned: None,
            })
    }

    /// 记下一次真实的投递：回执与当时的指令追加进发送记录，再按保留规则裁剪（0.12 的 `appendDelivery`）。
    pub fn append_delivery(&mut self, receipt: Receipt, retention: Retention) {
        let history = self.history();
        let mut appended = history.records;
        appended.push(Delivery {
            receipt: receipt.clone(),
            prompt: Some(self.record.prompt.clone()),
        });
        let delivered = parse_canonical_instant(&receipt.delivered_at).unwrap_or_default();
        let floor = delivered - retention.days * DAY_MS;
        let total = appended.len();
        let mut retained: Vec<Delivery> = appended
            .into_iter()
            .filter(|delivery| {
                parse_canonical_instant(&delivery.receipt.delivered_at).unwrap_or_default() >= floor
            })
            .collect();
        if retained.len() > retention.records {
            retained.drain(..retained.len() - retention.records);
        }
        let pruned = retained.len() != total;
        self.last_delivery = Some(receipt);
        self.delivery_history = Some(DeliveryHistory {
            records: retained,
            earlier_unavailable: history.earlier_unavailable || pruned,
            earlier_pruned: Some(history.earlier_pruned == Some(true) || pruned),
        });
    }

    /// 发送记录的一页：从新到旧，`before` 是上一页最后一条的消息 id（不含它）。找不到这条时为 None。
    pub fn history_page(
        &self,
        limit: usize,
        before: Option<&str>,
        retention: Retention,
    ) -> Option<ScheduleDeliveryHistoryPage> {
        let history = self.history();
        let end = match before {
            None => history.records.len(),
            Some(before) => history
                .records
                .iter()
                .position(|delivery| delivery.receipt.message_id == before)?,
        };
        let start = end.saturating_sub(limit);
        Some(ScheduleDeliveryHistoryPage {
            id: self.record.id.clone(),
            records: history.records[start..end].iter().rev().cloned().collect(),
            earlier_records_unavailable: history.earlier_unavailable,
            // 旧数据里没有这个字段，按没裁过
            earlier_records_pruned: history.earlier_pruned == Some(true),
            retention,
            // 还有更早的保存记录时才给
            next_before: (start > 0 && end > start)
                .then(|| history.records[start].receipt.message_id.clone()),
        })
    }
}

fn only_keys(object: &Map<String, Value>, allowed: &[&str]) -> anyhow::Result<()> {
    match object.keys().find(|key| !allowed.contains(&key.as_str())) {
        Some(key) => anyhow::bail!("unexpected key {key:?}"),
        None => Ok(()),
    }
}

/// 回执的时刻：三位小数的 UTC 时刻，年份不是 0000。
fn decode_moment(object: &Map<String, Value>, key: &str) -> anyhow::Result<String> {
    object
        .get(key)
        .and_then(Value::as_str)
        .filter(|text| parse_canonical_instant(text).is_some())
        .map(str::to_owned)
        .ok_or_else(|| anyhow::anyhow!("{key} must be a canonical UTC instant"))
}

fn receipt_fields(object: &Map<String, Value>) -> anyhow::Result<Receipt> {
    let message_id = object
        .get("messageId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty() && js_trim(id) == *id)
        .ok_or_else(|| anyhow::anyhow!("messageId must be a non-empty trimmed string"))?;
    Ok(Receipt {
        session_id: object
            .get("sessionId")
            .map(|value| {
                value
                    .as_str()
                    .filter(|id| !id.is_empty())
                    .map(str::to_owned)
                    .ok_or_else(|| anyhow::anyhow!("sessionId must be a non-empty string"))
            })
            .transpose()?,
        scheduled_at: decode_moment(object, "scheduledAt")?,
        delivered_at: decode_moment(object, "deliveredAt")?,
        message_id: message_id.to_owned(),
    })
}

fn decode_receipt(value: &Value) -> anyhow::Result<Receipt> {
    let object = value
        .as_object()
        .ok_or_else(|| anyhow::anyhow!("lastDelivery must be an object"))?;
    only_keys(
        object,
        &["scheduledAt", "deliveredAt", "messageId", "sessionId"],
    )?;
    receipt_fields(object)
}

fn decode_history(value: &Value) -> anyhow::Result<DeliveryHistory> {
    let object = value
        .as_object()
        .ok_or_else(|| anyhow::anyhow!("deliveryHistory must be an object"))?;
    only_keys(
        object,
        &[
            "records",
            "earlierRecordsUnavailable",
            "earlierRecordsPruned",
        ],
    )?;
    let records = object
        .get("records")
        .and_then(Value::as_array)
        .ok_or_else(|| anyhow::anyhow!("deliveryHistory.records must be an array"))?
        .iter()
        .map(|record| {
            let object = record
                .as_object()
                .ok_or_else(|| anyhow::anyhow!("a delivery record must be an object"))?;
            only_keys(
                object,
                &[
                    "scheduledAt",
                    "deliveredAt",
                    "messageId",
                    "prompt",
                    "sessionId",
                ],
            )?;
            let prompt = match object.get("prompt") {
                None => None,
                Some(prompt) => Some(
                    prompt
                        .as_str()
                        .ok_or_else(|| anyhow::anyhow!("prompt must be a string"))?
                        .to_owned(),
                ),
            };
            Ok(Delivery {
                receipt: receipt_fields(object)?,
                prompt,
            })
        })
        .collect::<anyhow::Result<Vec<_>>>()?;
    let earlier_unavailable = object
        .get("earlierRecordsUnavailable")
        .and_then(Value::as_bool)
        .ok_or_else(|| anyhow::anyhow!("earlierRecordsUnavailable must be a boolean"))?;
    let earlier_pruned = match object.get("earlierRecordsPruned") {
        None => None,
        Some(pruned) => Some(
            pruned
                .as_bool()
                .ok_or_else(|| anyhow::anyhow!("earlierRecordsPruned must be a boolean"))?,
        ),
    };
    let mut ids = std::collections::HashSet::new();
    anyhow::ensure!(
        records
            .iter()
            .all(|delivery| ids.insert(delivery.receipt.message_id.clone())),
        "Delivery history message identities must be unique within a task"
    );
    Ok(DeliveryHistory {
        records,
        earlier_unavailable,
        earlier_pruned,
    })
}

/// 打开的任务表。
pub struct Store {
    domain: Domain<()>,
    /// 开着「归档成功运行记录」的任务 → 它发送记录里的运行会话。只在本插件经 `put`、`delete` 写盘时更新，
    /// 让每轮结束的监听先查内存，绝大多数会话不必读事件、也不必解码整张任务表。
    archivable_runs: Mutex<HashMap<String, HashSet<String>>>,
}

/// 一个任务里可自动归档的运行会话；开关关着时为空。
fn archivable_runs(task: &Task) -> HashSet<String> {
    if !task.record.run.archive_successful_runs {
        return HashSet::new();
    }
    task.run_receipts()
        .filter_map(|receipt| receipt.session_id.clone())
        .collect()
}

impl Store {
    /// 打开 `storages/schedule.json` 并校验每一行；坏了就打不开（同 0.12）。
    pub fn open(storages: &Path) -> anyhow::Result<Store> {
        let store = Store {
            domain: Domain::open(storages, DOMAIN, ())?,
            archivable_runs: Mutex::new(HashMap::new()),
        };
        let runs = store
            .tasks()?
            .iter()
            .map(|task| (task.record.id.clone(), archivable_runs(task)))
            .filter(|(_, runs)| !runs.is_empty())
            .collect();
        *store.archivable_runs.lock() = runs;
        Ok(store)
    }

    /// 全部任务，按存储顺序。
    pub fn tasks(&self) -> anyhow::Result<Vec<Task>> {
        self.domain
            .records::<Value>(TASKS)?
            .into_iter()
            .map(|(key, value)| {
                let task = Task::decode(&value).map_err(|error| {
                    anyhow::anyhow!("schedule: stored task \"{key}\" is invalid: {error:#}")
                })?;
                anyhow::ensure!(
                    key == task.record.id,
                    "schedule: stored task key \"{key}\" differs from record id \"{}\"",
                    task.record.id
                );
                Ok(task)
            })
            .collect()
    }

    pub fn get(&self, id: &str) -> anyhow::Result<Option<Task>> {
        Ok(self.tasks()?.into_iter().find(|task| task.record.id == id))
    }

    pub fn put(&self, task: &Task) -> anyhow::Result<()> {
        self.domain.put(TASKS, &task.record.id, &task.to_json())?;
        let runs = archivable_runs(task);
        let mut index = self.archivable_runs.lock();
        if runs.is_empty() {
            index.remove(&task.record.id);
        } else {
            index.insert(task.record.id.clone(), runs);
        }
        Ok(())
    }

    pub fn delete(&self, id: &str) -> anyhow::Result<()> {
        self.domain.delete(TASKS, id)?;
        self.archivable_runs.lock().remove(id);
        Ok(())
    }

    /// 运行会话建好、投递之前先登记：回执要等投递返回才写盘，很快结束的一轮不能因此漏掉。投递失败时，
    /// 这个任务下次写盘会按发送记录重算，登记随之撤掉。
    pub fn note_run(&self, task_id: &str, session_id: &str) {
        self.archivable_runs
            .lock()
            .entry(task_id.to_owned())
            .or_default()
            .insert(session_id.to_owned());
    }

    /// 这个会话是不是某个开着自动归档的任务的运行会话（只查内存）。
    pub fn is_archivable_run(&self, session_id: &str) -> bool {
        self.archivable_runs
            .lock()
            .values()
            .any(|runs| runs.contains(session_id))
    }
}
