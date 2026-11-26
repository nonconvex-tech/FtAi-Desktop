//! 记忆整理引擎：面向手动预览审阅（设置页）与后台定期自动整理（克制门禁）共用同一套模型整理与落盘逻辑。
//!
//! - **只整理记忆库**：读取目标库的 `MEMORY.md` 与全部 `<name>.md`，不读取业务代码、不污染用户对话列表；
//! - **结构化计划 + 本地校验**：模型输出严格 JSON（`upserts`、`deletes`、`summary`），经与 `store.rs` 一致的规则校验；
//! - **先备份再落盘**：持有 `MemoryStore` 目录锁，先核对内容指纹防止覆盖并发写入，再备份到 `$FTAI_HOST_HOME/memory-backups/`，
//!   随后批量应用；后台自动整理额外带有净删除比例熔断。

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use ftai_agent::generate::Generator;
use ftai_atomic_write::{WriteOptions, write_file_atomic};
use ftai_ext::{GenerateRequest, RequestMessage, UserContent};
use ftai_llm::routes::ModelRoutes;
use futures::StreamExt;
use futures::stream::BoxStream;
use serde::Deserialize;
use serde_json::Value;

use crate::format::{
    INDEX_FILENAME, IndexEntry, MemoryDocument, MemoryType, render_memory, validate_memory_name,
};
use crate::manage::{
    ConsolidationApplyResult, ConsolidationDeletePreview, ConsolidationPreview,
    ConsolidationUpsertPreview, MemoryScope,
};
use crate::state::ScopeConsolidationStats;
use crate::store::{
    StoreStats, WriteAction, WriteMemoryRequest, check_root, read_entries, write as store_write,
};

const FILE_MODE: u32 = 0o600;
const DIRECTORY_MODE: u32 = 0o700;
const MAX_OUTPUT_TOKENS: u32 = 8192;
const FNV_OFFSET_BASIS: u64 = 0xcbf2_9ce4_8422_2325;
const FNV_PRIME: u64 = 0x0000_0100_0000_01b3;

/// 给模型的整理系统提示词（英文，无禁用词与未声明工具名，由 `model_visible.rs` 守卫检查）。
pub const CONSOLIDATION_SYSTEM_PROMPT: &str = r#"You consolidate a persistent memory store to keep it accurate, concise, and free of duplicates.

Goals:
1. Merge duplicate or fragmented memories covering the same topic into one clear entry, and delete the redundant entries.
2. Resolve direct contradictions by keeping the newer or more specific fact.
3. Delete clearly expired one-off dates, obsolete temporary task notes, or empty filler entries.
4. Keep every durable user preference, valid constraint, and useful external reference intact. Never invent new facts.
5. Do not propose or create skills or workflows; only organize existing memories.

Output rules:
- Return ONLY a single valid JSON object with no surrounding prose:
  {
    "upserts": [
      {
        "name": "kebab-case-name",
        "title": "Short single-line title without square brackets",
        "description": "One-line relevance hook (<= 512 bytes)",
        "memory_type": "user" | "feedback" | "project" | "reference",
        "content": "Clean durable Markdown body",
        "why": "Required for feedback and project memories",
        "how_to_apply": "Required for feedback and project memories"
      }
    ],
    "deletes": [
      { "name": "existing-name", "reason": "Brief reason for removal" }
    ],
    "summary": "One concise sentence describing what changed (empty string if no changes)."
  }
- Only include entries that actually change in `upserts` or `deletes`. If the store is already clean, return `{"upserts":[],"deletes":[],"summary":""}`.
- Every `name` must be 1-80 bytes of lowercase ASCII letters, digits, and single hyphens (`memory` is reserved).
- A name in `deletes` must exist in the current store and must not also appear in `upserts`.
- Never include secrets, tokens, or unrequested sensitive personal data."#;

/// 整理模型的最小抽象（真实宿主使用 `ftai_agent::generate::Generator`，测试可替换）。
pub trait ConsolidationModel: Send + Sync {
    fn stream(&self, request: GenerateRequest) -> BoxStream<'static, Value>;
}

impl ConsolidationModel for Generator {
    fn stream(&self, request: GenerateRequest) -> BoxStream<'static, Value> {
        Generator::stream(self, request)
    }
}

