//! 规则文件的读取与「始终允许」的写入（照 0.12 的 rule-store.ts），目录是 `$FTAI_HOME/rules`，与旧版共用。
//!
//! - 读取：目录下扩展名为 `.rules` 的普通文件，按文件名排序，不递归；目录不存在时没有规则。每次检查都按文件的修改时间
//!   与大小判断要不要重读，用户改了文件立即生效，不用重启。
//! - 任何一个文件有语法错误时整份规则都不生效、记一条警告，同旧版。其余读取错误照常返回：调用方（工具调用前的检查、
//!   不进沙箱的判定）因此按失败处理，命令不会在规则缺失的情况下放宽执行。
//! - 写入：在 `default.rules` 末尾追加一行 allow 规则，已有完全相同的一行时不写；同旧版。两个宿主并发写时最多重复一行，
//!   不会放宽别的命令，所以不加跨进程锁。

use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::SystemTime;

use crate::rules::{Platform, RuleSet, format_allow_rule, parse_rules};

/// 「始终允许」写入的文件。
const DEFAULT_FILE: &str = "default.rules";

/// 一个规则文件的身份：文件名、修改时间与大小。
type Signature = Vec<(String, Option<SystemTime>, u64)>;

pub struct RuleStore {
    dir: PathBuf,
    cache: Mutex<Option<(Signature, Arc<RuleSet>)>>,
    /// 串行化写入：先读后追加之间不能插进另一次写入，否则会写出重复的行。
    writing: tokio::sync::Mutex<()>,
}

impl RuleStore {
    pub fn new(dir: PathBuf) -> RuleStore {
        RuleStore {
            dir,
            cache: Mutex::new(None),
            writing: tokio::sync::Mutex::new(()),
        }
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// 当前生效的规则。
    pub async fn current(&self) -> std::io::Result<Arc<RuleSet>> {
        let files = self.files().await?;
        let mut signature: Signature = Vec::with_capacity(files.len());
        for file in &files {
            let metadata = tokio::fs::metadata(self.dir.join(file)).await?;
            signature.push((file.clone(), metadata.modified().ok(), metadata.len()));
        }
        if let Some((cached, rules)) = self.cache.lock().unwrap().as_ref()
            && *cached == signature
        {
            return Ok(rules.clone());
        }
        let rules = Arc::new(self.load(&files).await?);
        *self.cache.lock().unwrap() = Some((signature, rules.clone()));
        Ok(rules)
    }

    /// 追加一条 allow 规则。
    pub async fn append_allow_rule(&self, prefix: &[String]) -> std::io::Result<()> {
        let line = format_allow_rule(prefix);
        let _writing = self.writing.lock().await;
        tokio::fs::create_dir_all(&self.dir).await?;
        let path = self.dir.join(DEFAULT_FILE);
        let content = match tokio::fs::read_to_string(&path).await {
            Ok(content) => content,
            Err(error) if error.kind() == ErrorKind::NotFound => String::new(),
            Err(error) => return Err(error),
        };
        if content
            .split('\n')
            .any(|existing| existing.strip_suffix('\r').unwrap_or(existing) == line)
        {
            return Ok(());
        }
        let separator = if !content.is_empty() && !content.ends_with('\n') {
            "\n"
        } else {
            ""
        };
        use tokio::io::AsyncWriteExt;
        let mut file = tokio::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)
            .await?;
        file.write_all(format!("{separator}{line}\n").as_bytes())
            .await?;
        file.flush().await
    }

    async fn files(&self) -> std::io::Result<Vec<String>> {
        let mut entries = match tokio::fs::read_dir(&self.dir).await {
            Ok(entries) => entries,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
            Err(error) => return Err(error),
        };
        let mut files = Vec::new();
        while let Some(entry) = entries.next_entry().await? {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.ends_with(".rules") && entry.file_type().await?.is_file() {
                files.push(name);
            }
        }
        files.sort();
        Ok(files)
    }

