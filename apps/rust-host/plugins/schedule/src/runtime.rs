//! 到点投递（0.12 的 runtime.ts）：同一时间只等最近的一个到期，到了就把提醒写进任务所属的会话。
//!
//! - 定时器按墙钟算，最长等 60 秒就重新对一次：tokio 的定时器按单调时钟走，macOS 睡眠时单调时钟不走，醒来后最多晚一分钟。
//! - 同一会话里一起到期的重复任务合成一条提醒；一次性任务各投一条。投进会话、落盘确认之后，才写任务的状态、目标与发送记录。
//! - 投递失败的任务这一轮不再试，等下一个任务到点或下一次改动（同 0.12，不自动重试）。
//! - 墙钟回拨时（会话读进来的期间），还没到期的成员保留原定时间。
//! - 投递与改动在同一个队列里串行。

use std::collections::HashSet;
use std::sync::Weak;
use std::time::Duration;

use ftai_ext::presence::{self, Tier};
use tokio::sync::watch;

use crate::rules::{
    RecurringOccurrence, recurring_batch_framing, reminder_framing, resolve_recurring,
};
use crate::service::{Outcome, Schedule};
use crate::store::{Receipt, Status, Task};
use crate::time::iso;

/// 定时器最长等这么久就重新对一次墙钟。
pub const WAKE_CHECK_INTERVAL_MS: i64 = 60_000;

impl Schedule {
    /// 立即运行：照到点投递的格式写提醒（这一次的时刻是现在），记进发送记录，不改下次时间与状态。在队列里调用。
    pub(crate) async fn deliver_now(&self, mut task: Task) -> Outcome<()> {
        let occurrence_at = iso(self.clock.now());
        let text = if task.record.is_recurring() {
            recurring_batch_framing(&[(&task.record, occurrence_at.clone())])
        } else {
            reminder_framing(&task.record, &occurrence_at)
        };
        self.sessions.resolve(&task.session_id)?;
        let (message_id, session_id) = self.deliver(&task, text).await?;
        let receipt = Receipt {
            scheduled_at: occurrence_at,
            delivered_at: iso(self.clock.now()),
            message_id,
            session_id,
        };
        task.append_delivery(receipt, self.retention);
        self.store.put(&task)?;
        self.notify();
        Ok(())
    }

