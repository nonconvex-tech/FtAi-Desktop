use super::*;
use ftai_session::{SessionStore, Writer};

/// 样本里的事件（0.12 的内存形状）换成 Rust 的事件。
fn event_of(value: &Value) -> Event {
    let mut event = Event::new(value["type"].as_str().unwrap(), value["data"].clone());
    event.seq = value["seq"].as_u64().unwrap();
    event.time = value["time"].as_u64().unwrap();
    event.surface_op = match &value["surfaceOp"] {
        Value::Null => None,
        Value::String(op) if op == "append" => Some(SurfaceOp::Append),
        op => Some(SurfaceOp::Replace {
            start_seq: op["startSeq"].as_u64().unwrap(),
            end_seq: op["endSeq"].as_u64().unwrap(),
        }),
    };
    event
}

fn event(kind: &str, seq: u64, time: u64, data: Value) -> Event {
    let mut event = if ftai_session::format::SURFACE_TYPES.contains(&kind) {
        Event::surface(kind, data)
    } else {
        Event::new(kind, data)
    };
    event.seq = seq;
    event.time = time;
    event
}

fn user(seq: u64, time: u64, text: &str, kind: &str) -> Event {
    event(
        "user/message",
        seq,
        time,
        json!({ "role": "user", "content": [{ "type": "text", "text": text }], "source": { "kind": kind } }),
    )
}

#[test]
fn context_usage_and_prompt_time_match_0_12_event_by_event() {
    let fixture: Value =
        serde_json::from_str(include_str!("../../tests/fixtures/catalog.json")).unwrap();
    for case in fixture["cases"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let mut fold = Fold::default();
        for (raw, expected) in case["events"]
            .as_array()
            .unwrap()
            .iter()
            .zip(case["expected"].as_array().unwrap())
        {
            fold.apply(&event_of(raw));
            let at = format!("{name} after seq {}", raw["seq"]);
            assert_eq!(json!(fold.last_prompt_at), expected["lastPromptAt"], "{at}");
            let view = fold.pressure.view().map_or(json!("failed"), Value::Object);
            assert_eq!(view, expected["view"], "{at}");
        }
    }
}

#[test]
fn the_row_reads_the_folded_columns() {
    let header = Header::new("s1", 500, Some("/w"));
    let events = vec![
        user(0, 400, "旧的提问（分叉继承来的）", "user"),
        event("request/context", 1, 401, json!({ "contextWindow": 1000 })),
        event(
            "assistant/message",
            2,
            402,
            json!({ "turn": 1, "step": 1, "message": { "role": "assistant", "content": [] }, "usage": { "inputTokens": 120, "outputTokens": 1 } }),
        ),
        event("session/title", 3, 403, json!({ "title": "标题" })),
        event(
            "working-directory/change",
            4,
            404,
            json!({ "cwd": "/w/sub" }),
        ),
    ];
    let entry = Entry {
        header,
        fold: Fold::of(&events),
        file: None,
    };
    let row = serde_json::to_value(row(&entry)).unwrap();
    // 继承的提问比会话头早：排序取会话头的时间
    assert_eq!(row["updatedAt"], 500);
    assert_eq!(row["title"], "标题");
    assert_eq!(row["cwd"], "/w/sub");
    // 空的回复不是模型可见的消息，取样之后表层没变
    assert_eq!(
        row["contextUsage"],
        json!({ "activeContextTokens": 120, "modelContextWindow": 1000 })
    );
    assert_eq!(row["parentSessionId"], Value::Null);
    assert_eq!(row["lastTurnEnd"], Value::Null);
}

