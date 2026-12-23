use super::*;
use crate::catalog::{APP_RECORD, Catalog};
use serde_json::json;
use std::collections::HashSet;

/// 一个数据目录、它的会话目录与索引；索引线程的活在 [`Host::settle`] 里同步做完。
struct Host {
    home: tempfile::TempDir,
    catalog: Catalog,
    worker: Worker,
    archived: HashSet<String>,
}

fn attach(home: &Path) -> (Catalog, Worker) {
    let catalog = Catalog::default();
    let (sender, receiver) = channel();
    let path = home.join(INDEX_FILE);
    catalog.search.path.set(path.clone()).unwrap();
    catalog.search.jobs.set(sender).ok().unwrap();
    let mut worker = Worker::open(
        path,
        SessionStore::new(home),
        catalog.search.shared.clone(),
        receiver,
    )
    .unwrap();
    worker.plan().unwrap();
    (catalog, worker)
}

fn user(text: &str) -> Event {
    Event::surface(
        "user/message",
        json!({ "role": "user", "content": [{ "type": "text", "text": text }], "source": { "kind": "user" } }),
    )
}

fn assistant(text: &str) -> Event {
    Event::surface(
        "assistant/message",
        json!({ "turn": 1, "step": 1, "message": { "role": "assistant", "content": [{ "type": "text", "text": text }] } }),
    )
}

fn title(text: &str) -> Event {
    Event::new("session/title", json!({ "title": text }))
}

fn at(time: u64, mut event: Event) -> Event {
    event.time = time;
    event
}

impl Host {
    fn new() -> Host {
        let home = tempfile::tempdir().unwrap();
        let (catalog, worker) = attach(home.path());
        Host {
            home,
            catalog,
            worker,
            archived: HashSet::new(),
        }
    }

    fn store(&self) -> SessionStore {
        SessionStore::new(self.home.path())
    }

    /// 直接写进存储，不经过会话目录（导入器、别的进程）。
    fn write(&self, header: Header, events: Vec<Event>) {
        self.store()
            .create_writer(header)
            .unwrap()
            .append(events)
            .unwrap();
    }

    fn session(&self, id: &str, created_at: u64, events: Vec<Event>) {
        self.write(Header::new(id, created_at, Some("/w")), events);
    }

    /// 本进程续写：落盘之后随记随收。
    fn append(&self, id: &str, events: Vec<Event>) {
        let (mut writer, loaded) = self.store().open_writer(id).unwrap().unwrap();
        let mut all = loaded.events;
        self.catalog
            .observe(writer.header(), &all, Some(writer.path()));
        all.extend(writer.append(events).unwrap());
        self.catalog
            .observe(writer.header(), &all, Some(writer.path()));
    }

    /// 目录取一次快照（发现直接写进存储的会话并转告索引），再把索引线程的活做完。
    fn settle(&mut self) {
        self.catalog.snapshot(&self.store());
        self.worker.settle();
    }

    fn restart(self) -> Host {
        let Host {
            home,
            catalog,
            worker,
            archived,
        } = self;
        drop((catalog, worker));
        let (catalog, worker) = attach(home.path());
        Host {
            home,
            catalog,
            worker,
            archived,
        }
    }

    fn result(&self, query: &str) -> SessionSearchResult {
        let store = self.store();
        self.catalog
            .search
            .search(query, &self.catalog.searchable(&store, &self.archived))
    }

    fn ids(&self, query: &str) -> Vec<String> {
        self.result(query)
            .hits
            .into_iter()
            .map(|hit| hit.session_id)
            .collect()
    }

    fn hit(&self, query: &str) -> SessionSearchHit {
        let mut hits = self.result(query).hits;
        assert_eq!(hits.len(), 1, "{query}");
        hits.remove(0)
    }
}