/// 定期整理门禁与运行参数。
#[derive(Debug, Clone, Copy)]
pub struct ConsolidationPolicy {
    /// 常规冷却期：7 天。
    pub cooldown_ms: u64,
    /// 容量高压线：180 KiB，超过后缩短冷却期。
    pub pressure_bytes: u64,
    /// 高压冷却期：24 小时。
    pub pressure_cooldown_ms: u64,
    /// 至少达到该条目数才触发自动整理。
    pub min_entries: usize,
    /// 距上次整理至少累计该次数写入才触发自动整理。
    pub min_writes: u32,
    /// 后台自动整理允许的最大净删除比例（防止误清）。
    pub max_auto_delete_ratio: f64,
    /// 写入后延迟多久检查自动整理（防抖）。
    pub idle_delay: Duration,
    /// 单次整理模型调用超时。
    pub timeout: Duration,
    /// 模型输出不合 JSON 契约时的最大尝试次数。
    pub max_attempts: u32,
    /// 每个库最多保留的备份份数。
    pub max_backups: usize,
}

impl Default for ConsolidationPolicy {
    fn default() -> Self {
        Self {
            cooldown_ms: 7 * 24 * 60 * 60 * 1000,
            pressure_bytes: 180 * 1024,
            pressure_cooldown_ms: 24 * 60 * 60 * 1000,
            min_entries: 6,
            min_writes: 5,
            max_auto_delete_ratio: 0.40,
            idle_delay: Duration::from_secs(30),
            timeout: Duration::from_secs(90),
            max_attempts: 2,
            max_backups: 5,
        }
    }
}

/// 整理错误分类。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ConsolidationError {
    /// 没有可用模型路由。
    NoModel,
    /// 整理预览不存在或已过期。
    PreviewNotFound,
    /// 预览期间记忆库已被修改，为防覆盖要求重新预览。
    StalePreview,
    /// 后台自动整理触发净删除比例安全熔断。
    SafetyLimitExceeded(String),
    /// 模型调用超时或失败、输出无法解析等。
    Failed(String),
}

impl std::fmt::Display for ConsolidationError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ConsolidationError::NoModel => {
                f.write_str("no model route is currently available for memory consolidation")
            }
            ConsolidationError::PreviewNotFound => {
                f.write_str("consolidation preview was not found or has already been applied")
            }
            ConsolidationError::StalePreview => {
                f.write_str("memories changed while reviewing; run consolidation again")
            }
            ConsolidationError::SafetyLimitExceeded(detail) => {
                write!(
                    f,
                    "automatic consolidation aborted by safety guard: {detail}"
                )
            }
            ConsolidationError::Failed(detail) => f.write_str(detail),
        }
    }
}

impl std::error::Error for ConsolidationError {}

/// 判断某记忆库是否满足后台定期自动整理的克制门禁。
pub fn should_auto_consolidate(
    stats: &StoreStats,
    scope_stats: &ScopeConsolidationStats,
    now_ms: u64,
    policy: &ConsolidationPolicy,
) -> bool {
    if stats.entry_count < policy.min_entries {
        return false;
    }
    if scope_stats.writes_since_last_consolidation < policy.min_writes {
        return false;
    }
    let elapsed = scope_stats
        .last_consolidated_at
        .map_or(u64::MAX, |last| now_ms.saturating_sub(last));
    let required_cooldown = if stats.total_bytes >= policy.pressure_bytes {
        policy.pressure_cooldown_ms
    } else {
        policy.cooldown_ms
    };
    elapsed >= required_cooldown
}

/// 当前时间戳（Unix 毫秒）。
pub fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

/// 选一个可用模型用于整理：优先默认模型，否则取首个带模型的路由，并选用最低推理档位。
pub fn select_model(routes: &ModelRoutes) -> Option<(String, String, Option<String>)> {
    if let Some(default) = routes.default_model()
        && let Some(resolved) = routes.resolve(&default.provider, &default.model)
    {
        let effort = resolved.model.reasoning_efforts.first().cloned();
        return Some((default.provider, default.model, effort));
    }
    for route in routes.routes() {
        for model in route.models {
            if let Some(resolved) = routes.resolve(&route.provider, &model.id) {
                let effort = resolved.model.reasoning_efforts.first().cloned();
                return Some((route.provider, model.id, effort));
            }
        }
    }
    None
}

/// 单条记忆的快照。
#[derive(Debug, Clone)]
pub struct SnapshotFile {
    pub entry: IndexEntry,
    pub raw_content: String,
    pub modified_at_secs: Option<u64>,
}

