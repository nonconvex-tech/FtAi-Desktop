//! 会话目录：每个会话一行（标题、目录、模型、权限、排序时间、上下文用量等），界面的侧栏与输入框读它。
//!
//! - 一行由折叠会话事件得到（[`Fold`]），对应 0.12 会话列表读的各个投影：
//!   - 排序时间是 0.12 会话控制器的 `sessionListMetadata`：只有用户自己发的 `user/message` 算一次提问，行的时间取
//!     `max(会话头的建立时间, 最后一次提问)`；
//!   - 上下文用量是 0.12 的 `token-meter` 的 `contextPressure`；
//!   - 其余同 0.12 界面合成目录时读的投影。
//! - 索引常驻内存，随记随折：本进程记下的事件由 [`Catalog::observe`] 折进去。别的进程写的会话（并存期的 0.12 宿主、直接写存储的
//!   导入器）在取快照时按日志文件的长度与修改时间发现，只重读那一个会话。宿主启动后第一次取快照时读全部会话。
//! - 一个会话的折叠按 seq 推进、只收没折过的事件：重读与随记随折交错时不会重复计入。
//! - 子 agent 的会话在索引里，不进目录（经父会话里的子 agent 卡片打开）。
//! - 外部应用（`ftai app`）建的会话带着来源应用（[`SessionApp`]，插件记录 [`APP_RECORD`]）：哪个应用建的、列不列在用户的
//!   会话列表里。目录照常有这一行，列不列由用的一方按它决定（界面、远程控制）。

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use ftai_session::{Event, Header, SessionStore, Stamp, SurfaceOp};
use serde::Serialize;
use serde_json::{Map, Value, json};
use tokio::sync::mpsc;

use crate::permissions::Knobs;
use crate::session_search::{Searchable, SessionSearch};

/// 来源应用的插件记录：外部应用（`ftai app --profile <名>`）经 `agents.create` 建会话、经 `sessions.fork` 分叉时由宿主记下，
/// 最后一条为准。分叉的种子带着它，所以从这样的会话分叉出的会话沿用它。0.12 不认识插件记录，跳过。
pub const APP_RECORD: &str = "plugin:ftai/app";

/// 联网搜索开关与数据源勾选的插件记录：由两个插件写，核心在会话目录里读、建运行会话时复制，名字只在这里定义一次。
pub const WEB_SEARCH_RECORD: &str = "plugin:ftai/web-search";
pub const DATA_SOURCES_RECORD: &str = "plugin:ftai/data-sources";

/// 会话的来源应用（[`APP_RECORD`]）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionApp {
    /// 建它的外部应用：`ftai app` 的 profile 名。
    pub profile: String,
    /// 列在用户的会话列表里（桌面端的侧栏、搜索、项目，手机上的列表）。为 false 时只能经应用自己打开，桌面端打开时只读。
    pub listed: bool,
    /// 不列出的会话在桌面端打开时照常能对话：用户的插件进程里一方插件建的，`profile` 是插件名。
    /// 外部应用建的为 false。
    pub editable: bool,
}

impl SessionApp {
    /// 从记录的数据读出：profile 要是非空字符串，listed 不是布尔值时按列出。读不出时当没有这条记录。
    pub fn from_record(data: &Value) -> Option<SessionApp> {
        let profile = data["profile"]
            .as_str()
            .filter(|profile| !profile.is_empty())?;
        Some(SessionApp {
            profile: profile.to_owned(),
            listed: data["listed"].as_bool().unwrap_or(true),
            editable: data["editable"].as_bool().unwrap_or(false),
        })
    }

    /// 记录的数据。
    pub fn record(&self) -> Value {
        json!({ "profile": self.profile, "listed": self.listed, "editable": self.editable })
    }

    /// 日志里最后一条读得出的来源记录。
    pub fn of(events: &[Event]) -> Option<SessionApp> {
        events
            .iter()
            .rev()
            .filter(|event| event.kind == APP_RECORD)
            .find_map(|event| SessionApp::from_record(&event.data))
    }
}