#[test]
fn the_row_carries_the_last_turn_end_but_not_one_inherited_from_a_fork() {
    let end = |seq, time, kind: &str| {
        event(
            "turn/end",
            seq,
            time,
            json!({ "turn": 1, "reason": { "kind": kind } }),
        )
    };
    let entry = |created_at, events: Vec<Event>| Entry {
        header: Header::new("s1", created_at, Some("/w")),
        fold: Fold::of(&events),
        file: None,
    };
    let row_of = |entry: &Entry| serde_json::to_value(row(entry)).unwrap();
    let ended = entry(100, vec![end(0, 200, "completed"), end(1, 300, "error")]);
    assert_eq!(
        row_of(&ended)["lastTurnEnd"],
        json!({ "at": 300, "reason": "error" })
    );
    // 分叉出的会话继承的结束比会话头早：不算这个会话自己的一轮
    let forked = entry(500, vec![end(0, 300, "completed")]);
    assert_eq!(row_of(&forked)["lastTurnEnd"], Value::Null);
}

#[test]
fn the_catalog_folds_the_web_search_switch_and_data_source_selections() {
    let header = Header::new("s1", 1, Some("/w"));
    let row = |events: &[Event]| {
        serde_json::to_value(row(&Entry {
            header: header.clone(),
            fold: Fold::of(events),
            file: None,
        }))
        .unwrap()
    };
    // 没有记录时：联网搜索开着，数据源没有勾选
    assert_eq!(row(&[])["webSearchEnabled"], true);
    assert_eq!(row(&[])["dataSourceSelections"], json!([]));
    // 联网搜索取最后一条布尔值，不是布尔的记录不改
    let events = [
        event(
            "plugin:ftai/web-search",
            0,
            100,
            json!({ "enabled": false }),
        ),
        event(
            "plugin:ftai/web-search",
            1,
            101,
            json!({ "enabled": "yes" }),
        ),
    ];
    assert_eq!(row(&events)["webSearchEnabled"], false);
    // 数据源取最后一条，照插件的规整：id 不合规、重复的丢掉，分类去重，分类不是数组的整条丢掉
    let events = [
        event(
            "plugin:ftai/data-sources",
            0,
            100,
            json!({ "selections": [{ "sourceId": "old" }] }),
        ),
        event(
            "plugin:ftai/data-sources",
            1,
            101,
            json!({ "selections": [
                { "sourceId": "ftshare", "categoryIds": ["a", "b", "a", 3] },
                { "sourceId": "ftshare" },
                { "sourceId": "-bad" },
                { "sourceId": "bad id" },
                { "sourceId": "odd", "categoryIds": "x" },
                { "sourceId": "odd" },
                "plain",
                { "sourceId": "fin_powers", "categoryIds": null },
            ] }),
        ),
    ];
    assert_eq!(
        row(&events)["dataSourceSelections"],
        json!([
            { "sourceId": "ftshare", "categoryIds": ["a", "b"] },
            { "sourceId": "fin_powers" },
        ])
    );
    // 最后一条不是数组时清空
    let mut cleared = events.to_vec();
    cleared.push(event(
        "plugin:ftai/data-sources",
        2,
        102,
        json!({ "selections": null }),
    ));
    assert_eq!(row(&cleared)["dataSourceSelections"], json!([]));
}

/// 另一个进程（0.12、导入器）写下的会话：直接经存储建，写完放下写锁。
fn write_elsewhere(store: &SessionStore, id: &str, created_at: u64, events: Vec<Event>) -> Writer {
    let mut writer = store
        .create_writer(Header::new(id, created_at, Some("/w")))
        .unwrap();
    writer.append(events).unwrap();
    writer
}

fn ids(rows: &[CatalogRow]) -> Vec<&str> {
    rows.iter().map(|row| row.id.as_str()).collect()
}