/// 某个记忆目录的完整快照与内容指纹。
#[derive(Debug, Clone)]
pub struct StoreSnapshot {
    pub entries: Vec<SnapshotFile>,
    pub raw_index: Option<String>,
    pub fingerprint: String,
}

fn fnv1a_bytes(parts: &[&[u8]]) -> String {
    let mut hash = FNV_OFFSET_BASIS;
    for part in parts {
        for &byte in *part {
            hash = (hash ^ u64::from(byte)).wrapping_mul(FNV_PRIME);
        }
        hash = (hash ^ 0xff).wrapping_mul(FNV_PRIME);
    }
    format!("{hash:016x}")
}

/// 读取一个记忆目录的完整快照与内容指纹。
pub fn read_snapshot(root: &Path) -> anyhow::Result<StoreSnapshot> {
    if !check_root(root)? {
        return Ok(StoreSnapshot {
            entries: Vec::new(),
            raw_index: None,
            fingerprint: fnv1a_bytes(&[]),
        });
    }
    let (entries, raw_index) = read_entries(root)?;
    let mut files = Vec::with_capacity(entries.len());
    let mut hash_inputs: Vec<Vec<u8>> = Vec::with_capacity(entries.len() * 2 + 1);
    if let Some(index) = &raw_index {
        hash_inputs.push(index.as_bytes().to_vec());
    }
    for entry in entries {
        let path = root.join(format!("{}.md", entry.name));
        let (raw_content, modified_at_secs) = match fs::symlink_metadata(&path) {
            Ok(meta) if meta.is_file() && !meta.file_type().is_symlink() => {
                let text = String::from_utf8_lossy(&fs::read(&path)?).into_owned();
                let mtime = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_secs());
                (text, mtime)
            }
            _ => (String::new(), None),
        };
        hash_inputs.push(entry.name.as_bytes().to_vec());
        hash_inputs.push(raw_content.as_bytes().to_vec());
        files.push(SnapshotFile {
            entry,
            raw_content,
            modified_at_secs,
        });
    }
    let slices: Vec<&[u8]> = hash_inputs.iter().map(Vec::as_slice).collect();
    Ok(StoreSnapshot {
        entries: files,
        raw_index,
        fingerprint: fnv1a_bytes(&slices),
    })
}

/// 校验通过的整理计划。
#[derive(Debug, Clone)]
pub struct ValidatedUpsert {
    pub name: String,
    pub is_new: bool,
    pub title: String,
    pub description: String,
    pub memory_type: MemoryType,
    pub content: String,
    pub why: Option<String>,
    pub how_to_apply: Option<String>,
}

#[derive(Debug, Clone)]
pub struct ValidatedDelete {
    pub name: String,
    pub title: Option<String>,
    pub reason: String,
}

#[derive(Debug, Clone)]
pub struct ValidatedPlan {
    pub scope: MemoryScope,
    pub root: PathBuf,
    pub scope_key: String,
    pub fingerprint: String,
    pub existing_count: usize,
    pub summary: String,
    pub upserts: Vec<ValidatedUpsert>,
    pub deletes: Vec<ValidatedDelete>,
}

impl ValidatedPlan {
    pub fn has_changes(&self) -> bool {
        !self.upserts.is_empty() || !self.deletes.is_empty()
    }

    pub fn to_preview(&self, preview_id: String) -> ConsolidationPreview {
        let touched: HashSet<&str> = self
            .upserts
            .iter()
            .filter(|item| !item.is_new)
            .map(|item| item.name.as_str())
            .chain(self.deletes.iter().map(|item| item.name.as_str()))
            .collect();
        ConsolidationPreview {
            preview_id,
            scope: self.scope,
            summary: self.summary.clone(),
            upserts: self
                .upserts
                .iter()
                .map(|item| ConsolidationUpsertPreview {
                    name: item.name.clone(),
                    action: if item.is_new {
                        "create".to_owned()
                    } else {
                        "update".to_owned()
                    },
                    title: item.title.clone(),
                    description: item.description.clone(),
                    memory_type: item.memory_type.as_str().to_owned(),
                    content: item.content.clone(),
                    why: item.why.clone(),
                    how_to_apply: item.how_to_apply.clone(),
                })
                .collect(),
            deletes: self
                .deletes
                .iter()
                .map(|item| ConsolidationDeletePreview {
                    name: item.name.clone(),
                    title: item.title.clone(),
                    reason: item.reason.clone(),
                })
                .collect(),
            unchanged_count: self.existing_count.saturating_sub(touched.len()),
            has_changes: self.has_changes(),
        }
    }
}