/// 会话目录：全部会话的行与目录的订阅者。
#[derive(Default)]
pub(crate) struct Catalog {
    rows: Mutex<Rows>,
    watchers: Mutex<Vec<mpsc::UnboundedSender<()>>>,
    /// 正文搜索的索引：会话的变化都经过这里，记下的、别的进程写的与删掉的由目录转告它。
    pub(crate) search: SessionSearch,
}

#[derive(Default)]
struct Rows {
    entries: HashMap<String, Entry>,
    /// 日志文件 → 会话 id：取快照时据此认出扫到的文件。
    files: HashMap<PathBuf, String>,
    /// 与磁盘对过至少一次。
    loaded: bool,
}

struct Entry {
    header: Header,
    fold: Fold,
    /// 日志文件与折到的那一刻的戳；还没落盘的新会话没有文件，戳读不到时为 None（下次取快照时重读）。
    file: Option<(PathBuf, Option<Stamp>)>,
}

impl Catalog {
    /// 目录变了：通知订阅者重新取快照。
    pub(crate) fn changed(&self) {
        self.watchers
            .lock()
            .unwrap()
            .retain(|watcher| watcher.send(()).is_ok());
    }

    pub(crate) fn watch(&self) -> mpsc::UnboundedReceiver<()> {
        let (sender, receiver) = mpsc::unbounded_channel();
        self.watchers.lock().unwrap().push(sender);
        receiver
    }

    /// 本进程刚给会话记下事件：`events` 是记下之后它的整个日志（seq 即下标），从这一行折到的地方接着折，取写句柄时
    /// 读到的别的进程写的事件因此也折得进来。`log` 是已经落盘的日志文件；新建、还没落盘的会话 `events` 为空、没有 `log`。
    /// 目录里这一行变了时通知订阅者。
    pub(crate) fn observe(&self, header: &Header, events: &[Event], log: Option<&Path>) {
        let stamp = log.and_then(Stamp::of);
        let (changed, from) = {
            let mut rows = self.rows.lock().unwrap();
            let Rows { entries, files, .. } = &mut *rows;
            let entry = entries.entry(header.id.clone()).or_insert_with(|| Entry {
                header: header.clone(),
                fold: Fold::default(),
                file: None,
            });
            let before = (!entry.fold.is_empty()).then(|| row(entry));
            let from = (entry.fold.next_seq as usize).min(events.len());
            for event in &events[from..] {
                entry.fold.apply(event);
            }
            if let Some(log) = log {
                entry.file = Some((log.to_path_buf(), stamp));
                files.insert(log.to_path_buf(), header.id.clone());
            }
            let changed = entry.header.origin.is_none() && before.as_ref() != Some(&row(entry));
            (changed, from)
        };
        if let Some(log) = log {
            self.search.recorded(header, &events[from..], log, stamp);
        }
        if changed {
            self.changed();
        }
    }

    /// 会话从内存卸下：还没落盘的新会话随之没了，去掉它的行（同 0.12 释放会话时从会话列表去掉）；落了盘的照旧留着。
    pub(crate) fn unloaded(&self, id: &str) {
        let removed = {
            let mut rows = self.rows.lock().unwrap();
            let unwritten = rows
                .entries
                .get(id)
                .is_some_and(|entry| entry.file.is_none());
            unwritten && rows.entries.remove(id).is_some()
        };
        if removed {
            self.changed();
        }
    }

    /// 按增量刷新的索引返回全部会话头（含子 agent 与未落盘会话），避免删除等操作反复全盘重读日志。
    pub(crate) fn headers(&self, store: &SessionStore) -> HashMap<String, Header> {
        self.refresh(store);
        let rows = self.rows.lock().unwrap();
        rows.entries
            .iter()
            .map(|(id, entry)| (id.clone(), entry.header.clone()))
            .collect()
    }

