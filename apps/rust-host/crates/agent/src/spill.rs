//! 溢出存储与超长工具结果的截短（0.12 的 `spill-local`、`spill-policy`；组合同 `base`，`maxInlineTokens` 12500）。
//!
//! - 存储：把完整文本写进临时目录下本进程私有的根（`ftai-spill-XXXXXX`，0700），按会话分子目录，交回给模型看的位置与
//!   取回的提示。glob、grep 超出条数上限时把完整结果存在这里（见 crate::search）。
//! - 截短：工具结果（read 除外）估算超过 12500 个 token 时，完整文本存进来，模型只看到头尾各一半与说明。没有存储服务或
//!   保存失败时保留原文，只记日志（同 0.12：截短是尽力而为，不让工具失败）。
//! - 清理：插件启动时在后台删掉 30 天前的溢出文件，空的会话目录与别的进程留下的空根一并删掉；0.12 留下的
//!   `dsh-spill-XXXXXX` 也照此清理，迁移后没有别的进程会再清它们。只动属于当前用户、别人写不进的目录。
//!
//! 带图片的工具结果不截短（见 [`bound`]）。

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};

use ftai_framework::{Context, PluginSpec, ServiceKey};
use serde_json::json;
use sha2::{Digest, Sha256};

use crate::meter::estimate_content;
use crate::registry::{ToolContent, ToolResult};

pub const SPILL: ServiceKey<SpillStore> = ServiceKey::new("spill");

/// 工具结果超过这么多 token 时截短（0.12 的 `base` 给 `spill-policy` 的 maxInlineTokens）。
const MAX_INLINE_TOKENS: u64 = 12_500;
/// 溢出文件保留的天数（0.12 的 `spill-local` 的 cleanupPeriodDays 默认值）。
const CLEANUP_PERIOD_DAYS: u64 = 30;
/// 本进程新建的根的前缀；清理时另认 0.12 的前缀。
const ROOT_PREFIX: &str = "ftai-spill-";
const LEGACY_ROOT_PREFIX: &str = "dsh-spill-";
/// 给模型的取回提示（同 0.12 的 `spill-local`）。
const RETRIEVAL_HINT: &str = "Use read with offset/limit, or grep this path to search within it.";
/// 头尾之间的省略标记（同 0.12 的 `spill-policy`）。
const GAP: &str = "\n\n[...]\n\n";

/// 存下的一份文本：给模型看的位置、字节数与取回的提示。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpillRef {
    pub locator: String,
    pub bytes: u64,
    pub retrieval_hint: &'static str,
}

pub struct SpillStore {
    /// 根所在的目录（系统临时目录；测试给自己的目录）。
    base: PathBuf,
    /// 本进程的根，第一次保存时才建。
    root: Mutex<Option<PathBuf>>,
}

impl SpillStore {
    pub fn new(base: PathBuf) -> Arc<SpillStore> {
        Arc::new(SpillStore {
            base,
            root: Mutex::new(None),
        })
    }

    /// 保存完整文本（0.12 的 saveText）：`<根>/session-<会话 id 的 sha256 前 12 位>/<12 位随机十六进制>-<编码后的建议名>`，
    /// 目录 0700、文件 0600 且必须是新建的。存储失败时返回错误，由调用方决定怎么退回。
    pub async fn save_text(
        self: &Arc<Self>,
        session_id: &str,
        suggested_name: &str,
        content: String,
    ) -> std::io::Result<SpillRef> {
        let store = self.clone();
        let dir = format!(
            "session-{}",
            &hex(&Sha256::digest(session_id.as_bytes()))[..12]
        );
        let name = format!(
            "{}-{}",
            hex(&rand::random::<[u8; 6]>()),
            encode_segment(suggested_name)
        );
        tokio::task::spawn_blocking(move || {
            let root = store.root()?;
            let dir = root.join(dir);
            // 每次都建：别的进程清理时可能删掉了空的会话目录甚至根
            private_dirs(&dir)?;
            let path = dir.join(name);
            let mut file = private_file(&path)?;
            file.write_all(content.as_bytes())?;
            Ok(SpillRef {
                locator: path.to_string_lossy().into_owned(),
                bytes: content.len() as u64,
                retrieval_hint: RETRIEVAL_HINT,
            })
        })
        .await
        .map_err(std::io::Error::other)?
    }

    fn root(&self) -> std::io::Result<PathBuf> {
        let mut root = self.root.lock().unwrap();
        if let Some(root) = &*root {
            return Ok(root.clone());
        }
        let created = private_temp_dir(&self.base, ROOT_PREFIX)?;
        *root = Some(created.clone());
        Ok(created)
    }