#[derive(Deserialize)]
struct RawPlan {
    #[serde(default)]
    upserts: Vec<RawUpsert>,
    #[serde(default)]
    deletes: Vec<RawDelete>,
    #[serde(default)]
    summary: String,
}

#[derive(Deserialize)]
struct RawUpsert {
    name: String,
    title: String,
    description: String,
    memory_type: MemoryType,
    content: String,
    #[serde(default)]
    why: Option<String>,
    #[serde(default)]
    how_to_apply: Option<String>,
}

#[derive(Deserialize)]
struct RawDelete {
    name: String,
    #[serde(default)]
    reason: String,
}

/// 去掉模型可能包裹的 Markdown 代码块，提取最外层 JSON 对象。
fn extract_json_object(raw: &str) -> &str {
    let trimmed = raw.trim();
    if let Some(start) = trimmed.find('{')
        && let Some(end) = trimmed.rfind('}')
        && end >= start
    {
        return &trimmed[start..=end];
    }
    trimmed
}

/// 解析并校验模型返回的整理 JSON 计划。
pub fn parse_and_validate_plan(
    raw_text: &str,
    scope: MemoryScope,
    root: PathBuf,
    scope_key: String,
    snapshot: &StoreSnapshot,
) -> Result<ValidatedPlan, String> {
    let json_text = extract_json_object(raw_text);
    let parsed: RawPlan =
        serde_json::from_str(json_text).map_err(|error| format!("invalid JSON plan: {error}"))?;

    let existing: HashMap<&str, &SnapshotFile> = snapshot
        .entries
        .iter()
        .map(|file| (file.entry.name.as_str(), file))
        .collect();

    let mut seen_upserts = HashSet::new();
    let mut upserts = Vec::new();
    for item in parsed.upserts {
        let name = item.name.trim().to_owned();
        validate_memory_name(&name).map_err(|error| error.0)?;
        if !seen_upserts.insert(name.clone()) {
            return Err(format!("duplicate upsert for memory '{name}'"));
        }
        let title = item.title.trim().to_owned();
        if title.is_empty() || title.contains(['\r', '\n', '[', ']']) || title.len() > 200 {
            return Err(format!("invalid title for memory '{name}'"));
        }
        let description = item.description.trim().to_owned();
        if description.is_empty() || description.contains(['\r', '\n']) || description.len() > 512 {
            return Err(format!("invalid description for memory '{name}'"));
        }
        let content = item.content.trim().to_owned();
        if content.is_empty() || content.len() > 32 * 1024 {
            return Err(format!("invalid content for memory '{name}'"));
        }
        let why = item
            .why
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty());
        let how_to_apply = item
            .how_to_apply
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty());
        if matches!(item.memory_type, MemoryType::Feedback | MemoryType::Project)
            && (why.is_none() || how_to_apply.is_none())
        {
            return Err(format!(
                "memory '{name}' of type '{}' requires non-empty why and how_to_apply",
                item.memory_type.as_str()
            ));
        }
        if why.as_ref().is_some_and(|s| s.len() > 8 * 1024)
            || how_to_apply.as_ref().is_some_and(|s| s.len() > 8 * 1024)
        {
            return Err(format!("why or how_to_apply exceeds 8 KiB for '{name}'"));
        }

        // 跳过与现有磁盘内容完全一致的无变化条目
        let rendered = render_memory(&MemoryDocument {
            name: &name,
            description: &description,
            memory_type: item.memory_type,
            content: &content,
            why: why.as_deref(),
            how_to_apply: how_to_apply.as_deref(),
        });
        let is_new = match existing.get(name.as_str()) {
            Some(prev) => {
                if prev.entry.title == title
                    && prev.entry.description == description
                    && prev.raw_content == rendered
                {
                    continue;
                }
                false
            }
            None => true,
        };
        upserts.push(ValidatedUpsert {
            name,
            is_new,
            title,
            description,
            memory_type: item.memory_type,
            content,
            why,
            how_to_apply,
        });
    }

    let mut seen_deletes = HashSet::new();
    let mut deletes = Vec::new();
    for item in parsed.deletes {
        let name = item.name.trim().to_owned();
        validate_memory_name(&name).map_err(|error| error.0)?;
        if seen_upserts.contains(&name) {
            return Err(format!(
                "memory '{name}' cannot appear in both upserts and deletes"
            ));
        }
        let Some(prev) = existing.get(name.as_str()) else {
            return Err(format!("delete target '{name}' does not exist"));
        };
        if !seen_deletes.insert(name.clone()) {
            continue;
        }
        deletes.push(ValidatedDelete {
            name,
            title: Some(prev.entry.title.clone()),
            reason: item.reason.trim().to_owned(),
        });
    }

    Ok(ValidatedPlan {
        scope,
        root,
        scope_key,
        fingerprint: snapshot.fingerprint.clone(),
        existing_count: snapshot.entries.len(),
        summary: parsed.summary.trim().to_owned(),
        upserts,
        deletes,
    })
}

