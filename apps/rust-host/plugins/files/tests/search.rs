//! 模糊搜索（由 0.12 的 `search-indexes.test.ts`、`search.test.ts`、`search-parity.test.ts` 翻译）：
//! 索引缓存的策略用假索引；搜索行为与 ripgrep 的对照用真实的遍历与匹配。索引随文件变化更新由 `src/live.rs` 的单测覆盖。

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use ftai_plugin_files::Hit;
use ftai_plugin_files::search::{
    IDLE_CLOSE, MAX_INDEXES, SearchIndex, SearchIndexes, search_files,
};
use futures::future::BoxFuture;
use serde_json::json;

/// 假索引：每个根各回一条，命中路径就是查询，验证下标换回根路径。
struct FakeIndex {
    roots: Vec<String>,
    closed: AtomicBool,
    truncated: AtomicBool,
    watch_error: Mutex<Option<String>>,
    failure: Mutex<Option<String>>,
}

impl SearchIndex for FakeIndex {
    fn search(&self, query: String, _limit: usize) -> BoxFuture<'static, Result<Vec<Hit>, String>> {
        let result = match self.failure.lock().unwrap().clone() {
            Some(failure) => Err(failure),
            None => Ok((0..self.roots.len() as u32)
                .map(|root| Hit {
                    root,
                    path: query.clone(),
                    is_dir: false,
                    score: 1,
                    indices: Vec::new(),
                })
                .collect()),
        };
        Box::pin(async move { result })
    }

    fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
    }

    fn truncated(&self) -> bool {
        self.truncated.load(Ordering::SeqCst)
    }

    fn watch_error(&self) -> Option<String> {
        self.watch_error.lock().unwrap().clone()
    }
}

struct Fixture {
    indexes: SearchIndexes,
    created: Arc<Mutex<Vec<Arc<FakeIndex>>>>,
    warnings: Arc<Mutex<Vec<String>>>,
    now: Arc<Mutex<Instant>>,
}

fn fixture() -> Fixture {
    let created: Arc<Mutex<Vec<Arc<FakeIndex>>>> = Arc::default();
    let warnings: Arc<Mutex<Vec<String>>> = Arc::default();
    let now = Arc::new(Mutex::new(Instant::now()));
    let (made, warned, clock) = (created.clone(), warnings.clone(), now.clone());
    let indexes = SearchIndexes::new(
        Box::new(move |roots| {
            let index = Arc::new(FakeIndex {
                roots: roots.to_vec(),
                closed: AtomicBool::new(false),
                truncated: AtomicBool::new(false),
                watch_error: Mutex::new(None),
                failure: Mutex::new(None),
            });
            made.lock().unwrap().push(index.clone());
            index
        }),
        Box::new(move || *clock.lock().unwrap()),
        Box::new(move |message| warned.lock().unwrap().push(message)),
    );
    Fixture {
        indexes,
        created,
        warnings,
        now,
    }
}

fn roots(paths: &[&str]) -> Vec<String> {
    paths.iter().map(|path| (*path).to_owned()).collect()
}

mod cache {
    use super::*;

    #[tokio::test]
    async fn same_roots_in_any_order_share_one_index_and_hits_carry_root_paths() {
        let fixture = fixture();
        let hits = fixture
            .indexes
            .search(&roots(&["/b", "/a"]), "q", 50)
            .await
            .unwrap();
        fixture
            .indexes
            .search(&roots(&["/a", "/b", "/a"]), "q", 50)
            .await
            .unwrap();
        let created = fixture.created.lock().unwrap();
        assert_eq!(created.len(), 1);
        assert_eq!(created[0].roots, ["/a", "/b"]);
        assert_eq!(
            hits.iter().map(|hit| hit.root.as_str()).collect::<Vec<_>>(),
            ["/a", "/b"]
        );
    }