    async fn load(&self, files: &[String]) -> std::io::Result<RuleSet> {
        let mut rules = Vec::new();
        for file in files {
            let path = self.dir.join(file);
            let source = tokio::fs::read_to_string(&path).await?;
            match parse_rules(&source, &path.to_string_lossy()) {
                Ok(parsed) => rules.extend(parsed),
                Err(error) => {
                    tracing::warn!("command rules not applied: {error}");
                    return Ok(RuleSet::default());
                }
            }
        }
        Ok(RuleSet::new(rules, Platform::current()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // 用例移植自 0.12 的 rule-store.test.ts（追加的部分移植自旧版 execpolicy/src/amend.rs）

    fn words(list: &[&str]) -> Vec<String> {
        list.iter().map(|word| (*word).to_owned()).collect()
    }

    fn programs(rules: &RuleSet) -> Vec<&str> {
        rules
            .rules()
            .iter()
            .map(|rule| rule.program.as_str())
            .collect()
    }

    #[tokio::test]
    async fn reads_rules_files_in_name_order() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().join("rules");
        let store = RuleStore::new(dir.clone());
        assert!(store.current().await.unwrap().rules().is_empty());
        std::fs::create_dir_all(dir.join("nested.rules")).unwrap();
        std::fs::write(dir.join("b.rules"), "prefix_rule(pattern=[\"ls\"])\n").unwrap();
        std::fs::write(
            dir.join("a.rules"),
            "prefix_rule(pattern=[\"git\"], decision=\"prompt\")\n",
        )
        .unwrap();
        std::fs::write(dir.join("notes.txt"), "not rules").unwrap();
        assert_eq!(programs(&store.current().await.unwrap()), ["git", "ls"]);
    }

    #[tokio::test]
    async fn one_bad_file_disables_every_rule() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().join("rules");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("a.rules"),
            "prefix_rule(pattern=[\"curl\"], decision=\"forbidden\")\n",
        )
        .unwrap();
        std::fs::write(dir.join("b.rules"), "network_rule(host=\"example.com\")\n").unwrap();
        let store = RuleStore::new(dir);
        assert!(store.current().await.unwrap().rules().is_empty());
    }

    #[tokio::test]
    async fn changed_files_are_read_again() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().join("rules");
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("default.rules");
        std::fs::write(&file, "prefix_rule(pattern=[\"ls\"])\n").unwrap();
        let store = RuleStore::new(dir);
        assert_eq!(store.current().await.unwrap().rules().len(), 1);
        std::fs::write(
            &file,
            "prefix_rule(pattern=[\"ls\"])\nprefix_rule(pattern=[\"pwd\"])\n",
        )
        .unwrap();
        assert_eq!(store.current().await.unwrap().rules().len(), 2);
    }

    #[tokio::test]
    async fn appending_creates_the_directory_and_the_legacy_format() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().join("rules");
        RuleStore::new(dir.clone())
            .append_allow_rule(&words(&["echo", "Hello, world!"]))
            .await
            .unwrap();
        assert_eq!(
            std::fs::read_to_string(dir.join("default.rules")).unwrap(),
            "prefix_rule(pattern=[\"echo\", \"Hello, world!\"], decision=\"allow\")\n"
        );
    }

    #[tokio::test]
    async fn appending_adds_a_missing_trailing_newline() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().join("rules");
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("default.rules");
        let store = RuleStore::new(dir);
        let expected = "prefix_rule(pattern=[\"ls\"], decision=\"allow\")\nprefix_rule(pattern=[\"echo\", \"Hello, world!\"], decision=\"allow\")\n";
        for existing in [
            "prefix_rule(pattern=[\"ls\"], decision=\"allow\")\n",
            "prefix_rule(pattern=[\"ls\"], decision=\"allow\")",
        ] {
            std::fs::write(&file, existing).unwrap();
            store
                .append_allow_rule(&words(&["echo", "Hello, world!"]))
                .await
                .unwrap();
            assert_eq!(std::fs::read_to_string(&file).unwrap(), expected);
        }
    }

    #[tokio::test]
    async fn concurrent_appends_write_each_rule_once() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().join("rules");
        let store = RuleStore::new(dir.clone());
        let (npm, ls) = (words(&["npm", "test"]), words(&["ls"]));
        let (a, b, c) = tokio::join!(
            store.append_allow_rule(&npm),
            store.append_allow_rule(&npm),
            store.append_allow_rule(&ls)
        );
        a.unwrap();
        b.unwrap();
        c.unwrap();
        store.append_allow_rule(&npm).await.unwrap();
        assert_eq!(
            std::fs::read_to_string(dir.join("default.rules")).unwrap(),
            "prefix_rule(pattern=[\"npm\", \"test\"], decision=\"allow\")\nprefix_rule(pattern=[\"ls\"], decision=\"allow\")\n"
        );
        assert_eq!(
            store
                .current()
                .await
                .unwrap()
                .matching(&words(&["npm", "test", "--watch"]))
                .len(),
            1
        );
    }
}