/// 组装交给整理模型的用户输入（包含作用域、当前时间、索引与全部记忆正文）。
fn build_user_prompt(
    scope: MemoryScope,
    snapshot: &StoreSnapshot,
    now_ms: u64,
    conservative: bool,
) -> String {
    let scope_label = match scope {
        MemoryScope::Account => "account (cross-project user preferences and general habits)",
        MemoryScope::Project => {
            "project (repository-specific constraints, decisions, and references)"
        }
    };
    let mut out = format!(
        "Scope: {scope_label}\nCurrent Unix timestamp (seconds): {}\nEntries: {}\n",
        now_ms / 1000,
        snapshot.entries.len()
    );
    if conservative {
        out.push_str(
            "Mode: automatic background consolidation — be conservative. Only merge clearly redundant entries and delete unmistakably obsolete temporary notes; when unsure, leave an entry untouched.\n",
        );
    } else {
        out.push_str(
            "Mode: user-requested consolidation — produce a clear, minimal set of merges, updates, and stale removals for the user to review.\n",
        );
    }
    out.push_str("\n=== MEMORY.md ===\n");
    out.push_str(
        snapshot
            .raw_index
            .as_deref()
            .unwrap_or("# Memory index\n\n"),
    );
    out.push_str("\n=== Memory files ===\n");
    for file in &snapshot.entries {
        let age_days = file
            .modified_at_secs
            .map(|ts| (now_ms / 1000).saturating_sub(ts) / 86_400);
        match age_days {
            Some(days) => out.push_str(&format!(
                "\n--- {}.md (title: {}, updated ~{}d ago) ---\n",
                file.entry.name, file.entry.title, days
            )),
            None => out.push_str(&format!(
                "\n--- {}.md (title: {}) ---\n",
                file.entry.name, file.entry.title
            )),
        }
        out.push_str(&file.raw_content);
        if !file.raw_content.ends_with('\n') {
            out.push('\n');
        }
    }
    out
}

/// 读取流式响应的最终文本内容。
async fn collect_final_text(mut stream: BoxStream<'static, Value>) -> Result<String, String> {
    let mut blocks: std::collections::BTreeMap<u64, Value> = std::collections::BTreeMap::new();
    let mut text_deltas = String::new();
    let mut ended = false;
    while let Some(chunk) = stream.next().await {
        match chunk["type"].as_str() {
            Some("block-end") => {
                if let Some(index) = chunk["index"].as_u64() {
                    blocks.insert(index, chunk["block"].clone());
                }
            }
            Some("text-delta") => {
                if let Some(delta) = chunk["delta"].as_str() {
                    text_deltas.push_str(delta);
                }
            }
            Some("error") => {
                let message = chunk["message"]
                    .as_str()
                    .or_else(|| chunk["error"]["message"].as_str())
                    .unwrap_or("model stream error");
                return Err(message.to_owned());
            }
            Some("done") => {
                ended = true;
            }
            _ => {}
        }
    }
    let from_blocks: String = blocks
        .values()
        .filter(|block| block["type"] == "text")
        .filter_map(|block| block["text"].as_str())
        .collect();
    if !from_blocks.is_empty() {
        return Ok(from_blocks);
    }
    if !text_deltas.is_empty() {
        return Ok(text_deltas);
    }
    if ended {
        Err("model returned empty response".to_owned())
    } else {
        Err("model stream ended unexpectedly".to_owned())
    }
}