    #[tokio::test]
    async fn the_least_recently_used_index_is_closed_beyond_the_limit() {
        let fixture = fixture();
        for root in ["/1", "/2", "/3", "/4"] {
            fixture
                .indexes
                .search(&roots(&[root]), "q", 50)
                .await
                .unwrap();
        }
        fixture
            .indexes
            .search(&roots(&["/1"]), "q", 50)
            .await
            .unwrap();
        fixture
            .indexes
            .search(&roots(&["/5"]), "q", 50)
            .await
            .unwrap();
        let closed = |created: &[Arc<FakeIndex>]| -> Vec<Vec<String>> {
            created
                .iter()
                .filter(|index| index.closed.load(Ordering::SeqCst))
                .map(|index| index.roots.clone())
                .collect()
        };
        assert_eq!(closed(&fixture.created.lock().unwrap()), [roots(&["/2"])]);
        assert_eq!(MAX_INDEXES, 4);
        // 被关掉的再查时重建
        fixture
            .indexes
            .search(&roots(&["/2"]), "q", 50)
            .await
            .unwrap();
        let created = fixture.created.lock().unwrap();
        assert_eq!(created.len(), 6);
        assert!(
            created
                .iter()
                .find(|index| index.roots == roots(&["/3"]))
                .unwrap()
                .closed
                .load(Ordering::SeqCst)
        );
    }

    #[tokio::test]
    async fn idle_indexes_close_after_ten_minutes_and_each_use_restarts_the_clock() {
        let fixture = fixture();
        let advance = |by: Duration| {
            let mut now = fixture.now.lock().unwrap();
            *now += by;
        };
        fixture
            .indexes
            .search(&roots(&["/a"]), "q", 50)
            .await
            .unwrap();
        advance(IDLE_CLOSE - Duration::from_millis(1));
        fixture
            .indexes
            .search(&roots(&["/a"]), "q", 50)
            .await
            .unwrap();
        advance(IDLE_CLOSE - Duration::from_millis(1));
        fixture.indexes.close_idle();
        assert!(
            !fixture.created.lock().unwrap()[0]
                .closed
                .load(Ordering::SeqCst)
        );
        advance(Duration::from_millis(1));
        fixture.indexes.close_idle();
        assert!(
            fixture.created.lock().unwrap()[0]
                .closed
                .load(Ordering::SeqCst)
        );
        fixture
            .indexes
            .search(&roots(&["/a"]), "q", 50)
            .await
            .unwrap();
        assert_eq!(fixture.created.lock().unwrap().len(), 2);
    }

    #[tokio::test]
    async fn dispose_closes_everything_and_later_searches_are_empty() {
        let fixture = fixture();
        fixture
            .indexes
            .search(&roots(&["/a"]), "q", 50)
            .await
            .unwrap();
        fixture
            .indexes
            .search(&roots(&["/b"]), "q", 50)
            .await
            .unwrap();
        fixture.indexes.dispose();
        assert!(
            fixture
                .created
                .lock()
                .unwrap()
                .iter()
                .all(|index| index.closed.load(Ordering::SeqCst))
        );
        assert!(
            fixture
                .indexes
                .search(&roots(&["/a"]), "q", 50)
                .await
                .unwrap()
                .is_empty()
        );
        assert_eq!(fixture.created.lock().unwrap().len(), 2);
    }

    #[tokio::test]
    async fn a_failed_index_is_closed_and_rebuilt_next_time() {
        let fixture = fixture();
        fixture
            .indexes
            .search(&roots(&["/a"]), "q", 50)
            .await
            .unwrap();
        *fixture.created.lock().unwrap()[0].failure.lock().unwrap() =
            Some("file index build failed: boom".into());
        let error = fixture
            .indexes
            .search(&roots(&["/a"]), "q", 50)
            .await
            .unwrap_err();
        assert!(error.contains("boom"));
        assert!(
            fixture.created.lock().unwrap()[0]
                .closed
                .load(Ordering::SeqCst)
        );
        fixture
            .indexes
            .search(&roots(&["/a"]), "q", 50)
            .await
            .unwrap();
        assert_eq!(fixture.created.lock().unwrap().len(), 2);
    }

    #[tokio::test]
    async fn truncation_and_watch_failures_are_each_reported_once() {
        let fixture = fixture();
        fixture
            .indexes
            .search(&roots(&["/a"]), "q", 50)
            .await
            .unwrap();
        assert!(fixture.warnings.lock().unwrap().is_empty());
        {
            let created = fixture.created.lock().unwrap();
            created[0].truncated.store(true, Ordering::SeqCst);
            *created[0].watch_error.lock().unwrap() = Some("no watch".into());
        }
        fixture
            .indexes
            .search(&roots(&["/a"]), "q", 50)
            .await
            .unwrap();
        fixture
            .indexes
            .search(&roots(&["/a"]), "q", 50)
            .await
            .unwrap();
        let warnings = fixture.warnings.lock().unwrap();
        assert_eq!(warnings.len(), 2);
        assert!(warnings[0].contains("incomplete"));
        assert!(warnings[1].contains("no watch"));
    }
}

