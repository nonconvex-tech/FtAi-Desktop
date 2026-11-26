//! 工作区文件的模糊搜索（输入框 `@` 与文件树筛选），行为同 0.12 的 `search.ts` 与 `search-indexes.ts`（对齐旧版
//! app-server 的 `fuzzyFileSearch`）。遍历、索引与匹配在 [`crate::live`]、[`crate::index`]、[`crate::walk`]，
//! 来自 0.12 files 插件的原生模块：
//!
//! - 列文件的规则与 `rg --files --hidden --follow --glob '!.git'` 一致；目录由文件路径推出，空目录不出现。
//! - 匹配用 nucleo，支持 fzf 语法，不区分大小写，只匹配相对路径；最多返回 50 条，分数降序、同分按路径升序。
//! - 索引常驻、随文件变化在后台重建：按搜索根的集合复用（与顺序无关），最多留 4 份，超出时关掉最久没用的；
//!   闲置 10 分钟关掉；插件停用时全部关掉；建索引失败的不留，下次查询重建；索引不完整、监听挂不上各记一次警告。

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use ftai_remote::RemoteError;
use futures::future::BoxFuture;
use serde_json::json;

use crate::index::Hit;
use crate::live::LiveIndex;
use crate::types::SearchHit;

/// 返回的结果数上限，同旧版。
pub const MATCH_LIMIT: usize = 50;
/// 最多同时留几份索引：同时在用的工作区一般不超过这个数。
pub const MAX_INDEXES: usize = 4;
/// 闲置多久关掉：不再用的工作区不一直占着内存与监听。
pub const IDLE_CLOSE: Duration = Duration::from_secs(10 * 60);

/// 缓存用到的索引能力；测试换成假的。
pub trait SearchIndex: Send + Sync {
    /// 首次遍历还没完成时等它；建索引失败时给出原因。
    fn search(&self, query: String, limit: usize) -> BoxFuture<'static, Result<Vec<Hit>, String>>;
    fn close(&self);
    fn truncated(&self) -> bool;
    fn watch_error(&self) -> Option<String>;
}

/// 原生索引（[`LiveIndex`]）接上缓存。
struct Live(Arc<LiveIndex>);

impl SearchIndex for Live {
    fn search(&self, query: String, limit: usize) -> BoxFuture<'static, Result<Vec<Hit>, String>> {
        let live = self.0.clone();
        Box::pin(async move {
            let Some(index) = live
                .current()
                .await
                .map_err(|reason| format!("file index build failed: {reason}"))?
            else {
                return Ok(Vec::new());
            };
            // 匹配是 CPU 活：放到阻塞线程上，内部再交给 rayon 并行
            tokio::task::spawn_blocking(move || index.search(&query, limit))
                .await
                .map_err(|error| format!("file search failed: {error}"))
        })
    }

    fn close(&self) {
        self.0.close();
    }

    fn truncated(&self) -> bool {
        self.0.truncated()
    }

    fn watch_error(&self) -> Option<String> {
        self.0.watch_error()
    }
}

/// 建原生索引。
pub fn live_index(roots: &[String]) -> Arc<dyn SearchIndex> {
    Arc::new(Live(Arc::new(LiveIndex::start(
        roots.iter().map(PathBuf::from).collect(),
    ))))
}

/// 一条命中，`root` 换成了搜索根的路径。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IndexHit {
    pub root: String,
    pub path: String,
    pub is_directory: bool,
    pub score: u32,
    pub indices: Vec<u32>,
}

type Create = Box<dyn Fn(&[String]) -> Arc<dyn SearchIndex> + Send + Sync>;
type Clock = Box<dyn Fn() -> Instant + Send + Sync>;
type Warn = Box<dyn Fn(String) + Send + Sync>;

struct Entry {
    /// 去重、排序后的根；命中里的 `root` 是它的下标。
    roots: Vec<String>,
    index: Arc<dyn SearchIndex>,
    last_used: Instant,
    truncation_reported: bool,
    watch_error_reported: bool,
}

/// 索引缓存。
pub struct SearchIndexes {
    /// 按最近使用排序，最久没用的在前。
    entries: Mutex<Vec<Entry>>,
    disposed: AtomicBool,
    create: Create,
    clock: Clock,
    warn: Warn,
}

impl SearchIndexes {
    pub fn new(create: Create, clock: Clock, warn: Warn) -> SearchIndexes {
        SearchIndexes {
            entries: Mutex::new(Vec::new()),
            disposed: AtomicBool::new(false),
            create,
            clock,
            warn,
        }
    }

    /// 用原生索引、真实时间，警告写日志。
    pub fn live() -> SearchIndexes {
        SearchIndexes::new(
            Box::new(live_index),
            Box::new(Instant::now),
            Box::new(|message| tracing::warn!("{message}")),
        )
    }

    /// 在这组根的索引上查询，还没有就新建。停用之后没有结果。建索引失败时报错，这份索引随之关掉。
    pub async fn search(
        &self,
        roots: &[String],
        query: &str,
        limit: usize,
    ) -> Result<Vec<IndexHit>, String> {
        if self.disposed.load(Ordering::SeqCst) {
            return Ok(Vec::new());
        }
        let (key, index) = self.acquire(roots);
        let hits = match index.search(query.to_owned(), limit).await {
            Ok(hits) => hits,
            Err(error) => {
                self.close(&key, &index);
                return Err(error);
            }
        };
        self.report(&key, &index);
        // 原生索引返回的下标总在 roots 范围内
        Ok(hits
            .into_iter()
            .map(|hit| IndexHit {
                root: key[hit.root as usize].clone(),
                path: hit.path,
                is_directory: hit.is_dir,
                score: hit.score,
                indices: hit.indices,
            })
            .collect())
    }