/// 调用整理模型生成并校验整理计划（契约错误时按 `max_attempts` 重试）。
pub async fn generate_plan(
    model: &dyn ConsolidationModel,
    provider: &str,
    model_id: &str,
    reasoning_effort: Option<String>,
    scope: MemoryScope,
    root: PathBuf,
    scope_key: String,
    snapshot: &StoreSnapshot,
    now_ms: u64,
    conservative: bool,
    policy: &ConsolidationPolicy,
) -> Result<ValidatedPlan, ConsolidationError> {
    if snapshot.entries.is_empty() {
        return Ok(ValidatedPlan {
            scope,
            root,
            scope_key,
            fingerprint: snapshot.fingerprint.clone(),
            existing_count: 0,
            summary: String::new(),
            upserts: Vec::new(),
            deletes: Vec::new(),
        });
    }

    let user_prompt = build_user_prompt(scope, snapshot, now_ms, conservative);
    let mut messages = vec![RequestMessage::User {
        content: vec![UserContent::Text { text: user_prompt }],
    }];
    let attempts = policy.max_attempts.max(1);
    let mut last_error = String::new();

    for attempt in 0..attempts {
        let stream = model.stream(GenerateRequest {
            provider: provider.to_owned(),
            model: model_id.to_owned(),
            system: Some(CONSOLIDATION_SYSTEM_PROMPT.to_owned()),
            messages: messages.clone(),
            max_tokens: Some(MAX_OUTPUT_TOKENS),
            reasoning_effort: reasoning_effort.clone(),
            ..Default::default()
        });
        let text = tokio::time::timeout(policy.timeout, collect_final_text(stream))
            .await
            .map_err(|_| ConsolidationError::Failed("memory consolidation timed out".to_owned()))?
            .map_err(ConsolidationError::Failed)?;

        match parse_and_validate_plan(&text, scope, root.clone(), scope_key.clone(), snapshot) {
            Ok(plan) => return Ok(plan),
            Err(reason) => {
                last_error = reason.clone();
                if attempt + 1 < attempts {
                    messages.push(RequestMessage::User {
                        content: vec![UserContent::Text {
                            text: format!(
                                "Your previous response did not match the JSON contract ({reason}). Return ONLY one valid JSON object matching the schema."
                            ),
                        }],
                    });
                }
            }
        }
    }

    Err(ConsolidationError::Failed(format!(
        "consolidation plan validation failed: {last_error}"
    )))
}

/// 备份目标记忆目录的全部 `.md` 文件到 `<backup_base>/<scope_key>/<now_ms>/`，并裁剪旧备份。
pub fn backup_memory_dir(
    backup_base: &Path,
    scope_key: &str,
    root: &Path,
    now_ms: u64,
    max_backups: usize,
) -> anyhow::Result<Option<PathBuf>> {
    if max_backups == 0 || !check_root(root)? {
        return Ok(None);
    }
    let scope_dir = backup_base.join(scope_key);
    let target_dir = scope_dir.join(format!("{now_ms}"));
    let mut copied = 0usize;
    for entry in fs::read_dir(root)? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if !name.ends_with(".md") {
            continue;
        }
        let path = entry.path();
        let meta = fs::symlink_metadata(&path)?;
        if meta.file_type().is_symlink() || !meta.is_file() {
            continue;
        }
        let bytes = fs::read(&path)?;
        write_file_atomic(
            &target_dir.join(&name),
            &bytes,
            WriteOptions {
                mode: FILE_MODE,
                dir_mode: Some(DIRECTORY_MODE),
            },
        )?;
        copied += 1;
    }
    if copied == 0 {
        return Ok(None);
    }

    // 滚动保留最新 max_backups 份备份
    if let Ok(entries) = fs::read_dir(&scope_dir) {
        let mut dirs: Vec<(String, PathBuf)> = entries
            .filter_map(|entry| entry.ok())
            .filter(|entry| entry.file_type().is_ok_and(|ft| ft.is_dir()))
            .map(|entry| {
                (
                    entry.file_name().to_string_lossy().into_owned(),
                    entry.path(),
                )
            })
            .collect();
        dirs.sort_by(|a, b| a.0.cmp(&b.0));
        if dirs.len() > max_backups {
            for (_, old_path) in &dirs[..dirs.len() - max_backups] {
                let _ = fs::remove_dir_all(old_path);
            }
        }
    }

    Ok(Some(target_dir))
}

