//! 会话正文搜索（`session.search`）：标题与正文按多个关键词匹配，给出命中的会话、片段与命中的那条消息。
//!
//! - 正文在派生的 SQLite FTS5 索引里（index.rs），由单独的线程写（worker.rs）：启动后在后台补齐，之后随记随收。会话的真源始终是
//!   会话日志，索引坏了就删掉重建。收哪些消息见 extract.rs，中英文怎么切分见 text.rs。
//! - 标题不进索引：会话目录（crate::catalog）常驻内存，标题、更新时间与来源应用都以它为准，与侧栏看到的一致。
//! - 归档的、子 agent 的、外部应用不列出的会话在这里就过滤掉，不留给界面：结果有上限，先截断再过滤会漏。
//! - 搜索词、片段与正文不写进日志。

mod extract;
mod index;
mod text;
mod worker;

use std::collections::HashMap;
use std::collections::hash_map::Entry;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Sender, channel};
use std::sync::{Arc, OnceLock};

use ftai_session::{Event, Header, SessionStore, Stamp};
use parking_lot::Mutex;
use serde::Serialize;
use ts_rs::TS;

use extract::Role;
use index::{Hit, Origin, Reader, code, is_broken};
use text::{Query, Title, snippet};
use worker::{Job, Worker};

/// 索引文件名，在宿主数据目录下。
const INDEX_FILE: &str = "search-index.sqlite";
/// 数据目录下属于索引的文件（存储用量归到「对话」一类）。
pub fn index_files(data_home: &Path) -> Vec<PathBuf> {
    index::files(&data_home.join(INDEX_FILE)).into()
}

/// 标题命中（标题里有全部关键词，正文有没有都算）与其余的正文命中各自最多给出多少个会话。
const MAX_HITS: usize = 100;
/// 一次正文查询最多攒多少个候选会话（不含标题命中的）、看多少条命中的消息（都从新到旧）：常见词会命中几万条，更早的不再看。
const MAX_CANDIDATES: usize = 500;
const MAX_SCANNED: usize = 20_000;
/// 分叉的来源最多往上找几层。
const MAX_FORK_DEPTH: usize = 64;

/// 命中在标题还是正文里。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename = "SessionSearchMatchKind")]
pub enum MatchKind {
    Title,
    Content,
    /// 标题与正文都有命中（含关键词一部分在标题、一部分在正文）。
    Both,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename = "SessionSearchRole")]
pub enum MessageRole {
    User,
    Assistant,
}

/// 命中的一个会话，每个会话只有一条。`snippet` 到 `matched_at` 只在正文有命中时才有，说的是同一条消息。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SessionSearchHit {
    pub session_id: String,
    pub match_kind: MatchKind,
    /// 关键词分散在会话的不同消息（或标题）里，没有一条消息全部命中：排在后面。
    pub scattered: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub snippet: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub role: Option<MessageRole>,
    /// 命中的消息在会话日志里的 seq。
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "number")]
    pub message_seq: Option<u64>,
    /// 命中的消息的时间（毫秒）。
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "number")]
    pub matched_at: Option<u64>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, TS)]
pub struct SessionSearchResult {
    /// 按相关程度排好：标题有全部关键词的在前，其次同一条消息有全部关键词的，最后是分散的；同一档按会话的更新时间从新到旧。
    pub hits: Vec<SessionSearchHit>,
    /// 首次建索引还没做完，正文结果可能不全。
    pub indexing: bool,
}

/// 可以搜到的一个会话（由会话目录给出，按更新时间从新到旧）。
pub(crate) struct Searchable {
    pub id: String,
    pub title: Option<String>,
}

/// 查询与索引线程共用的状态。
#[derive(Default)]
struct Shared {
    reader: Mutex<Option<Reader>>,
    indexing: AtomicBool,
    /// 已经排着一次重新核对、一次重建：不重复排（批量导入时目录会连着刷新很多次）。
    rescanning: AtomicBool,
    damaged: AtomicBool,
}

/// 会话搜索。没有 [`SessionSearch::start`] 时（只用到会话目录的场合）不建索引，只搜标题。
#[derive(Default)]
pub(crate) struct SessionSearch {
    path: OnceLock<PathBuf>,
    jobs: OnceLock<Sender<Job>>,
    shared: Arc<Shared>,
}

impl SessionSearch {
    /// 起索引线程。发送端随引擎撤下时线程退出。
    pub(crate) fn start(&self, data_home: &Path) {
        let path = data_home.join(INDEX_FILE);
        if self.path.set(path.clone()).is_err() {
            return;
        }
        let (sender, receiver) = channel();
        let (store, shared) = (SessionStore::new(data_home), self.shared.clone());
        shared.indexing.store(true, Ordering::Relaxed);
        let spawned = std::thread::Builder::new()
            .name("session-search".into())
            .spawn(move || {
                if let Some(worker) = Worker::open(path, store, shared.clone(), receiver) {
                    worker.run();
                }
                // 停下来就不会再建完，不能让界面一直等
                shared.indexing.store(false, Ordering::Relaxed);
            });
        match spawned {
            Ok(_) => {
                let _ = self.jobs.set(sender);
            }
            Err(error) => {
                self.shared.indexing.store(false, Ordering::Relaxed);
                tracing::warn!("starting the session search index failed: {error}");
            }
        }
    }