    /// 清掉过期的溢出文件（0.12 的 sweepSpillRoots）。
    fn sweep(&self, cutoff: SystemTime) {
        let active = self.root.lock().unwrap().clone();
        let Ok(entries) = std::fs::read_dir(&self.base) else {
            return;
        };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if !is_root_name(&name) {
                continue;
            }
            let path = entry.path();
            if !trusted_root(&path) {
                tracing::warn!("spill: skipped unsafe root {}", path.display());
                continue;
            }
            // 本进程的根不删，别的进程留下的空根删掉
            let prune_root = active.as_deref() != Some(path.as_path());
            sweep_root(&path, cutoff, prune_root);
        }
    }
}

/// 截短超长的工具结果（0.12 的 `spill-policy`）。read 自己按行与字节分页，不截。带图片的结果原样保留：0.12 要按路由给图片
/// 定价，0.12 的 pi-ai 没有图片的定价，抛错后保留原文，带图的结果因此从不截短。
pub async fn bound(
    store: &Arc<SpillStore>,
    session_id: &str,
    tool_name: &str,
    result: ToolResult,
) -> ToolResult {
    if tool_name == "read"
        || result
            .content
            .iter()
            .any(|block| matches!(block, ToolContent::Image { .. }))
    {
        return result;
    }
    let texts: Vec<&str> = result
        .content
        .iter()
        .filter_map(|block| match block {
            ToolContent::Text { text } => Some(text.as_str()),
            ToolContent::Image { .. } => None,
        })
        .collect();
    if texts.iter().map(|text| price(text)).sum::<u64>() <= MAX_INLINE_TOKENS {
        return result;
    }
    let saved = store
        .save_text(session_id, &format!("{tool_name}.txt"), texts.concat())
        .await;
    let spill = match saved {
        Ok(spill) => spill,
        Err(error) => {
            tracing::warn!("spill-policy: {error}; keeping the inline content");
            return result;
        }
    };
    match retain(&texts, &spill) {
        Some(text) => ToolResult {
            content: vec![ToolContent::text(text)],
            ..result
        },
        None => {
            tracing::warn!(
                "spill-policy: spill notice for {tool_name} exceeds maxInlineTokens; keeping the inline content"
            );
            result
        }
    }
}

/// 一段文本的估算（同计量里文本块的估算）。
fn price(text: &str) -> u64 {
    estimate_content(&[json!({ "type": "text", "text": text })])
}

/// 截短后的说明（0.12 的 formatSpillNotice）。
fn notice(omitted: u64, spill: &SpillRef) -> String {
    format!(
        "(Omitted {omitted} bytes. Full formatted result stored at: {}. {})",
        spill.locator, spill.retrieval_hint
    )
}

/// 留下头尾（0.12 的 retainContent，内容只有文本时）：先给说明与省略标记留出位置，余下的一半给开头、一半给结尾。
/// 开头从第一块往后，整块放得下就整块留，放不下的那块按 UTF-16 单元截、不拆开代理对，然后停下；结尾从最后一块往前
/// 同样留，到了开头截过的那块只看它剩下的部分。留下的各块与说明连成一段（0.12 最后合并相邻的文本块）。说明本身放
/// 不下时返回 None。
fn retain(texts: &[&str], spill: &SpillRef) -> Option<String> {
    let total: u64 = texts.iter().map(|text| text.len() as u64).sum();
    let worst = notice(total, spill);
    if price(&worst) > MAX_INLINE_TOKENS {
        return None;
    }
    let reserved = price(GAP) + price(&format!("\n\n{worst}"));
    let budget = MAX_INLINE_TOKENS.saturating_sub(reserved);
    let mut head = Vec::new();
    let mut first = 0;
    // 开头截过的那块留下的字节数
    let mut cut = 0;
    let mut remaining = budget.div_ceil(2);
    while first < texts.len() {
        let cost = price(texts[first]);
        if cost <= remaining {
            head.push(texts[first]);
            remaining -= cost;
            first += 1;
            continue;
        }
        let kept = fit(texts[first], remaining, false);
        cut = kept.len();
        if !kept.is_empty() {
            head.push(kept);
        }
        break;
    }
    let mut tail = Vec::new();
    let mut last = texts.len();
    remaining = budget / 2;
    while last > first {
        let block = if last - 1 == first {
            &texts[first][cut..]
        } else {
            texts[last - 1]
        };
        let cost = price(block);
        if cost <= remaining {
            tail.push(block);
            remaining -= cost;
            last -= 1;
            continue;
        }
        let kept = fit(block, remaining, true);
        if !kept.is_empty() {
            tail.push(kept);
        }
        break;
    }
    tail.reverse();
    let kept: u64 = head.iter().chain(&tail).map(|text| text.len() as u64).sum();
    let footer = notice(total - kept, spill);
    if head.is_empty() && tail.is_empty() {
        return Some(footer);
    }
    Some(format!(
        "{}{GAP}{}\n\n{footer}",
        head.concat(),
        tail.concat()
    ))
}

