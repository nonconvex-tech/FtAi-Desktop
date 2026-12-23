//! 索引线程：唯一写索引的一方。对话主链路只往通道里放任务，不等它。
//!
//! 启动时与磁盘上的会话对一遍（[`Worker::plan`]），按文件的修改时间从新到旧补齐，之后随记随收。补齐期间每读一批就先处理
//! 已经到的任务，新消息不用等旧会话读完。发送端都没了（引擎撤下）时退出。

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::sync::mpsc::{Receiver, TryRecvError};

use ftai_session::{Event, Header, LogLines, Scanned, SessionStore, Stamp};

use super::Shared;
use super::extract::{Message, message_in_line, message_of};
use super::index::{Index, Update, code, damaged, delete_files, is_broken};

/// 补齐时一个事务最多收几个会话、多少正文：大了省写盘，小了新消息等得短。
const BATCH_SESSIONS: usize = 64;
const BATCH_BYTES: usize = 4 * 1024 * 1024;
/// 索引写着写着坏了，这个进程里最多重建几次。
const MAX_REBUILDS: usize = 3;

pub(super) enum Job {
    /// 本进程刚记下的一段事件：`from` 是其中第一个的 seq。
    Recorded {
        from: u64,
        update: Update,
    },
    Removed(Vec<String>),
    /// 有会话被别的进程写过、删过，或启动后第一次读目录：重新与磁盘对一遍。
    Rescan,
    /// 查询发现索引坏了。
    Damaged,
}

/// 收哪些消息：分叉会话开头是继承来的前缀，来源那里已经收过，只收它自己的（比会话头晚的）。
struct Intake {
    own_since: u64,
    inherited: u64,
    messages: Vec<Message>,
}

impl Intake {
    fn new(header: &Header) -> Intake {
        Intake {
            own_since: if header.is_seeded {
                header.created_at
            } else {
                0
            },
            inherited: 0,
            messages: Vec::new(),
        }
    }

    fn take(&mut self, message: Message) {
        if message.time < self.own_since {
            self.inherited = message.seq + 1;
        } else {
            self.messages.push(message);
        }
    }

    fn update(self, header: &Header, log: &Path, stamp: Option<Stamp>, next_seq: u64) -> Update {
        Update {
            id: header.id.clone(),
            log: log.to_path_buf(),
            stamp,
            created_at: header.created_at,
            next_seq,
            parent: header.parent_session.clone().filter(|_| header.is_seeded),
            inherited: self.inherited,
            skipped: header.origin.is_some(),
            replace: false,
            messages: self.messages,
        }
    }
}

impl Job {
    /// 本进程刚记下的事件；`stamp` 是记下之后日志文件的戳。
    pub(super) fn recorded(
        header: &Header,
        events: &[Event],
        log: &Path,
        stamp: Option<Stamp>,
    ) -> Option<Job> {
        let (first, last) = (events.first()?, events.last()?);
        let mut intake = Intake::new(header);
        events
            .iter()
            .filter_map(message_of)
            .for_each(|message| intake.take(message));
        Some(Job::Recorded {
            from: first.seq,
            update: intake.update(header, log, stamp, last.seq + 1),
        })
    }
}

/// 从头读一个日志文件。子 agent 的会话只读会话头。
fn read_log(log: &Path, stamp: Stamp) -> anyhow::Result<Update> {
    let mut lines = LogLines::open(log)?;
    let header = lines.header().clone();
    let mut intake = Intake::new(&header);
    if header.origin.is_none() {
        loop {
            let seq = lines.next_seq();
            let Some(line) = lines.next_line() else { break };
            if let Some(message) = message_in_line(seq, line) {
                intake.take(message);
            }
        }
    }
    Ok(intake.update(&header, log, Some(stamp), lines.next_seq()))
}

pub(super) struct Worker {
    path: PathBuf,
    store: SessionStore,
    shared: Arc<Shared>,
    jobs: Receiver<Job>,
    index: Index,
    /// 还没补齐的日志文件，从新到旧。
    pending: VecDeque<Scanned>,
    /// 正在补齐；做完后置回。
    scanning: bool,
    /// 这一遍有写不进去的：不记成做完，下次启动接着补。
    failed: bool,
    rebuilds: usize,
}

/// 打开索引；打不开或版本不同时删掉重建一次，仍不行就没有（正文搜索停用，标题照常能搜）。
fn open_index(path: &Path) -> Option<Index> {
    match Index::open(path) {
        Ok(Some(index)) => return Some(index),
        Ok(None) => tracing::info!("rebuilding the session search index for a new schema"),
        Err(error) => tracing::warn!(
            "rebuilding the unreadable session search index ({})",
            code(&error)
        ),
    }
    delete_files(path);
    Index::open(path)
        .inspect_err(|error| {
            tracing::warn!("the session search index is unavailable ({})", code(error))
        })
        .ok()
        .flatten()
}

impl Worker {
    /// 打开索引；打不开时为 None。
    pub(super) fn open(
        path: PathBuf,
        store: SessionStore,
        shared: Arc<Shared>,
        jobs: Receiver<Job>,
    ) -> Option<Worker> {
        let index = open_index(&path)?;
        Some(Worker {
            path,
            store,
            shared,
            jobs,
            index,
            pending: VecDeque::new(),
            scanning: false,
            failed: false,
            rebuilds: 0,
        })
    }