    /// 投递一组：会话读得到才算数；读的期间墙钟可能回拨，只投仍然到期的成员。`admitted` 与 `committed` 留给失败时
    /// 判断哪些没投成；`skipped` 记录因会话模型不可用而暂不投递的一次性任务，防止调度循环紧轮询。
    async fn deliver_group<'a>(
        &self,
        task: &'a Task,
        group: &[&'a Task],
        admitted: &mut Vec<&'a Task>,
        committed: &mut HashSet<String>,
        skipped: &mut HashSet<String>,
    ) -> anyhow::Result<()> {
        self.sessions.resolve(&task.session_id)?;
        // 取会话（可能要读盘）期间插件停下了：不再写会话与任务，这一轮的外层随之结束
        if self.stopping() {
            return Ok(());
        }
        let now = self.clock.now();
        *admitted = group
            .iter()
            .copied()
            .filter(|member| member.record.scheduled_ms() <= now)
            .collect();
        if admitted.is_empty() {
            return Ok(());
        }
        let occurrences = admitted
            .iter()
            .filter(|member| member.record.is_recurring())
            .map(|member| Ok((*member, resolve_recurring(&member.record, now)?)))
            .collect::<anyhow::Result<Vec<(&Task, RecurringOccurrence)>>>()?;
        // 切换账号/主体后若会话模型不可用，跳过本次投递、绝不自动换模型消耗新账号额度：
        // 重复任务推进到下一次触发点（不写发送记录），一次性任务保持 active 等待用户手动换模型或切回原账号。
        if !self.sessions.model_available(&task.session_id).await? {
            if self.stopping() {
                return Ok(());
            }
            let ids: Vec<&str> = admitted
                .iter()
                .map(|member| member.record.id.as_str())
                .collect();
            tracing::info!(
                "schedule: skipped reminders {ids:?} in session {} because its model is unavailable",
                task.session_id
            );
            if !task.record.is_recurring() {
                skipped.insert(task.record.id.clone());
                return Ok(());
            }
            for (member, occurrence) in occurrences {
                let mut next = member.clone();
                next.status = if occurrence.next_scheduled_at.is_some() {
                    Status::Active
                } else {
                    Status::Inactive
                };
                next.record.scheduled_at = occurrence
                    .next_scheduled_at
                    .clone()
                    .unwrap_or_else(|| occurrence.occurrence_at.clone());
                self.store.put(&next)?;
                self.notify();
                committed.insert(member.record.id.clone());
            }
            return Ok(());
        }
        if self.stopping() {
            return Ok(());
        }
        let text = if task.record.is_recurring() {
            let reminders: Vec<_> = occurrences
                .iter()
                .map(|(member, occurrence)| (&member.record, occurrence.occurrence_at.clone()))
                .collect();
            recurring_batch_framing(&reminders)
        } else {
            reminder_framing(&task.record, &task.record.scheduled_at)
        };
        let (message_id, session_id) = self.deliver(task, text).await?;
        let delivered_at = iso(self.clock.now());
        let receipt = |scheduled_at: &str| Receipt {
            scheduled_at: scheduled_at.to_owned(),
            delivered_at: delivered_at.clone(),
            message_id: message_id.clone(),
            session_id: session_id.clone(),
        };
        if !task.record.is_recurring() {
            let mut done = task.clone();
            done.status = Status::Inactive;
            done.append_delivery(receipt(&task.record.scheduled_at), self.retention);
            self.store.put(&done)?;
            self.notify();
            committed.insert(task.record.id.clone());
        }
        for (member, occurrence) in occurrences {
            let mut next = member.clone();
            next.status = if occurrence.next_scheduled_at.is_some() {
                Status::Active
            } else {
                Status::Inactive
            };
            next.record.scheduled_at = occurrence
                .next_scheduled_at
                .clone()
                .unwrap_or_else(|| occurrence.occurrence_at.clone());
            next.append_delivery(receipt(&occurrence.occurrence_at), self.retention);
            self.store.put(&next)?;
            self.notify();
            committed.insert(member.record.id.clone());
        }
        Ok(())
    }

    fn ensure_running(&self) -> anyhow::Result<()> {
        anyhow::ensure!(!self.stopping(), "the schedule service is stopping");
        Ok(())
    }

    // 两条投递路径都在同一队列内：建会话失败只算这次投递失败，不退回主会话。
    async fn deliver(&self, task: &Task, text: String) -> anyhow::Result<(String, Option<String>)> {
        let run = if task.record.run.new_chat_per_run {
            // 先查一次再建，缩小宿主退出时留下空聊天的窗口；建会话途中才开始退出的，下面那次检查只拦得住投递，
            // 建好的聊天会空着留下（见功能文档「投递路径」）。
            self.ensure_running()?;
            let run = self
                .sessions
                .create_run(&task.session_id, &task.record.title)
                .await?;
            if task.record.run.archive_successful_runs {
                self.store.note_run(&task.record.id, &run);
            }
            Some(run)
        } else {
            None
        };
        self.ensure_running()?;
        let message = self
            .sessions
            .deliver(run.as_deref().unwrap_or(&task.session_id), text)?;
        Ok((message, run))
    }