    /// 按磁盘文件戳增量同步目录索引：重读新增或变化过的会话文件，并剔除磁盘上已删除的会话。
    fn refresh(&self, store: &SessionStore) {
        let scanned = store.scan();
        let stale: Vec<(PathBuf, Stamp)> = {
            let rows = self.rows.lock().unwrap();
            scanned
                .iter()
                .filter(|scanned| {
                    let known = rows
                        .files
                        .get(&scanned.log)
                        .and_then(|id| rows.entries.get(id))
                        .and_then(|entry| entry.file.as_ref())
                        .and_then(|(_, stamp)| *stamp);
                    known != Some(scanned.stamp)
                })
                .map(|scanned| (scanned.log.clone(), scanned.stamp))
                .collect()
        };
        let changed = !stale.is_empty();
        // 读盘在锁外：首次全量读要花一些时间，不挡住记事件
        let loaded: Vec<_> = stale
            .into_iter()
            .filter_map(|(log, stamp)| match store.load(&log) {
                Ok(loaded) => Some((log, stamp, loaded)),
                Err(error) => {
                    tracing::warn!(path = %log.display(), "skipped session in catalog: {error:#}");
                    None
                }
            })
            .collect();
        let mut rows = self.rows.lock().unwrap();
        let Rows { entries, files, .. } = &mut *rows;
        for (log, stamp, loaded) in loaded {
            let fold = Fold::of(&loaded.events);
            let id = loaded.header.id.clone();
            match entries.get_mut(&id) {
                // 读盘之后本进程又记了事件：内存里的更新，留着它，戳留空让下次再核对
                Some(entry) if entry.fold.next_seq > fold.next_seq => {
                    entry.file = Some((log.clone(), None));
                }
                _ => {
                    entries.insert(
                        id.clone(),
                        Entry {
                            header: loaded.header,
                            fold,
                            file: Some((log.clone(), Some(stamp))),
                        },
                    );
                }
            }
            files.insert(log, id);
        }
        // 文件不在了的会话从目录里去掉；还没落盘的新会话留着
        let present: HashSet<&PathBuf> = scanned.iter().map(|scanned| &scanned.log).collect();
        entries.retain(|_, entry| {
            entry
                .file
                .as_ref()
                .is_none_or(|(log, _)| present.contains(log))
        });
        let gone: Vec<String> = files
            .extract_if(|log, _| !present.contains(log))
            .map(|(_, id)| id)
            .collect();
        rows.loaded = true;
        drop(rows);
        if !gone.is_empty() {
            self.search.removed(gone);
        }
        if changed {
            self.search.rescan();
        }
    }

    /// 正文搜索在哪些会话里找：用户自己的会话，去掉子 agent 的、外部应用不列出的与 `archived` 里的，按更新时间从新到旧。
    /// 只读内存，不核对磁盘：搜索每输入几个字就来一次，别的进程的改动由目录的订阅带进来。
    pub(crate) fn searchable(
        &self,
        store: &SessionStore,
        archived: &HashSet<String>,
    ) -> Vec<Searchable> {
        if !self.rows.lock().unwrap().loaded {
            self.refresh(store);
        }
        let rows = self.rows.lock().unwrap();
        let mut listed: Vec<(&String, &Entry)> = rows
            .entries
            .iter()
            .filter(|(id, entry)| {
                entry.header.origin.is_none()
                    && entry.fold.app.as_ref().is_none_or(|app| app.listed)
                    && !archived.contains(*id)
            })
            .collect();
        listed.sort_by_key(|(_, entry)| std::cmp::Reverse(entry.fold.updated_at(&entry.header)));
        listed
            .into_iter()
            .map(|(id, entry)| Searchable {
                id: id.clone(),
                title: entry.fold.title.clone(),
            })
            .collect()
    }

    /// 目录的快照：顶层会话，按排序时间从新到旧。先核对磁盘，重读别的进程写过的会话。
    pub(crate) fn snapshot(&self, store: &SessionStore) -> Vec<CatalogRow> {
        self.refresh(store);
        let rows = self.rows.lock().unwrap();
        // 排序同 0.12 会话控制器的列表：排序时间从新到旧；相同时按会话查询的顺序，建立时间从新到旧、再按 id（0.12 用
        // localeCompare，id 只有小写字母、数字与连字符，与按字节比的结果相同）
        let mut listed: Vec<&Entry> = rows
            .entries
            .values()
            .filter(|entry| entry.header.origin.is_none())
            .collect();
        listed.sort_by(|a, b| {
            b.fold
                .updated_at(&b.header)
                .cmp(&a.fold.updated_at(&a.header))
                .then(b.header.created_at.cmp(&a.header.created_at))
                .then(a.header.id.cmp(&b.header.id))
        });
        listed.into_iter().map(row).collect()
    }