    fn submit(&self, job: Job) {
        if let Some(jobs) = self.jobs.get() {
            let _ = jobs.send(job);
        }
    }

    /// 本进程刚给会话记下 `events`；只取出要收的消息放进通道，不碰索引文件。
    pub(crate) fn recorded(
        &self,
        header: &Header,
        events: &[Event],
        log: &Path,
        stamp: Option<Stamp>,
    ) {
        if self.jobs.get().is_some()
            && header.origin.is_none()
            && let Some(job) = Job::recorded(header, events, log, stamp)
        {
            self.submit(job);
        }
    }

    pub(crate) fn removed(&self, ids: Vec<String>) {
        self.submit(Job::Removed(ids));
    }

    /// 磁盘上的会话被别的进程改过。
    pub(crate) fn rescan(&self) {
        if !self.shared.rescanning.swap(true, Ordering::Relaxed) {
            self.submit(Job::Rescan);
        }
    }

    /// 在 `sessions` 里搜。读索引，不要在异步任务里直接调。
    pub(crate) fn search(&self, input: &str, sessions: &[Searchable]) -> SessionSearchResult {
        let query = Query::parse(input);
        // 先看是否在建，再查：查完才建完的那一刻，宁可让界面再查一次
        let indexing = self.shared.indexing.load(Ordering::Relaxed);
        if query.is_empty() {
            return SessionSearchResult {
                hits: Vec::new(),
                indexing,
            };
        }
        let titles: Vec<Title> = sessions
            .iter()
            .map(|session| Title::new(session.title.as_deref().unwrap_or_default()))
            .collect();
        let hits = self
            .read(|reader| hits(Some(reader), &query, sessions, &titles))
            .or_else(|| hits(None, &query, sessions, &titles).ok())
            .unwrap_or_default();
        SessionSearchResult { hits, indexing }
    }

    /// 用只读连接查；索引还没建出或查询出错时为 None（只剩标题匹配），坏了的交给索引线程重建。
    fn read<T>(&self, run: impl FnOnce(&Reader) -> rusqlite::Result<T>) -> Option<T> {
        let path = self.path.get()?;
        let mut slot = self.shared.reader.lock();
        if slot.is_none() {
            *slot = Reader::open(path).ok();
        }
        match run(slot.as_ref()?) {
            Ok(value) => Some(value),
            Err(error) => {
                *slot = None;
                if !is_broken(&error) {
                    tracing::warn!("searching sessions failed ({})", code(&error));
                } else if !self.shared.damaged.swap(true, Ordering::Relaxed) {
                    self.submit(Job::Damaged);
                }
                None
            }
        }
    }
}

/// 消息算在哪个可搜的会话名下，`limit` 是它包含来源的哪一段（不含）。
struct Owner {
    session: usize,
    limit: u64,
}

/// 索引里的会话 → 可搜的会话。分叉继承来的消息只在来源那一份里，来源搜得到时就归来源；来源归档了（编辑重发会归档原会话、
/// 在分叉里继续），归给仍带着这些消息的分叉，否则编辑过一次之后之前的内容就再也搜不到。分叉沿用来源的 seq，照样能定位。
fn owners(origins: &[Origin], sessions: &[Searchable]) -> HashMap<i64, Vec<Owner>> {
    let visible: HashMap<&str, usize> = sessions
        .iter()
        .enumerate()
        .map(|(index, session)| (session.id.as_str(), index))
        .collect();
    let by_id: HashMap<&str, &Origin> = origins
        .iter()
        .map(|origin| (origin.id.as_str(), origin))
        .collect();
    let mut owners: HashMap<i64, Vec<Owner>> = HashMap::new();
    // 同一个来源有几个分叉时，更新时间近的在前，先归它
    for (index, session) in sessions.iter().enumerate() {
        let Some(mut current) = by_id.get(session.id.as_str()).copied() else {
            continue;
        };
        owners.entry(current.key).or_default().push(Owner {
            session: index,
            limit: u64::MAX,
        });
        let mut limit = u64::MAX;
        for _ in 0..MAX_FORK_DEPTH {
            let Some(parent) = current.parent.as_deref().and_then(|id| by_id.get(id)) else {
                break;
            };
            if visible.contains_key(parent.id.as_str()) {
                break;
            }
            limit = limit.min(current.inherited);
            owners.entry(parent.key).or_default().push(Owner {
                session: index,
                limit,
            });
            current = parent;
        }
    }
    owners
}