    /// 投递已经到期的任务，返回下一个要等的时刻（没有进行中的任务时为 None）。在队列里调用。
    pub(crate) async fn drive(&self) -> Option<i64> {
        let tasks = match self.store.tasks() {
            Ok(tasks) => tasks,
            Err(error) => {
                tracing::warn!("schedule: dispatch stopped: {error:#}");
                return None;
            }
        };
        let scan_now = self.clock.now();
        let due: Vec<Task> = tasks
            .into_iter()
            .filter(|task| task.status == Status::Active && task.record.scheduled_ms() <= scan_now)
            .collect();
        let mut handled = HashSet::new();
        let mut failed = HashSet::new();
        for task in &due {
            if self.stopping() {
                return None;
            }
            if handled.contains(&task.record.id) {
                continue;
            }
            let group: Vec<&Task> =
                if task.record.is_recurring() && !task.record.run.new_chat_per_run {
                    due.iter()
                        .filter(|candidate| {
                            candidate.session_id == task.session_id
                                && candidate.record.is_recurring()
                                && !candidate.record.run.new_chat_per_run
                        })
                        .collect()
                } else {
                    vec![task]
                };
            handled.extend(group.iter().map(|member| member.record.id.clone()));
            let mut admitted = group.clone();
            let mut committed = HashSet::new();
            if let Err(error) = self
                .deliver_group(task, &group, &mut admitted, &mut committed, &mut failed)
                .await
            {
                // 投成了的与（墙钟回拨后）又不到期的照常等定时器
                let failed_at = self.clock.now();
                let pending: Vec<&Task> = admitted
                    .into_iter()
                    .filter(|member| !committed.contains(&member.record.id))
                    .collect();
                failed.extend(
                    pending
                        .iter()
                        .filter(|member| member.record.scheduled_ms() <= failed_at)
                        .map(|member| member.record.id.clone()),
                );
                let ids: Vec<&str> = pending
                    .iter()
                    .map(|member| member.record.id.as_str())
                    .collect();
                tracing::warn!("schedule: reminders {ids:?} were not acknowledged: {error:#}");
            }
        }
        if self.stopping() {
            return None;
        }
        self.store
            .tasks()
            .ok()?
            .iter()
            .filter(|task| task.status == Status::Active && !failed.contains(&task.record.id))
            .map(|task| task.record.scheduled_ms())
            .min()
    }
}

/// 定时投递的循环：等到最近的到期（最长 60 秒对一次墙钟）或被改动唤醒，就在队列里投递一轮。服务停下或被丢掉时退出。
///
/// 只在宿主有客户端连着时投递（`ftai_ext::presence`）：宿主刚起来时等第一次有人连上，再投第一轮（宿主没运行期间到期的，
/// 照启动时的规则）；之后客户端都走了就停下，等有人连上再恢复，错过的重复任务不补投（[`Schedule::skip_missed`]），过点的
/// 一次性任务随即投出。
pub async fn run(schedule: Weak<Schedule>, mut tiers: watch::Receiver<Tier>) {
    presence::wait_for(&mut tiers, |tier| tier.attended()).await;
    match schedule.upgrade() {
        Some(schedule) => schedule.wake.notify_one(),
        None => return,
    }
    let mut next: Option<i64> = None;
    loop {
        let Some(this) = schedule.upgrade() else {
            return;
        };
        if this.stopping() {
            return;
        }
        let wake = this.wake.clone();
        let wait = next.map(|at| at - this.clock.now());
        // 等待期间不拿着服务
        drop(this);
        // 到期或被唤醒时为 true；到了核对的时候为 false：没到期就再等
        let due = async {
            match wait {
                Some(wait) if wait <= 0 => true,
                Some(wait) => {
                    let check = Duration::from_millis(wait.min(WAKE_CHECK_INTERVAL_MS) as u64);
                    tokio::select! {
                        _ = wake.notified() => true,
                        _ = tokio::time::sleep(check) => false,
                    }
                }
                None => {
                    wake.notified().await;
                    true
                }
            }
        };
        let resumed = tokio::select! {
            biased;
            () = presence::wait_for(&mut tiers, |tier| !tier.attended()) => true,
            due = due => {
                if !due {
                    continue;
                }
                false
            }
        };
        if resumed {
            presence::wait_for(&mut tiers, |tier| tier.attended()).await;
        }
        let Some(this) = schedule.upgrade() else {
            return;
        };
        let Ok(_queued) = this.serialize().await else {
            return;
        };
        if resumed {
            this.skip_missed();
        }
        next = this.drive().await;
    }
}