    /// 找出在 `now_ms` 时刻、窗口 `window_ms` 内因网络错误失败且用户未后续操作过的顶层候选会话 id（按失败时间从新到旧）。
    pub(crate) fn network_retry_candidates(
        &self,
        store: &SessionStore,
        now_ms: u64,
        window_ms: u64,
    ) -> Vec<String> {
        self.refresh(store);
        let rows = self.rows.lock().unwrap();
        let mut candidates: Vec<(u64, String)> = rows
            .entries
            .values()
            .filter(|entry| {
                // 排除外部应用建的只读不列出对话，只自动重试用户自己的或可编辑对话。
                !entry
                    .fold
                    .app
                    .as_ref()
                    .is_some_and(|app| !app.listed && !app.editable)
            })
            .filter_map(|entry| {
                let failure =
                    entry
                        .fold
                        .network_failure
                        .eligible(&entry.header, now_ms, window_ms)?;
                Some((failure.failed_at, entry.header.id.clone()))
            })
            .collect();
        candidates.sort_by(|a, b| b.0.cmp(&a.0).then(a.1.cmp(&b.1)));
        candidates.into_iter().map(|(_, id)| id).collect()
    }
}

/// 目录的一行：界面的会话列表（`CatalogSession`）与插件列会话（0.12 的 remote-control）读同一份。项目、归档与置顶
/// 不在这里，它们记在工作区登记里，由用的一方按登记合成（同 0.12 界面合成目录）。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogRow {
    pub id: String,
    pub title: Option<String>,
    /// 现在的工作目录：最后一次换到的，没换过时是会话头的。
    pub cwd: Option<String>,
    /// 排序时间（毫秒）：会话头的建立时间与最后一次用户提问取较大的，已安排任务的投递不算提问。
    pub updated_at: u64,
    /// 最后一次的模型选择 `{providerName, model, reasoningEffort?}`；开着 Orchestrator 模式时 `model` 是目录里的
    /// Orchestrator 项（crate::orchestrator::model_id），不带推理强度。
    pub model: Option<Value>,
    /// 界面的权限模式（`request`、`autoReview`、`full`）；推导出的预设界面不提供时为 None。
    pub permission_mode: Option<&'static str>,
    pub web_search_enabled: bool,
    pub data_source_selections: Vec<Value>,
    /// 上下文用量 `{activeContextTokens, modelContextWindow}`（界面的 contextUsageOf）。
    pub context_usage: Option<Value>,
    /// 分叉出它的会话（界面的侧聊分组用）。
    pub parent_session_id: Option<String>,
    /// 还没开始过一轮（0.12 会话列表的 `blank`）：remote-control 不列这样的会话，界面照常列出。
    pub blank: bool,
    /// 建它的外部应用（[`SessionApp`]）；用户自己建的为 None。
    pub app: Option<SessionApp>,
    /// 会话用的 Agent 预设（crate::presets）：第一轮之前换过的取换成的，否则是会话头的；旧会话没记时为 None。
    pub agent_preset: Option<String>,
    /// 最近一轮的结束（`turn/end`）：界面据此与工作区登记里的已读时间算未读与出错
    /// 。分叉继承来、比会话头还早的不算；没结束过一轮时为 None。
    pub last_turn_end: Option<TurnEnd>,
}

/// 一轮的结束：时间（毫秒）与原因（`turn/end` 的 `reason.kind`：completed、max-tokens、aborted、blocked、error、interrupted）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnEnd {
    pub at: u64,
    pub reason: String,
}