/// 在 `budget` 个 token 里能放下的最长开头或结尾（0.12 的 fitText）。估算是 `ceil(UTF-16 单元 / 4) + 4`，随长度单调，
/// 所以直接算出能放多少个单元，再退到字符边界。
fn fit(text: &str, budget: u64, tail: bool) -> &str {
    let mut room = budget.saturating_sub(4) * 4;
    let mut fits = |c: &char| {
        let units = c.len_utf16() as u64;
        let fits = units <= room;
        if fits {
            room -= units;
        }
        fits
    };
    if tail {
        let kept: usize = text
            .chars()
            .rev()
            .take_while(&mut fits)
            .map(char::len_utf8)
            .sum();
        &text[text.len() - kept..]
    } else {
        let kept: usize = text.chars().take_while(&mut fits).map(char::len_utf8).sum();
        &text[..kept]
    }
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// 建议名的编码（0.12 的 encodeSegment）：字母数字与 `._-` 原样，其余每个 UTF-16 单元写成 `~XXXX`；空名、`.` 与 `..`
/// 另有写法，结果总是一个安全的文件名。
fn encode_segment(raw: &str) -> String {
    match raw {
        "" => return "~".into(),
        "." => return "~002E".into(),
        ".." => return "~002E~002E".into(),
        _ => {}
    }
    raw.encode_utf16()
        .map(|unit| match char::from_u32(u32::from(unit)) {
            Some(c) if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') => c.to_string(),
            _ => format!("~{unit:04X}"),
        })
        .collect()
}

fn is_root_name(name: &str) -> bool {
    [ROOT_PREFIX, LEGACY_ROOT_PREFIX].iter().any(|prefix| {
        name.strip_prefix(prefix).is_some_and(|suffix| {
            suffix.len() == 6 && suffix.bytes().all(|b| b.is_ascii_alphanumeric())
        })
    })
}

fn is_session_dir_name(name: &str) -> bool {
    name.strip_prefix("session-").is_some_and(|hash| {
        hash.len() == 12 && hash.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    })
}

/// 一个根里过期的文件删掉，空了的会话目录删掉；全部清空且允许时连根删掉。
fn sweep_root(root: &Path, cutoff: SystemTime, prune_root: bool) {
    let Ok(entries) = std::fs::read_dir(root) else {
        return;
    };
    let mut emptiable = true;
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let dir = entry.path();
        if !is_session_dir_name(&name) || !trusted_dir(&dir) {
            emptiable = false;
            continue;
        }
        if !sweep_session_dir(&dir, cutoff) || std::fs::remove_dir(&dir).is_err() {
            emptiable = false;
        }
    }
    if prune_root && emptiable {
        let _ = std::fs::remove_dir(root);
    }
}

/// 删掉会话目录里过期的普通文件，返回目录是否已空。
fn sweep_session_dir(dir: &Path, cutoff: SystemTime) -> bool {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return false;
    };
    let mut remaining = 0;
    for entry in entries.flatten() {
        let path = entry.path();
        let expired = std::fs::symlink_metadata(&path).is_ok_and(|metadata| {
            metadata.is_file() && metadata.modified().is_ok_and(|modified| modified < cutoff)
        });
        if !(expired && std::fs::remove_file(&path).is_ok()) {
            remaining += 1;
        }
    }
    remaining == 0
}

/// 可以清理的根：本身可信，上级目录也不能被别人改名替换（0.12 的 resolveRoot 对发现的根的要求：不跟随符号链接）。
fn trusted_root(path: &Path) -> bool {
    if !trusted_dir(path) {
        return false;
    }
    let Ok(canonical) = dunce::canonicalize(path) else {
        return false;
    };
    protected_ancestors(&canonical)
}

/// 属于当前用户、组与其他人写不进的目录，不是符号链接（0.12 的 isTrustedDirectory；Windows 上只看是不是目录）。
fn trusted_dir(path: &Path) -> bool {
    let Ok(metadata) = std::fs::symlink_metadata(path) else {
        return false;
    };
    if !metadata.is_dir() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        // SAFETY: geteuid 没有前置条件，也不会失败
        metadata.uid() == unsafe { libc::geteuid() } && metadata.mode() & 0o022 == 0
    }
    #[cfg(not(unix))]
    true
}