#[test]
fn chinese_and_english_keywords_find_the_message_that_holds_them() {
    let mut host = Host::new();
    host.session(
        "a",
        1,
        vec![
            at(10, user("帮我看看贵州茅台Q3的营收")),
            at(20, assistant("营收同比增长，DeepSeek 总结如下")),
        ],
    );
    host.session("b", 2, vec![at(30, user("五粮液的股价"))]);
    host.settle();

    let hit = host.hit("茅台");
    assert_eq!(
        (hit.session_id.as_str(), hit.match_kind, hit.scattered),
        ("a", MatchKind::Content, false)
    );
    assert_eq!(
        (hit.role, hit.message_seq, hit.matched_at),
        (Some(MessageRole::User), Some(0), Some(10))
    );
    assert_eq!(hit.snippet.as_deref(), Some("帮我看看贵州茅台Q3的营收"));

    let hit = host.hit("deep");
    assert_eq!(
        (hit.role, hit.message_seq),
        (Some(MessageRole::Assistant), Some(1))
    );
    // 相邻才算：两个字都有但不连着
    assert!(host.ids("茅州").is_empty());
    // 英文按词的开头，不是任意子串
    assert!(host.ids("seek").is_empty());
    assert_eq!(host.ids("茅台 q3"), ["a"]);
    // 单个字只看标题
    assert!(host.ids("茅").is_empty());
    assert!(host.ids("  ").is_empty());
}

#[test]
fn titles_rank_first_then_whole_messages_then_scattered_ones_each_by_recency() {
    let mut host = Host::new();
    host.session(
        "scattered",
        9,
        vec![at(900, user("先说茅台")), at(901, assistant("再说财报"))],
    );
    host.session("whole-old", 1, vec![at(100, user("茅台的财报"))]);
    host.session("whole-new", 2, vec![at(200, user("财报里的茅台"))]);
    host.session("titled", 3, vec![at(50, user("你好")), title("茅台财报")]);
    host.session("mixed", 4, vec![at(800, user("看财报")), title("茅台")]);
    host.session("partial", 5, vec![at(700, user("只有茅台"))]);
    host.settle();

    let hits = host.result("茅台 财报").hits;
    let order: Vec<_> = hits
        .iter()
        .map(|hit| (hit.session_id.as_str(), hit.match_kind, hit.scattered))
        .collect();
    assert_eq!(
        order,
        [
            ("titled", MatchKind::Title, false),
            ("whole-new", MatchKind::Content, false),
            ("whole-old", MatchKind::Content, false),
            ("scattered", MatchKind::Content, true),
            ("mixed", MatchKind::Both, true),
        ]
    );
    assert_eq!(hits[4].message_seq, Some(0));
}

#[test]
fn each_session_gives_its_latest_match_and_a_chatty_one_does_not_crowd_out_the_rest() {
    let mut host = Host::new();
    host.session(
        "chatty",
        1,
        (0..2_000).map(|n| at(1_000 + n, user("茅台"))).collect(),
    );
    host.session("quiet", 2, vec![at(500, user("茅台"))]);
    host.settle();
    let hits = host.result("茅台").hits;
    assert_eq!(
        hits.iter()
            .map(|hit| hit.session_id.as_str())
            .collect::<Vec<_>>(),
        ["chatty", "quiet"]
    );
    assert_eq!(hits[0].message_seq, Some(1_999));
}

#[test]
fn sessions_titled_with_the_keywords_do_not_use_up_the_room_for_content_matches() {
    let mut host = Host::new();
    // 标题与正文都有全部关键词的会话，比只在正文里命中的都新，数量占满一份上限
    for n in 0..MAX_HITS as u64 + 5 {
        host.session(
            &format!("titled-{n}"),
            100 + n,
            vec![at(1_000 + n, user("茅台的财报")), title("茅台财报")],
        );
    }
    host.session("whole", 2, vec![at(20, user("财报里的茅台"))]);
    host.session(
        "scattered",
        1,
        vec![at(10, user("先说茅台")), at(11, user("再说财报"))],
    );
    host.settle();

    let hits = host.result("茅台 财报").hits;
    let (titled, rest) = hits.split_at(MAX_HITS);
    assert!(titled.iter().all(|hit| hit.match_kind == MatchKind::Both));
    assert_eq!(
        rest.iter()
            .map(|hit| (hit.session_id.as_str(), hit.scattered))
            .collect::<Vec<_>>(),
        [("whole", false), ("scattered", true)]
    );
}

#[test]
fn separate_text_blocks_of_a_message_do_not_run_together() {
    let mut host = Host::new();
    let blocks = json!([
        { "type": "text", "text": "说完营收" },
        { "type": "text", "text": "增长放缓 deep" },
        { "type": "text", "text": "seek" },
        { "type": "file", "attachment": { "name": "三季报.pdf" } },
    ]);
    host.session(
        "a",
        1,
        vec![Event::surface(
            "user/message",
            json!({ "role": "user", "content": blocks, "source": { "kind": "user" } }),
        )],
    );
    host.settle();
    for query in ["营收", "增长", "seek", "三季报", "营收 增长"] {
        assert_eq!(host.ids(query), ["a"], "{query}");
    }
    for query in ["收增", "deepseek", "k三"] {
        assert!(host.ids(query).is_empty(), "{query}");
    }
}