    pub(super) fn run(mut self) {
        let mut step = self.plan();
        loop {
            if let Err(error) = step
                && !self.recover(&error)
            {
                return;
            }
            let job = if self.scanning {
                match self.jobs.try_recv() {
                    Ok(job) => Some(job),
                    Err(TryRecvError::Empty) => None,
                    Err(TryRecvError::Disconnected) => return,
                }
            } else {
                match self.jobs.recv() {
                    Ok(job) => Some(job),
                    Err(_) => return,
                }
            };
            step = match job {
                Some(job) => self.handle(job),
                None => self.fill(),
            };
        }
    }

    /// 同步地做完已经到的任务与补齐，供测试用。
    #[cfg(test)]
    pub(super) fn settle(&mut self) {
        loop {
            let step = match self.jobs.try_recv() {
                Ok(job) => self.handle(job),
                Err(_) if self.scanning => self.fill(),
                Err(_) => return,
            };
            if let Err(error) = step {
                assert!(self.recover(&error), "{error}");
            }
        }
    }

    /// 与磁盘对一遍：去掉文件不在了的会话，排出没收过或变过的文件。
    pub(super) fn plan(&mut self) -> rusqlite::Result<()> {
        self.shared
            .indexing
            .store(!self.index.complete()?, Ordering::Relaxed);
        let mut known = self.index.known()?;
        let mut stale: Vec<Scanned> = self
            .store
            .scan()
            .into_iter()
            .filter(|scanned| {
                !known
                    .remove(&scanned.log)
                    .is_some_and(|known| known.current(scanned.stamp))
            })
            .collect();
        self.index
            .remove(known.values().map(|gone| gone.id.as_str()))?;
        stale.sort_by_key(|scanned| std::cmp::Reverse(scanned.stamp.modified));
        self.pending = stale.into();
        self.scanning = true;
        self.failed = false;
        Ok(())
    }

    /// 补齐一批；没有剩下的时收尾。
    fn fill(&mut self) -> rusqlite::Result<()> {
        let mut updates = Vec::new();
        let mut bytes = 0;
        while updates.len() < BATCH_SESSIONS && bytes < BATCH_BYTES {
            let Some(scanned) = self.pending.pop_front() else {
                break;
            };
            if let Some(update) = self.read(&scanned.log, scanned.stamp)? {
                bytes += update
                    .messages
                    .iter()
                    .map(|message| message.text.len())
                    .sum::<usize>();
                updates.push(update);
            }
        }
        let written = if updates.is_empty() {
            Ok(())
        } else {
            self.index.write(updates)
        };
        self.failed |= written.is_err();
        if self.pending.is_empty() {
            self.scanning = false;
            self.shared.indexing.store(false, Ordering::Relaxed);
            if written.is_ok() && !self.failed {
                self.index.mark_complete()?;
            }
        }
        written
    }

    /// 读一个会话要补的；读不出的跳过（会话目录已经为它记过日志）。
    fn read(&self, log: &Path, stamp: Stamp) -> rusqlite::Result<Option<Update>> {
        let Ok(mut update) = read_log(log, stamp) else {
            return Ok(None);
        };
        // 日志只追加。变短了，或同一个 id 换了会话，说明文件被整个换过，丢掉旧的重收
        update.replace = self.index.progress(&update.id)?.is_some_and(|progress| {
            progress.created_at != update.created_at || progress.next_seq > update.next_seq
        });
        Ok(Some(update))
    }

    fn handle(&mut self, job: Job) -> rusqlite::Result<()> {
        match job {
            Job::Recorded { from, update } => {
                let progress = self.index.progress(&update.id)?;
                let follows = match &progress {
                    Some(progress) => {
                        progress.created_at == update.created_at && progress.next_seq >= from
                    }
                    None => from == 0,
                };
                if follows {
                    return self.index.write(vec![update]);
                }
                // 中间有没收到的（还没补到它，或上一次没写进去）：从文件补
                match Stamp::of(&update.log) {
                    Some(stamp) => match self.read(&update.log, stamp)? {
                        Some(update) => self.index.write(vec![update]),
                        None => Ok(()),
                    },
                    None => Ok(()),
                }
            }
            Job::Removed(ids) => self.index.remove(ids.iter().map(String::as_str)),
            Job::Rescan => {
                // 先放开再核对：核对期间的改动排下一次
                self.shared.rescanning.store(false, Ordering::Relaxed);
                self.plan()
            }
            Job::Damaged => Err(damaged()),
        }
    }

    /// 出错之后还能不能接着干：库坏了就删掉重建、从头补齐；忙、磁盘满之类的只丢这一次，进度没有往前记，之后会从文件补上。
    fn recover(&mut self, error: &rusqlite::Error) -> bool {
        if !is_broken(error) {
            tracing::warn!("writing the session search index failed ({})", code(error));
            if !self.scanning {
                self.shared.indexing.store(false, Ordering::Relaxed);
            }
            return true;
        }
        self.rebuilds += 1;
        if self.rebuilds > MAX_REBUILDS {
            tracing::warn!(
                "the session search index keeps failing and is turned off ({})",
                code(error)
            );
            return false;
        }
        tracing::warn!(
            "rebuilding the damaged session search index ({})",
            code(error)
        );
        {
            // 两边的连接都关掉才能删文件（Windows 删不掉开着的）；拿着读的锁，查询等到新的建好
            let mut reader = self.shared.reader.lock().unwrap();
            *reader = None;
            let Ok(detached) = Index::detached() else {
                return false;
            };
            self.index = detached;
            delete_files(&self.path);
            let Some(index) = open_index(&self.path) else {
                return false;
            };
            self.index = index;
            self.shared.damaged.store(false, Ordering::Relaxed);
        }
        match self.plan() {
            Ok(()) => true,
            Err(error) => self.recover(&error),
        }
    }
}