/// 在持有 `MemoryStore` 目录锁的阻塞线程中执行：核对指纹 → 比例熔断 → 备份 → 批量写入（失败全量回滚）。
pub fn apply_plan_locked(
    root: &Path,
    backup_base: &Path,
    plan: &ValidatedPlan,
    now_ms: u64,
    max_backups: usize,
    auto_max_delete_ratio: Option<f64>,
) -> Result<ConsolidationApplyResult, ConsolidationError> {
    let current = read_snapshot(root).map_err(|error| {
        ConsolidationError::Failed(format!("failed to read snapshot: {error:#}"))
    })?;
    if current.fingerprint != plan.fingerprint {
        return Err(ConsolidationError::StalePreview);
    }
    if !plan.has_changes() {
        return Ok(ConsolidationApplyResult {
            created: 0,
            updated: 0,
            deleted: 0,
            summary: plan.summary.clone(),
        });
    }

    if let Some(max_ratio) = auto_max_delete_ratio
        && current.entries.len() > 0
    {
        let new_creates = plan.upserts.iter().filter(|u| u.is_new).count();
        let net_removed = plan.deletes.len().saturating_sub(new_creates);
        let ratio = net_removed as f64 / current.entries.len() as f64;
        if ratio > max_ratio {
            return Err(ConsolidationError::SafetyLimitExceeded(format!(
                "proposed net removal {net_removed}/{} ({:.0}%) exceeds {:.0}% guard",
                current.entries.len(),
                ratio * 100.0,
                max_ratio * 100.0
            )));
        }
    }

    backup_memory_dir(backup_base, &plan.scope_key, root, now_ms, max_backups)
        .map_err(|error| ConsolidationError::Failed(format!("backup failed: {error:#}")))?;

    // 记录写入前的原始状态以便中途任一步失败时完整回滚
    let mut originals: HashMap<String, String> = HashMap::new();
    if let Some(index) = &current.raw_index {
        originals.insert(INDEX_FILENAME.to_owned(), index.clone());
    }
    for file in &current.entries {
        originals.insert(format!("{}.md", file.entry.name), file.raw_content.clone());
    }

    let mut created = 0usize;
    let mut updated = 0usize;
    let mut deleted = 0usize;
    let mut touched_files: Vec<String> = Vec::new();

    let result: anyhow::Result<()> = (|| {
        // 先删后写，避免合并时触碰 256 KiB 瞬时上限
        for delete in &plan.deletes {
            let file_name = format!("{}.md", delete.name);
            touched_files.push(file_name);
            store_write(
                root,
                &WriteMemoryRequest::Delete {
                    name: delete.name.clone(),
                },
            )?;
            deleted += 1;
        }
        for upsert in &plan.upserts {
            let file_name = format!("{}.md", upsert.name);
            touched_files.push(file_name);
            let outcome = store_write(
                root,
                &WriteMemoryRequest::Upsert {
                    name: upsert.name.clone(),
                    title: upsert.title.clone(),
                    description: upsert.description.clone(),
                    memory_type: upsert.memory_type,
                    content: upsert.content.clone(),
                    why: upsert.why.clone(),
                    how_to_apply: upsert.how_to_apply.clone(),
                },
            )?;
            match outcome.action {
                WriteAction::Created => created += 1,
                WriteAction::Updated => updated += 1,
                WriteAction::Deleted => {}
            }
        }
        Ok(())
    })();

    if let Err(error) = result {
        // 尽量把改动过的文件与索引退回原状
        let write_opts = WriteOptions {
            mode: FILE_MODE,
            dir_mode: Some(DIRECTORY_MODE),
        };
        for file_name in touched_files {
            let path = root.join(&file_name);
            match originals.get(&file_name) {
                Some(content) => {
                    let _ = write_file_atomic(&path, content.as_bytes(), write_opts);
                }
                None => {
                    let _ = fs::remove_file(&path);
                }
            }
        }
        let index_path = root.join(INDEX_FILENAME);
        match originals.get(INDEX_FILENAME) {
            Some(content) => {
                let _ = write_file_atomic(&index_path, content.as_bytes(), write_opts);
            }
            None => {
                let _ = fs::remove_file(&index_path);
            }
        }
        return Err(ConsolidationError::Failed(format!(
            "failed to apply consolidation plan: {error:#}"
        )));
    }

    Ok(ConsolidationApplyResult {
        created,
        updated,
        deleted,
        summary: plan.summary.clone(),
    })
}