#[test]
fn messages_recorded_by_this_process_are_added_once() {
    let mut host = Host::new();
    host.session("a", 1, vec![user("第一条茅台")]);
    // 索引还没补到它时就又记了一条：从文件补齐，不重不漏
    host.append("a", vec![assistant("第二条五粮液")]);
    host.settle();
    assert_eq!(host.hit("五粮液").message_seq, Some(1));
    host.append("a", vec![user("第三条汾酒")]);
    host.settle();
    assert_eq!(host.hit("汾酒").message_seq, Some(2));
    assert_eq!(host.hit("第一条").message_seq, Some(0));
    let reader = Reader::open(&host.home.path().join(INDEX_FILE)).unwrap();
    let mut seqs = Vec::new();
    let query = Query::parse("第 条");
    reader
        .scan(&query.content_terms(), |hit| {
            seqs.push(hit.seq);
            true
        })
        .unwrap();
    assert_eq!(seqs, [2, 1, 0]);
}

#[test]
fn sessions_written_or_deleted_outside_are_followed() {
    let mut host = Host::new();
    host.session("a", 1, vec![user("茅台")]);
    host.settle();
    // 别的进程写进来的，会话目录取快照时发现并转告索引
    host.session("b", 2, vec![user("茅台镇")]);
    host.settle();
    assert_eq!(host.ids("茅台"), ["b", "a"]);

    host.store().delete("a").unwrap();
    host.settle();
    assert_eq!(host.ids("茅台"), ["b"]);
    // 删掉之后同一个 id 又建了一个：旧的内容不留
    host.store().delete("b").unwrap();
    host.session("b", 3, vec![user("汾酒"), user("五粮液")]);
    host.settle();
    assert!(host.ids("茅台").is_empty());
    assert_eq!(host.ids("五粮液"), ["b"]);
}

#[test]
fn a_removed_session_leaves_the_index_at_once() {
    let mut host = Host::new();
    host.session("a", 1, vec![user("茅台")]);
    host.settle();
    host.catalog
        .search
        .removed(vec!["a".into(), "missing".into()]);
    host.settle();
    let reader = Reader::open(&host.home.path().join(INDEX_FILE)).unwrap();
    assert!(reader.sessions().unwrap().is_empty());
    reader
        .scan(&Query::parse("茅台").content_terms(), |_| {
            panic!("the message is still indexed")
        })
        .unwrap();
}

#[test]
fn archived_sessions_and_ones_the_user_does_not_see_are_left_out() {
    let mut host = Host::new();
    host.session("plain", 1, vec![user("茅台")]);
    host.session("archived", 2, vec![user("茅台"), title("茅台")]);
    let mut subagent = Header::new("subagent", 3, Some("/w"));
    subagent.origin = Some("subagent".into());
    subagent.parent_session = Some("plain".into());
    host.write(subagent, vec![user("茅台"), title("茅台")]);
    let mut record = Event::new(APP_RECORD, json!({ "profile": "app", "listed": false }));
    record.ignorable = true;
    host.session("unlisted", 4, vec![record, user("茅台"), title("茅台")]);
    host.settle();

    assert_eq!(host.ids("茅台"), ["archived", "plain"]);
    host.archived.insert("archived".into());
    assert_eq!(host.ids("茅台"), ["plain"]);
    // 取消归档立即搜得到：索引里一直留着
    host.archived.clear();
    assert_eq!(host.ids("茅台"), ["archived", "plain"]);
}

fn fork(id: &str, parent: &str, created_at: u64) -> Header {
    let mut header = Header::new(id, created_at, Some("/w"));
    header.parent_session = Some(parent.into());
    header.is_seeded = true;
    header
}

#[test]
fn forks_index_only_their_own_messages() {
    let mut host = Host::new();
    let inherited = vec![at(10, user("茅台的背景")), at(20, assistant("茅台是白酒"))];
    host.session("source", 1, inherited.clone());
    host.write(
        fork("fork", "source", 100),
        [inherited, vec![at(110, user("改聊汾酒"))]].concat(),
    );
    host.settle();
    // 继承来的只在来源里出现一次
    assert_eq!(host.ids("茅台"), ["source"]);
    assert_eq!(host.ids("汾酒"), ["fork"]);
}