/// 按 `相对路径 => 内容` 建出一棵树，返回根目录（真实路径）。
fn tree(files: &[(&str, &str)]) -> (tempfile::TempDir, PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(dir.path()).unwrap();
    for (path, content) in files {
        let target = path
            .split('/')
            .fold(root.clone(), |path, part| path.join(part));
        std::fs::create_dir_all(target.parent().unwrap()).unwrap();
        std::fs::write(target, content).unwrap();
    }
    (dir, root)
}

fn text(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

async fn search(
    indexes: &SearchIndexes,
    root: &Path,
    query: &str,
) -> Vec<ftai_plugin_files::types::SearchHit> {
    search_files(indexes, &[text(root)], query).await.unwrap()
}

fn paths(hits: &[ftai_plugin_files::types::SearchHit]) -> Vec<String> {
    hits.iter().map(|hit| hit.path.clone()).collect()
}

mod fuzzy {
    use super::*;

    #[tokio::test]
    async fn finds_files_and_directories_under_ignore_rules_in_a_large_tree() {
        let indexes = SearchIndexes::live();
        let mut files: Vec<(String, &str)> = vec![
            (".git/HEAD".into(), "ref: refs/heads/main\n"),
            (".gitignore".into(), "ignored/\n"),
            ("src/needle-file.ts".into(), ""),
            ("src/needle-directory/index.ts".into(), ""),
            ("ignored/needle-ignored.ts".into(), ""),
        ];
        files.extend((0..3100).map(|index| (format!("noise/n{index}.txt"), "")));
        let borrowed: Vec<(&str, &str)> = files
            .iter()
            .map(|(path, content)| (path.as_str(), *content))
            .collect();
        let (_guard, root) = tree(&borrowed);
        let hits = search(&indexes, &root, "needle").await;
        assert!(hits.iter().any(|hit| hit.root == text(&root)
            && hit.path == "src/needle-file.ts"
            && hit.file_name == "needle-file.ts"
            && !hit.is_directory));
        assert!(hits.iter().any(|hit| hit.path == "src/needle-directory"
            && hit.file_name == "needle-directory"
            && hit.is_directory));
        assert!(!paths(&hits).iter().any(|path| path.starts_with("ignored/")));
        indexes.dispose();
    }

    #[tokio::test]
    async fn includes_hidden_files_but_not_the_git_directory() {
        let indexes = SearchIndexes::live();
        let (_guard, root) = tree(&[(".git/config", ""), (".env.local", ""), ("config.ts", "")]);
        assert_eq!(
            paths(&search(&indexes, &root, "config").await),
            ["config.ts"]
        );
        assert_eq!(
            paths(&search(&indexes, &root, "envlocal").await),
            [".env.local"]
        );
        indexes.dispose();
    }

    #[tokio::test]
    async fn gitignore_outside_a_repository_does_not_apply() {
        let indexes = SearchIndexes::live();
        let (_guard, parent) = tree(&[(".gitignore", "*\n"), ("child/visible.txt", "")]);
        assert_eq!(
            paths(&search(&indexes, &parent.join("child"), "visible").await),
            ["visible.txt"]
        );
        indexes.dispose();
    }

    #[tokio::test]
    async fn gitignore_in_a_repository_applies_with_whitelisted_exceptions() {
        let indexes = SearchIndexes::live();
        let (_guard, root) = tree(&[
            (".git/HEAD", ""),
            (".gitignore", ".vscode/*\n!.vscode/settings.json\n"),
            (".vscode/extensions.json", ""),
            (".vscode/settings.json", ""),
            ("package.json", ""),
        ]);
        let hits = paths(&search(&indexes, &root, "json").await);
        assert!(hits.contains(&".vscode/settings.json".to_owned()));
        assert!(hits.contains(&"package.json".to_owned()));
        assert!(!hits.contains(&".vscode/extensions.json".to_owned()));
        indexes.dispose();
    }

    #[tokio::test]
    async fn equal_scores_sort_by_path_with_at_most_fifty_hits() {
        let indexes = SearchIndexes::live();
        let names: Vec<String> = (0..60)
            .rev()
            .map(|index| format!("file-{index:04}.txt"))
            .collect();
        let files: Vec<(&str, &str)> = names.iter().map(|name| (name.as_str(), "")).collect();
        let (_guard, root) = tree(&files);
        let hits = paths(&search(&indexes, &root, "file").await);
        assert_eq!(hits.len(), 50);
        let mut sorted = hits.clone();
        sorted.sort();
        assert_eq!(hits, sorted);
        assert_eq!(hits[0], "file-0000.txt");
        indexes.dispose();
    }

    #[tokio::test]
    async fn highlight_positions_are_javascript_string_indices() {
        let indexes = SearchIndexes::live();
        let (_guard, root) = tree(&[("文档/报告.md", ""), ("🎉/party.txt", "")]);
        let report = search(&indexes, &root, "报告").await.remove(0);
        assert_eq!(report.path, "文档/报告.md");
        assert_eq!(report.indices, [3, 4]);
        let party = search(&indexes, &root, "'party").await.remove(0);
        assert_eq!(party.path, "🎉/party.txt");
        assert_eq!(party.indices, [3, 4, 5, 6, 7]);
        indexes.dispose();
    }

    #[tokio::test]
    async fn no_hits_or_a_blank_query_give_empty_results() {
        let indexes = SearchIndexes::live();
        let (_guard, root) = tree(&[("hello.txt", "")]);
        assert!(search(&indexes, &root, "zzz").await.is_empty());
        assert!(search(&indexes, &root, "   ").await.is_empty());
        indexes.dispose();
    }

    #[tokio::test]
    async fn missing_or_unavailable_roots_are_errors() {
        let indexes = SearchIndexes::live();
        assert_eq!(
            search_files(&indexes, &[], "a").await.unwrap_err().code,
            "ftai-files/search-roots-missing"
        );
        assert_eq!(
            search_files(&indexes, &roots(&["relative"]), "a")
                .await
                .unwrap_err()
                .code,
            "ftai-files/search-root-unavailable"
        );
        let (_guard, root) = tree(&[("a.txt", "")]);
        let file = text(&root.join("a.txt"));
        let error = search_files(&indexes, &[file.clone()], "a")
            .await
            .unwrap_err();
        assert_eq!(error.code, "ftai-files/search-root-unavailable");
        assert_eq!(error.details, Some(json!({ "root": file })));
        indexes.dispose();
    }

    #[tokio::test]
    async fn no_searches_after_dispose() {
        let indexes = SearchIndexes::live();
        let (_guard, root) = tree(&[("hello.txt", "")]);
        assert_eq!(
            paths(&search(&indexes, &root, "hello").await),
            ["hello.txt"]
        );
        indexes.dispose();
        assert!(search(&indexes, &root, "hello").await.is_empty());
    }
}

/// ripgrep：仓库安装依赖后在 `node_modules/@vscode/ripgrep/bin/rg`，否则找 PATH 上的 `rg`。
fn ripgrep() -> Option<PathBuf> {
    let manifest = Path::new(env!("CARGO_MANIFEST_DIR"));
    let bundled = manifest
        .join("../../../../node_modules/@vscode/ripgrep/bin")
        .join(if cfg!(windows) { "rg.exe" } else { "rg" });
    if bundled.exists() {
        return Some(bundled);
    }
    std::env::var_os("PATH").and_then(|path| {
        std::env::split_paths(&path)
            .map(|dir| dir.join(if cfg!(windows) { "rg.exe" } else { "rg" }))
            .find(|candidate| candidate.exists())
    })
}

/// ripgrep 在搜索根下列出的文件，参数同 0.12 files 插件原先的调用。
fn ripgrep_files(rg: &Path, root: &Path) -> BTreeSet<String> {
    let output = std::process::Command::new(rg)
        .args([
            "--files",
            "--hidden",
            "--follow",
            "--no-config",
            "--no-messages",
            "--glob",
            "!.git",
        ])
        .current_dir(root)
        .output()
        .unwrap();
    String::from_utf8_lossy(&output.stdout)
        .lines()
        .filter(|line| !line.is_empty())
        .map(|line| line.replace('\\', "/"))
        .collect()
}

/// 逐个路径查一遍（`'` 子串语法，只命中含这个文件名的路径），返回搜得到的那些。
async fn searchable(
    indexes: &SearchIndexes,
    root: &Path,
    paths: &BTreeSet<String>,
) -> BTreeSet<String> {
    let mut found = BTreeSet::new();
    for path in paths {
        let name = path.rsplit('/').next().unwrap();
        let hits = search(indexes, root, &format!("'{name}")).await;
        if hits.iter().any(|hit| &hit.path == path) {
            found.insert(path.clone());
        }
    }
    found
}

async fn expect_parity(root: &Path, candidates: &[&str]) {
    let Some(rg) = ripgrep() else {
        eprintln!("skipped: ripgrep not found (run pnpm install first)");
        return;
    };
    let indexes = SearchIndexes::live();
    let listed = ripgrep_files(&rg, root);
    let all: BTreeSet<String> = candidates
        .iter()
        .map(|path| (*path).to_owned())
        .chain(listed.clone())
        .collect();
    // 夹具里既有被列出的、也有被忽略的，对照才有意义
    assert!(!listed.is_empty());
    assert!(all.len() > listed.len());
    assert_eq!(searchable(&indexes, root, &all).await, listed);
    indexes.dispose();
}

mod parity {
    use super::*;

    #[tokio::test]
    async fn git_repository_rules_match_ripgrep() {
        let files = [
            (".git/HEAD", "ref: refs/heads/main\n"),
            (".git/pq-inside-git", ""),
            (
                ".gitignore",
                "build/\n*.out\n!pq-keep.out\n.vscode/*\n!.vscode/pq-settings.json\n",
            ),
            (".ignore", "pq-by-ignore.txt\n"),
            (".rgignore", "pq-by-rgignore.txt\n"),
            ("pq-main.ts", ""),
            ("build/pq-artifact.bin", ""),
            ("pq-drop.out", ""),
            ("pq-keep.out", ""),
            (".vscode/pq-settings.json", ""),
            (".vscode/pq-extensions.json", ""),
            ("src/.gitignore", "pq-generated.ts\n"),
            ("src/pq-generated.ts", ""),
            ("src/pq-lib.ts", ""),
            ("pq-by-ignore.txt", ""),
            ("pq-by-rgignore.txt", ""),
            (".pq-hidden-note", ""),
            (".config/pq-config.json", ""),
            ("vendor/lib/.git", "gitdir: ../../.git/modules/lib\n"),
            ("vendor/lib/pq-vendored.rs", ""),
            ("nested/.git/HEAD", ""),
            ("nested/.gitignore", "pq-nested-ignored.txt\n"),
            ("nested/pq-nested-ignored.txt", ""),
            ("nested/pq-nested-kept.txt", ""),
        ];
        let (_guard, root) = tree(&files);
        let created: Vec<&str> = files.iter().map(|(path, _)| *path).collect();
        expect_parity(&root, &created).await;
    }

    #[tokio::test]
    async fn outside_a_repository_only_ignore_and_rgignore_apply() {
        let files = [
            (".gitignore", "pq-plain-gitignored.txt\n"),
            (".ignore", "pq-plain-ignored.txt\n"),
            (".rgignore", "pq-plain-rgignored.txt\n"),
            ("pq-plain-gitignored.txt", ""),
            ("pq-plain-ignored.txt", ""),
            ("pq-plain-rgignored.txt", ""),
            ("pq-plain-kept.txt", ""),
        ];
        let (_guard, root) = tree(&files);
        let created: Vec<&str> = files.iter().map(|(path, _)| *path).collect();
        expect_parity(&root, &created).await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn follows_symlinks_and_terminates_on_cycles() {
        let (_guard, root) = tree(&[("real/pq-real.txt", ""), (".gitignore", "")]);
        std::os::unix::fs::symlink(root.join("real"), root.join("linked")).unwrap();
        std::os::unix::fs::symlink(
            root.join("real").join("pq-real.txt"),
            root.join("pq-file-link.txt"),
        )
        .unwrap();
        std::os::unix::fs::symlink(&root, root.join("real").join("loop")).unwrap();
        expect_parity(
            &root,
            &[
                "real/pq-real.txt",
                ".gitignore",
                "linked/pq-real.txt",
                "pq-file-link.txt",
                "pq-missing.txt",
            ],
        )
        .await;
    }
}