/// 上级目录都不能被别人随意改动（0.12 的 hasProtectedAncestors）：别人能写的上级必须带粘滞位，且其中的这一级属于
/// 当前用户。Windows 上没有对应的权限位，不检查。
fn protected_ancestors(path: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        // SAFETY: 同上
        let uid = unsafe { libc::geteuid() };
        let mut child = path.to_path_buf();
        let Ok(mut child_metadata) = std::fs::symlink_metadata(&child) else {
            return false;
        };
        while let Some(parent) = child.parent() {
            let Ok(metadata) = std::fs::symlink_metadata(parent) else {
                return false;
            };
            if !metadata.is_dir() {
                return false;
            }
            let writable_by_others = metadata.mode() & 0o022 != 0;
            let sticky = metadata.mode() & 0o1000 != 0;
            if writable_by_others && (!sticky || child_metadata.uid() != uid) {
                return false;
            }
            child = parent.to_path_buf();
            child_metadata = metadata;
        }
        true
    }
    #[cfg(not(unix))]
    {
        let _ = path;
        true
    }
}

/// 在 `base` 下建 `<prefix>XXXXXX`（0700），同 mkdtemp：随机 6 位字母数字，撞名时重来。
pub(crate) fn private_temp_dir(base: &Path, prefix: &str) -> std::io::Result<PathBuf> {
    loop {
        let suffix: String = (0..6)
            .map(|_| {
                const ALPHABET: &[u8] =
                    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
                ALPHABET[rand::random_range(0..ALPHABET.len())] as char
            })
            .collect();
        let candidate = base.join(format!("{prefix}{suffix}"));
        match private_dir(&candidate) {
            Ok(()) => return Ok(candidate),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error),
        }
    }
}

fn private_dir(path: &Path) -> std::io::Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(path)
}

fn private_dirs(path: &Path) -> std::io::Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(path)
}

pub(crate) fn private_file(path: &Path) -> std::io::Result<std::fs::File> {
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options.open(path)
}