#[test]
fn an_archived_source_is_found_through_the_fork_that_continues_it() {
    let mut host = Host::new();
    let first = vec![
        at(10, user("茅台的背景")),
        at(20, assistant("茅台是白酒")),
        at(30, user("再看五粮液")),
    ];
    host.session("source", 1, first.clone());
    // 编辑第三条重发：从它之前分叉，原会话归档；再编辑一次又是一层
    let second = [first[..2].to_vec(), vec![at(110, user("再看汾酒"))]].concat();
    host.write(fork("edited", "source", 100), second.clone());
    host.write(
        fork("edited-again", "edited", 200),
        [second, vec![at(210, user("最后看洋河"))]].concat(),
    );
    host.settle();
    host.archived.extend(["source".into(), "edited".into()]);

    let hit = host.hit("茅台");
    assert_eq!(
        (hit.session_id.as_str(), hit.message_seq),
        ("edited-again", Some(1))
    );
    assert_eq!(host.hit("汾酒").message_seq, Some(2));
    assert_eq!(host.ids("洋河"), ["edited-again"]);
    // 分叉点之后的只在归档的原会话里，不冒充成分叉的
    assert!(host.ids("五粮液").is_empty());
}

#[test]
fn the_first_build_is_reported_until_it_finishes_and_only_then() {
    let mut host = Host::new();
    host.session("a", 1, vec![user("茅台"), title("茅台酒")]);
    // 还没补齐：标题照常能搜
    let result = host.result("茅台");
    assert!(result.indexing);
    assert_eq!(result.hits[0].match_kind, MatchKind::Title);
    host.settle();
    let result = host.result("茅台");
    assert!(!result.indexing);
    assert_eq!(result.hits[0].match_kind, MatchKind::Both);

    // 重启后沿用，补上停机期间写的也不再算首次
    host.session("b", 2, vec![user("茅台镇")]);
    let mut host = host.restart();
    assert!(!host.result("茅台").indexing);
    host.settle();
    assert_eq!(host.ids("茅台"), ["a", "b"]);
}

#[test]
fn a_damaged_or_outdated_index_is_rebuilt() {
    let mut host = Host::new();
    host.session("a", 1, vec![user("茅台")]);
    host.settle();
    let path = host.home.path().join(INDEX_FILE);

    let home = host.home;
    drop((host.catalog, host.worker));
    std::fs::write(
        &path,
        b"not a database, just some bytes that are long enough to be read",
    )
    .unwrap();
    let (catalog, worker) = attach(home.path());
    let mut host = Host {
        home,
        catalog,
        worker,
        archived: HashSet::new(),
    };
    assert!(host.result("茅台").indexing);
    host.settle();
    assert_eq!(host.ids("茅台"), ["a"]);

    rusqlite::Connection::open(&path)
        .unwrap()
        .pragma_update(None, "user_version", 999)
        .unwrap();
    let mut host = host.restart();
    host.settle();
    assert_eq!(host.ids("茅台"), ["a"]);
}

#[test]
fn damage_found_while_searching_is_repaired_in_place() {
    let mut host = Host::new();
    host.session("a", 1, vec![user("茅台")]);
    host.settle();
    // 倒排的内部表被写坏：打开时看不出来，查询时才报
    rusqlite::Connection::open(host.home.path().join(INDEX_FILE))
        .unwrap()
        .execute(
            "UPDATE terms_data SET block = x'ffffffffffffffffffffffffffffffff'",
            [],
        )
        .unwrap();
    assert!(host.ids("茅台").is_empty());
    host.settle();
    assert_eq!(host.ids("茅台"), ["a"]);
}

#[test]
fn unreadable_session_files_do_not_stop_the_others() {
    let mut host = Host::new();
    host.session("bad", 1, vec![user("茅台")]);
    let log = host
        .store()
        .find("bad")
        .unwrap()
        .dir
        .join(ftai_session::paths::LOG_FILE);
    std::fs::write(log, b"garbage").unwrap();
    host.session("good", 2, vec![user("茅台")]);
    host.settle();
    assert_eq!(host.ids("茅台"), ["good"]);
}