/// 一个会话的折叠状态：目录一行要的全部列。
#[derive(Debug, Clone, Default)]
pub(crate) struct Fold {
    /// 下一个要折的事件的 seq。
    next_seq: u64,
    title: Option<String>,
    /// 最后一次换到的工作目录（`working-directory/change`）。
    cwd: Option<String>,
    /// 最后一次的模型选择（`model/selection`）。
    model: Option<Value>,
    /// 开着 Orchestrator 模式时，选的是路由上的哪一对模型（crate::orchestrator 的选择事件里那一对的 id）。
    orchestrator: Option<String>,
    /// 第一轮之前换成的 Agent 预设（`agent-preset/selected`）。
    agent_preset: Option<String>,
    knobs: Knobs,
    /// 联网搜索开关：最后一条是布尔值的记录（ftaiWebSearch 投影）。
    web_search: Option<bool>,
    /// 最后一条数据源记录的勾选（ftaiDataSources 投影，读的时候再规整）。
    data_sources: Option<Value>,
    /// 最后一次用户提问的时间（sessionListMetadata 的 `lastPromptAt`）。
    last_prompt_at: Option<u64>,
    /// 开始过一轮（sessionListMetadata 的 `blank` 取反）。
    started: bool,
    /// 最后一条读得出的来源记录（[`APP_RECORD`]）。
    app: Option<SessionApp>,
    /// 最近一条 `turn/end`。
    last_turn_end: Option<TurnEnd>,
    /// 网络错误失败与自动重试资格状态。
    network_failure: crate::network_retry::NetworkFailureState,
    pressure: Pressure,
}

impl Fold {
    pub(crate) fn of(events: &[Event]) -> Fold {
        let mut fold = Fold::default();
        for event in events {
            fold.apply(event);
        }
        fold
    }

    fn is_empty(&self) -> bool {
        self.next_seq == 0
    }

    pub(crate) fn apply(&mut self, event: &Event) {
        if event.seq < self.next_seq {
            return;
        }
        self.next_seq = event.seq + 1;
        let data = &event.data;
        match event.kind.as_str() {
            "session/title" => {
                if let Some(title) = data["title"].as_str() {
                    self.title = Some(title.to_owned());
                }
            }
            crate::presets::SELECTED_EVENT => {
                if let Some(preset) = data["agentPreset"].as_str() {
                    self.agent_preset = Some(preset.to_owned());
                }
            }
            "working-directory/change" => {
                if let Some(cwd) = data["cwd"].as_str() {
                    self.cwd = Some(cwd.to_owned());
                }
            }
            "model/selection" => self.model = Some(data.clone()),
            crate::orchestrator::SELECTION_EVENT => {
                self.orchestrator = data["pair"]["id"].as_str().map(str::to_owned);
            }
            WEB_SEARCH_RECORD => {
                if let Some(enabled) = data["enabled"].as_bool() {
                    self.web_search = Some(enabled);
                }
            }
            DATA_SOURCES_RECORD => self.data_sources = Some(data["selections"].clone()),
            APP_RECORD => {
                if let Some(app) = SessionApp::from_record(data) {
                    self.app = Some(app);
                }
            }
            "user/message" if data["source"]["kind"] == "user" => {
                self.last_prompt_at = Some(event.time)
            }
            "turn/start" => self.started = true,
            "turn/end" => {
                self.last_turn_end = Some(TurnEnd {
                    at: event.time,
                    reason: data["reason"]["kind"]
                        .as_str()
                        .unwrap_or("completed")
                        .to_owned(),
                })
            }
            _ => {}
        }
        self.knobs.apply(event);
        self.network_failure.apply(event);
        self.pressure.apply(event);
    }

    /// 排序用的时间（0.12 的 `max(createdAt, lastPromptAt ?? 0)`）：分叉出的会话继承的提问比会话头早，取会话头的时间。
    pub(crate) fn updated_at(&self, header: &Header) -> u64 {
        header.created_at.max(self.last_prompt_at.unwrap_or(0))
    }
}