    /// 关掉闲置满 [`IDLE_CLOSE`] 的索引；插件定期调用。
    pub fn close_idle(&self) {
        let now = (self.clock)();
        let idle: Vec<Entry> = {
            let mut entries = self.entries.lock().unwrap();
            let (idle, kept) = std::mem::take(&mut *entries)
                .into_iter()
                .partition(|entry| now.duration_since(entry.last_used) >= IDLE_CLOSE);
            *entries = kept;
            idle
        };
        for entry in idle {
            entry.index.close();
        }
    }

    /// 关掉全部索引，之后的查询没有结果。
    pub fn dispose(&self) {
        self.disposed.store(true, Ordering::SeqCst);
        let entries = std::mem::take(&mut *self.entries.lock().unwrap());
        for entry in entries {
            entry.index.close();
        }
    }

    fn acquire(&self, roots: &[String]) -> (Vec<String>, Arc<dyn SearchIndex>) {
        let mut key: Vec<String> = roots.to_vec();
        key.sort();
        key.dedup();
        let now = (self.clock)();
        let mut entries = self.entries.lock().unwrap();
        if let Some(position) = entries.iter().position(|entry| entry.roots == key) {
            let mut entry = entries.remove(position);
            entry.last_used = now;
            let index = entry.index.clone();
            entries.push(entry);
            return (key, index);
        }
        let index = (self.create)(&key);
        entries.push(Entry {
            roots: key.clone(),
            index: index.clone(),
            last_used: now,
            truncation_reported: false,
            watch_error_reported: false,
        });
        // 被挤掉的那份若还有查询在进行，那次查询以空结果收尾
        let evicted = (entries.len() > MAX_INDEXES).then(|| entries.remove(0));
        drop(entries);
        if let Some(evicted) = evicted {
            evicted.index.close();
        }
        (key, index)
    }

    /// 关掉一份索引；同一组根可能已换上新的索引（旧的失败后重建），只移除自己。
    fn close(&self, key: &[String], index: &Arc<dyn SearchIndex>) {
        let mut entries = self.entries.lock().unwrap();
        if let Some(position) = entries
            .iter()
            .position(|entry| entry.roots == key && Arc::ptr_eq(&entry.index, index))
        {
            entries.remove(position);
        }
        drop(entries);
        index.close();
    }

    fn report(&self, key: &[String], index: &Arc<dyn SearchIndex>) {
        let mut warnings = Vec::new();
        {
            let mut entries = self.entries.lock().unwrap();
            let Some(entry) = entries
                .iter_mut()
                .find(|entry| entry.roots == key && Arc::ptr_eq(&entry.index, index))
            else {
                return;
            };
            let described = serde_json::to_string(key).unwrap_or_default();
            if index.truncated() && !entry.truncation_reported {
                entry.truncation_reported = true;
                warnings.push(format!(
                    "ftai-files: search index of {described} is incomplete: the file limit was reached"
                ));
            }
            if let Some(error) = index.watch_error()
                && !entry.watch_error_reported
            {
                entry.watch_error_reported = true;
                warnings.push(format!(
                    "ftai-files: cannot watch {described}, every search walks the files again: {error}"
                ));
            }
        }
        for warning in warnings {
            (self.warn)(warning);
        }
    }
}

/// 在搜索根下模糊搜索文件与目录。查询 trim 后为空时直接返回空结果。界面用新查询取代旧查询时取消旧调用（宿主协议的
/// cancel），这次查询随之结束，索引照常建完、留给后续查询。
pub async fn search_files(
    indexes: &SearchIndexes,
    roots: &[String],
    query: &str,
) -> Result<Vec<SearchHit>, RemoteError> {
    if query.trim().is_empty() {
        return Ok(Vec::new());
    }
    if roots.is_empty() {
        return Err(
            RemoteError::new("ftai-files/search-roots-missing", "no search root")
                .with_details(json!({})),
        );
    }
    for root in roots {
        let path = Path::new(root);
        if !path.is_absolute() || !path.is_dir() {
            return Err(RemoteError::new(
                "ftai-files/search-root-unavailable",
                format!("search root is unavailable: \"{root}\""),
            )
            .with_details(json!({ "root": root })));
        }
    }
    let hits = indexes
        .search(roots, query, MATCH_LIMIT)
        .await
        .map_err(|message| {
            RemoteError::new(
                "ftai-files/search-index-failed",
                format!("file search failed: {message}"),
            )
            .with_details(json!({ "message": message }))
        })?;
    Ok(hits
        .into_iter()
        .map(|hit| SearchHit {
            file_name: hit.path.rsplit('/').next().unwrap_or(&hit.path).to_owned(),
            root: hit.root,
            path: hit.path,
            is_directory: hit.is_directory,
            score: hit.score,
            indices: hit.indices,
        })
        .collect())
}