#[test]
fn sessions_written_by_other_processes_are_reread_by_stamp() {
    let home = tempfile::tempdir().unwrap();
    let store = SessionStore::new(home.path());
    let catalog = Catalog::default();
    let mut a = write_elsewhere(&store, "a", 10, vec![user(0, 100, "一", "user")]);
    drop(write_elsewhere(
        &store,
        "b",
        20,
        vec![user(0, 200, "二", "user")],
    ));
    let rows = catalog.snapshot(&store);
    assert_eq!(ids(&rows), ["b", "a"]);
    // a 又被写了一条提问：按戳发现、重读，排到前面；没变的 b 不重读
    let mut later = user(0, 300, "三", "user");
    later.time = 300;
    a.append(vec![later]).unwrap();
    let rows = catalog.snapshot(&store);
    assert_eq!(ids(&rows), ["a", "b"]);
    assert_eq!(rows[0].updated_at, 300);
    // 已安排的任务投递的消息不算提问
    a.append(vec![user(0, 400, "定时", "schedule")]).unwrap();
    assert_eq!(catalog.snapshot(&store)[0].updated_at, 300);
    // 文件不在了：从目录里去掉
    std::fs::remove_dir_all(a.path().parent().unwrap()).unwrap();
    assert_eq!(ids(&catalog.snapshot(&store)), ["b"]);
}

/// 排序时间相同的会话按 0.12 会话查询的顺序：建立时间从新到旧，再按 id。
#[test]
fn ties_follow_0_12_session_query_order() {
    let home = tempfile::tempdir().unwrap();
    let store = SessionStore::new(home.path());
    // 都只有同一时刻的一次提问：排序时间相同
    for (id, created_at) in [("b", 10), ("c", 20), ("a", 10), ("d", 5)] {
        let mut asked = user(0, 0, "问", "user");
        asked.time = 50;
        drop(write_elsewhere(&store, id, created_at, vec![asked]));
    }
    let rows = Catalog::default().snapshot(&store);
    assert_eq!(ids(&rows), ["c", "a", "b", "d"]);
}

#[test]
fn this_process_folds_as_it_records_and_notifies_on_row_changes() {
    let home = tempfile::tempdir().unwrap();
    let store = SessionStore::new(home.path());
    let catalog = Catalog::default();
    let mut watch = catalog.watch();
    let header = Header::new("s", 10, Some("/w"));
    // 新建、还没落盘的会话也在目录里
    catalog.observe(&header, &[], None);
    assert!(watch.try_recv().is_ok());
    assert_eq!(ids(&catalog.snapshot(&store)), ["s"]);

    let mut writer = store.create_writer(header.clone()).unwrap();
    let mut events = writer.append(vec![user(0, 100, "一", "user")]).unwrap();
    catalog.observe(&header, &events, Some(writer.path()));
    assert!(watch.try_recv().is_ok());
    // 不改这一行的事件不通知
    events.extend(
        writer
            .append(vec![event(
                "step/end",
                0,
                101,
                json!({ "turn": 1, "step": 1 }),
            )])
            .unwrap(),
    );
    catalog.observe(&header, &events, Some(writer.path()));
    assert!(watch.try_recv().is_err());
    // 本进程写过的戳已经记下：取快照时不重读，结果与重读一致
    let rows = catalog.snapshot(&store);
    assert_eq!(rows[0].updated_at, 100);
    assert_eq!(
        catalog.rows.lock().unwrap().entries["s"].fold.next_seq,
        2,
        "folded once, not twice"
    );
}

#[test]
fn incremental_and_full_folds_agree() {
    let fixture: Value =
        serde_json::from_str(include_str!("../../tests/fixtures/catalog.json")).unwrap();
    for case in fixture["cases"].as_array().unwrap() {
        let events: Vec<Event> = case["events"]
            .as_array()
            .unwrap()
            .iter()
            .map(event_of)
            .collect();
        let header = Header::new("s", 1, Some("/w"));
        let catalog = Catalog::default();
        // 分几次记下，每次给出到此为止的整个日志
        for end in [1, 3, events.len()] {
            catalog.observe(&header, &events[..end.min(events.len())], None);
        }
        let whole = Entry {
            header: header.clone(),
            fold: Fold::of(&events),
            file: None,
        };
        let rows = catalog.rows.lock().unwrap();
        assert_eq!(row(&rows.entries["s"]), row(&whole), "{}", case["name"]);
    }
}