struct Found {
    hit: Hit,
    scattered: bool,
}

/// 正文命中的会话：下标 → 要给出的那条消息。
fn content_hits(
    reader: &Reader,
    query: &Query,
    sessions: &[Searchable],
    titles: &[Title],
) -> rusqlite::Result<HashMap<usize, Found>> {
    let mut found: HashMap<usize, Found> = HashMap::new();
    let terms = query.content_terms();
    if terms.is_empty() {
        return Ok(found);
    }
    let owners = owners(&reader.sessions()?, sessions);
    let owner = |hit: &Hit| {
        let owners = owners.get(&hit.session)?;
        owners
            .iter()
            .find(|owner| hit.seq < owner.limit)
            .map(|owner| owner.session)
    };
    // 标题命中的会话另有上限，不占正文命中的名额
    let (mut scanned, mut quoted) = (0, 0);
    reader.scan(&terms, |hit| {
        scanned += 1;
        if let Some(session) = owner(&hit)
            && let Entry::Vacant(slot) = found.entry(session)
        {
            slot.insert(Found {
                hit,
                scattered: false,
            });
            quoted += usize::from(!query.in_title(&titles[session]));
        }
        quoted < MAX_CANDIDATES && scanned < MAX_SCANNED
    })?;
    // 整条命中的已经够给，分散的排在它们后面，不必再找
    if terms.len() < 2 || quoted >= MAX_HITS {
        return Ok(found);
    }
    // 关键词分散在同一会话的不同消息里：逐个关键词找出有它的会话（标题里有也算），取交集
    let mut common: Option<HashMap<usize, Option<Hit>>> = None;
    for term in &terms {
        let mut having: HashMap<usize, Option<Hit>> = titles
            .iter()
            .enumerate()
            .filter(|(_, title)| title.has(term))
            .map(|(session, _)| (session, None))
            .collect();
        let mut scanned = 0;
        reader.scan(&[term], |hit| {
            scanned += 1;
            if let Some(session) = owner(&hit) {
                having.entry(session).or_default().get_or_insert(hit);
            }
            scanned < MAX_SCANNED
        })?;
        common = Some(match common {
            None => having,
            Some(common) => common
                .into_iter()
                .filter_map(|(session, hit)| Some((session, hit.or(*having.get(&session)?))))
                .collect(),
        });
    }
    for (session, hit) in common.into_iter().flatten() {
        // 全在标题里的由标题命中给出
        if let Some(hit) = hit.filter(|_| !query.in_title(&titles[session])) {
            found.entry(session).or_insert(Found {
                hit,
                scattered: true,
            });
        }
    }
    Ok(found)
}

fn hits(
    reader: Option<&Reader>,
    query: &Query,
    sessions: &[Searchable],
    titles: &[Title],
) -> rusqlite::Result<Vec<SessionSearchHit>> {
    let content = match reader {
        Some(reader) => content_hits(reader, query, sessions, titles)?,
        None => HashMap::new(),
    };
    // sessions 已经按更新时间排好，同一档照下标的顺序就是从新到旧
    let mut ranked: Vec<(u8, usize)> = (0..sessions.len())
        .filter_map(|session| {
            let rank = match content.get(&session) {
                _ if query.in_title(&titles[session]) => 0,
                Some(found) if found.scattered => 2,
                Some(_) => 1,
                None => return None,
            };
            Some((rank, session))
        })
        .collect();
    ranked.sort_unstable();
    // 两种命中各有上限：标题里带常见词的会话很多时（正文往往也有），不能把只在正文里命中的挤掉
    let (mut titled, mut quoted) = (0, 0);
    ranked.retain(|(rank, _)| {
        let count = if *rank == 0 { &mut titled } else { &mut quoted };
        *count += 1;
        *count <= MAX_HITS
    });
    let terms = query.content_terms();
    ranked
        .into_iter()
        .map(|(_, session)| {
            let session_id = sessions[session].id.clone();
            let (Some(reader), Some(found)) = (reader, content.get(&session)) else {
                return Ok(SessionSearchHit {
                    session_id,
                    match_kind: MatchKind::Title,
                    scattered: false,
                    snippet: None,
                    role: None,
                    message_seq: None,
                    matched_at: None,
                });
            };
            let titled = terms.iter().any(|term| titles[session].has(term));
            Ok(SessionSearchHit {
                session_id,
                match_kind: if titled {
                    MatchKind::Both
                } else {
                    MatchKind::Content
                },
                scattered: found.scattered,
                snippet: reader
                    .text(found.hit.id)?
                    .map(|text| snippet(&text, &terms)),
                role: Some(match found.hit.role {
                    Role::User => MessageRole::User,
                    Role::Assistant => MessageRole::Assistant,
                }),
                message_seq: Some(found.hit.seq),
                matched_at: Some(found.hit.time),
            })
        })
        .collect()
}

#[cfg(test)]
mod tests;