/// 溢出存储（插件名 `spill`）：根放在系统临时目录；启动后在后台清理一次过期的溢出文件。
pub fn plugin() -> PluginSpec {
    PluginSpec::new("spill", |ctx: Context, (): ()| async move {
        let store = SpillStore::new(std::env::temp_dir());
        ctx.provide(SPILL, store.clone())?;
        let cutoff = SystemTime::now() - Duration::from_secs(CLEANUP_PERIOD_DAYS * 24 * 60 * 60);
        tokio::task::spawn_blocking(move || store.sweep(cutoff));
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::attachments::ImageRef;

    fn spill() -> SpillRef {
        SpillRef {
            locator: "/tmp/x".into(),
            bytes: 0,
            retrieval_hint: RETRIEVAL_HINT,
        }
    }

    #[test]
    fn segments_are_encoded_like_0_12() {
        assert_eq!(encode_segment("grep-results.txt"), "grep-results.txt");
        assert_eq!(encode_segment("mcp__a b.txt"), "mcp__a~0020b.txt");
        assert_eq!(encode_segment("~é😀"), "~007E~00E9~D83D~DE00");
        assert_eq!(encode_segment(".."), "~002E~002E");
        assert_eq!(encode_segment(""), "~");
    }

    #[test]
    fn fitting_counts_utf16_units_and_keeps_pairs_whole() {
        // 预算 6：去掉块开销 4 还剩 2 个 token，8 个单元
        assert_eq!(fit("abcdefghij", 6, false), "abcdefgh");
        assert_eq!(fit("abcdefghij", 6, true), "cdefghij");
        // 😀 占两个单元：第 8 个单元落在它中间时退一个字符
        assert_eq!(fit("abcdefg😀z", 6, false), "abcdefg");
        assert_eq!(fit("a😀bcdefgh", 6, true), "bcdefgh");
        assert_eq!(fit("abc", 3, false), "");
    }

    #[test]
    fn long_text_keeps_head_and_tail_with_a_notice() {
        let text = format!("{}{}", "a".repeat(40_000), "b".repeat(40_000));
        let kept = retain(&[&text], &spill()).unwrap();
        assert!(kept.starts_with("aaaa"));
        assert!(kept.contains("\n\n[...]\n\nbbbb"));
        let head = kept.find(GAP).unwrap();
        let tail = kept[head + GAP.len()..].find("\n\n(Omitted").unwrap();
        let omitted = 80_000 - head - tail;
        assert!(kept.ends_with(&format!(
            "\n\n(Omitted {omitted} bytes. Full formatted result stored at: /tmp/x. {RETRIEVAL_HINT})"
        )));
        assert!(price(&kept) <= MAX_INLINE_TOKENS);
    }

    #[test]
    fn several_blocks_keep_whole_ends_and_merge_into_one() {
        // 开头的短块整块留下、长块截一段；结尾从最后一块往前留，同样合成一段
        let (first, middle, last) = ("head\n".to_owned(), "m".repeat(80_000), "end".to_owned());
        let kept = retain(&[&first, &middle, &last], &spill()).unwrap();
        assert!(kept.starts_with("head\nmmmm"));
        assert!(kept.contains("\n\n[...]\n\nmmmm"));
        assert!(kept.contains("mmend\n\n(Omitted "));
        assert!(price(&kept) <= MAX_INLINE_TOKENS);
    }

    #[tokio::test]
    async fn results_with_images_stay_inline() {
        let base = tempfile::tempdir().unwrap();
        let store = SpillStore::new(base.path().to_path_buf());
        let image: ImageRef = serde_json::from_value(json!({
            "attachmentId": format!("sha256:{}", "ab".repeat(32)),
            "mediaType": "image/png",
            "width": 6,
            "height": 4,
            "bytes": 70,
        }))
        .unwrap();
        let result = ToolResult::with_content(vec![
            ToolContent::Image { attachment: image },
            ToolContent::text("x".repeat(60_000)),
        ]);
        assert_eq!(bound(&store, "s1", "mcp__a", result.clone()).await, result);
        assert!(std::fs::read_dir(base.path()).unwrap().next().is_none());
    }

    #[tokio::test]
    async fn short_results_and_read_stay_inline_and_long_ones_are_saved() {
        let base = tempfile::tempdir().unwrap();
        let store = SpillStore::new(base.path().to_path_buf());
        let short = ToolResult::ok("fine");
        assert_eq!(bound(&store, "s1", "bash", short.clone()).await, short);
        let long = ToolResult::ok("x".repeat(60_000));
        assert_eq!(bound(&store, "s1", "read", long.clone()).await, long);

        let bounded = bound(&store, "s1", "mcp__a", long).await;
        let locator = bounded
            .text()
            .rsplit_once("stored at: ")
            .unwrap()
            .1
            .split_once(". Use read")
            .unwrap()
            .0
            .to_owned();
        assert_eq!(
            std::fs::read_to_string(&locator).unwrap(),
            "x".repeat(60_000)
        );
        let path = Path::new(&locator);
        assert!(
            path.file_name()
                .unwrap()
                .to_string_lossy()
                .ends_with("-mcp__a.txt")
        );
        let session = path.parent().unwrap();
        assert_eq!(
            session.file_name().unwrap().to_string_lossy(),
            format!("session-{}", &hex(&Sha256::digest(b"s1"))[..12])
        );
        assert!(is_root_name(
            &session
                .parent()
                .unwrap()
                .file_name()
                .unwrap()
                .to_string_lossy()
        ));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(path).unwrap().permissions().mode() & 0o777,
                0o600
            );
            assert_eq!(
                std::fs::metadata(session).unwrap().permissions().mode() & 0o777,
                0o700
            );
        }
    }

    #[tokio::test]
    async fn the_sweep_removes_expired_files_and_empty_foreign_roots() {
        let base = tempfile::tempdir().unwrap();
        let store = SpillStore::new(base.path().to_path_buf());
        let kept = store.save_text("s1", "a.txt", "new".into()).await.unwrap();
        // 0.12 留下的根：一个过期文件
        let legacy = base.path().join("dsh-spill-AbC123/session-0123456789ab");
        private_dirs(&legacy).unwrap();
        std::fs::write(legacy.join("old.txt"), "old").unwrap();
        // 不认识的目录不动
        std::fs::create_dir(base.path().join("other-spill-AbC123")).unwrap();
        store.sweep(SystemTime::now() + Duration::from_secs(1));
        assert!(!base.path().join("dsh-spill-AbC123").exists());
        assert!(base.path().join("other-spill-AbC123").exists());
        // 本进程的根留着（文件也过期了，会话目录随之删掉）
        assert!(!Path::new(&kept.locator).exists());
        assert!(store.root.lock().unwrap().as_ref().unwrap().exists());
        // 之后照常能存（会话目录重新建）
        store
            .save_text("s1", "b.txt", "again".into())
            .await
            .unwrap();
    }
}