/// 上下文用量的折叠（0.12 的 `token-meter` 的 `contextPressure`，状态版本 5）。
///
/// - 最近一次回复报的用量（输入加缓存读写，不算输出）是分子，最近一条 `request/context` 的窗口是分母。
/// - 用量只在请求时才有，看不到之后新增的内容与压缩：另记表层的启发式估算总量，取用量时记下当时的总量，
///   下一次请求的预计占用是用量加上此后总量的变化。
/// - 压缩与修剪先记被替换那段的影子定价（`compaction/summary`、`compaction/prune`），紧接着的替换按它扣减；没有影子定价的
///   替换不改总量（有界的状态还原不出被替换的那段）。
#[derive(Debug, Clone, Default)]
struct Pressure {
    context_window: Option<u64>,
    /// 最近一次的用量；用量的输入不是数字时为 None，同 0.12 算出 NaN、目录里不显示。
    pressure_tokens: Option<u64>,
    surface_tokens: i64,
    /// 取用量时的表层总量。
    sampled_surface_tokens: Option<i64>,
    claim: Option<Claim>,
    /// 替换与紧邻的影子定价对不上（0.12 在这里抛错，这一列失效）：目录不再给出上下文用量。
    failed: bool,
}

#[derive(Debug, Clone, Copy)]
struct Claim {
    start: u64,
    end: u64,
    tokens: i64,
}

impl Pressure {
    fn apply(&mut self, event: &Event) {
        if self.failed {
            return;
        }
        let Some((delta, claim)) = self.surface_delta(event) else {
            tracing::warn!(
                seq = event.seq,
                "context usage: a surface replacement has no adjacent shadow price"
            );
            self.failed = true;
            return;
        };
        if event.kind == "request/context" {
            self.context_window = event.data["contextWindow"].as_u64();
        }
        // 用量在这条事件计入表层之前取样：一条回复对照的是它自己的请求看到的表层
        if let Some(usage) = usage_of(event) {
            self.pressure_tokens = usage["inputTokens"].as_u64().map(|input| {
                input
                    + usage["cacheReadTokens"].as_u64().unwrap_or(0)
                    + usage["cacheWriteTokens"].as_u64().unwrap_or(0)
            });
            self.sampled_surface_tokens = Some(self.surface_tokens);
        }
        self.surface_tokens += delta;
        self.claim = claim;
    }

    /// 一条事件对表层总量的改变与之后的影子定价（0.12 的 foldSurfaceProjection）；替换与影子定价对不上时为 None。
    fn surface_delta(&self, event: &Event) -> Option<(i64, Option<Claim>)> {
        if matches!(
            event.kind.as_str(),
            "compaction/summary" | "compaction/prune"
        ) {
            let range = &event.data["shadowedRange"];
            let claim = Claim {
                start: range["start"].as_u64().unwrap_or(0),
                end: range["end"].as_u64().unwrap_or(0),
                tokens: event.data["shadowedTokenCount"].as_i64().unwrap_or(0),
            };
            return Some((0, Some(claim)));
        }
        let Some(op) = &event.surface_op else {
            return Some((0, None));
        };
        let tokens = crate::meter::price(event) as i64;
        match (op, self.claim) {
            (SurfaceOp::Append, _) => Some((tokens, None)),
            (SurfaceOp::Replace { .. }, None) => Some((0, None)),
            (SurfaceOp::Replace { start_seq, end_seq }, Some(claim)) => (claim.start == *start_seq
                && claim.end == *end_seq)
                .then_some((tokens - claim.tokens, None)),
        }
    }

    /// 投影的视图（0.12 的 wire view）：窗口、用量与预计占用，没有的不给；失效时为 None。
    fn view(&self) -> Option<Map<String, Value>> {
        if self.failed {
            return None;
        }
        let mut view = Map::new();
        if let Some(window) = self.context_window {
            view.insert("contextWindow".into(), window.into());
        }
        if let Some(pressure) = self.pressure_tokens {
            view.insert("pressureTokens".into(), pressure.into());
            if let Some(sampled) = self.sampled_surface_tokens {
                let projected = (pressure as i64 + self.surface_tokens - sampled).max(0);
                view.insert("projectedTokens".into(), projected.into());
            }
        }
        Some(view)
    }

    /// 目录的 `contextUsage`（界面的 contextUsageOf）：下一次请求的预计占用，没有时取上次请求报的；都不是正数时为 None。
    fn usage(&self) -> Option<Value> {
        let view = self.view()?;
        let positive = |key: &str| view.get(key).and_then(Value::as_u64).filter(|n| *n > 0);
        let tokens = positive("projectedTokens").or(positive("pressureTokens"))?;
        Some(json!({
            "activeContextTokens": tokens,
            "modelContextWindow": positive("contextWindow"),
        }))
    }
}

