//! 模糊搜索（由 0.12 的 `search-indexes.test.ts`、`search.test.ts` 翻译）：索引缓存的策略用假索引；搜索行为用真实的遍历与匹配。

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