/// 一条回复报的用量（0.12 的 usageOf）：`assistant/message` 的 `usage`，没有时取流式记录里最后一个用量块。
fn usage_of(event: &Event) -> Option<&Value> {
    if event.kind == "assistant/message"
        && let Some(usage) = event.data.get("usage").filter(|usage| !usage.is_null())
    {
        return Some(usage);
    }
    if event.kind != "assistant/message" && event.kind != "assistant/attempt" {
        return None;
    }
    event.data["stream"]
        .as_array()?
        .iter()
        .rev()
        .find(|record| record["type"] == "chunk" && record["chunk"]["type"] == "usage")
        .map(|record| &record["chunk"]["usage"])
}

/// 目录里的一行（`HostSession` 的会话部分）。项目、归档与置顶由界面按工作区登记合成。
fn row(entry: &Entry) -> CatalogRow {
    let Entry { header, fold, .. } = entry;
    let model = fold.model.as_ref().map(|data| {
        // 开着 Orchestrator 模式的会话，界面选着的是目录里的 Orchestrator 项，不是它的规划模型
        if let Some(entry) = &fold.orchestrator {
            return json!({ "providerName": data["provider"], "model": crate::orchestrator::model_id(entry) });
        }
        let mut model = json!({ "providerName": data["provider"], "model": data["model"] });
        if let Some(effort) = data.get("reasoningEffort") {
            model["reasoningEffort"] = effort.clone();
        }
        model
    });
    // 界面的三种权限模式按推导出的当前预设（同 0.12 的 `permissions` 投影）；workspace-write 与 custom 界面不提供
    let permission_mode = match fold.knobs.derive() {
        "read-only" => Some("request"),
        "guardian" => Some("autoReview"),
        "danger-full-access" => Some("full"),
        _ => None,
    };
    CatalogRow {
        id: header.id.clone(),
        title: fold.title.clone(),
        cwd: fold.cwd.clone().or_else(|| header.cwd.clone()),
        updated_at: fold.updated_at(header),
        model,
        permission_mode,
        web_search_enabled: fold.web_search.unwrap_or(true),
        data_source_selections: fold
            .data_sources
            .as_ref()
            .map(data_source_selections)
            .unwrap_or_default(),
        context_usage: fold.pressure.usage(),
        parent_session_id: header.parent_session.clone(),
        blank: !fold.started,
        app: fold.app.clone(),
        agent_preset: fold
            .agent_preset
            .clone()
            .or_else(|| header.agent_preset.clone()),
        last_turn_end: fold
            .last_turn_end
            .clone()
            .filter(|end| end.at >= header.created_at),
    }
}

/// 数据源勾选（@ftai/plugin-data-sources 的 normalizeSelections）：只收 id 合规的条目，同一个数据源只留第一条，分类去重。
fn data_source_selections(raw: &Value) -> Vec<Value> {
    let safe = |id: &str| {
        let mut chars = id.chars();
        chars
            .next()
            .is_some_and(|first| first.is_ascii_alphanumeric())
            && chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    };
    let mut seen = HashSet::new();
    let mut selections = Vec::new();
    for entry in raw.as_array().into_iter().flatten() {
        let Some(source_id) = entry["sourceId"].as_str() else {
            continue;
        };
        if !entry.is_object() || !safe(source_id) || !seen.insert(source_id.to_owned()) {
            continue;
        }
        match entry.get("categoryIds") {
            None | Some(Value::Null) => selections.push(json!({ "sourceId": source_id })),
            Some(Value::Array(ids)) => {
                let mut categories: Vec<&str> = Vec::new();
                for id in ids.iter().filter_map(Value::as_str) {
                    if !categories.contains(&id) {
                        categories.push(id);
                    }
                }
                selections.push(json!({ "sourceId": source_id, "categoryIds": categories }));
            }
            Some(_) => {}
        }
    }
    selections
}

#[cfg(test)]
mod tests;
