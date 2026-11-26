//! 会话存储的读写：建立、追加、重新打开、写锁互斥；以及读 0.12 写下的真实会话（给了样本目录时）。

use ftai_session::{Event, Header, SessionStore, SurfaceOp};
use serde_json::json;

#[test]
fn create_append_reopen() {
    let home = tempfile::tempdir().unwrap();
    let store = SessionStore::new(home.path());
    let header = Header::new("session-a", 1_792_000_000_000, Some("/Users/me/project"));
    let mut writer = store.create_writer(header.clone()).unwrap();
    // 第一次追加前文件不存在（同 0.12：空会话不落盘）
    assert!(store.find("session-a").is_none());
    let written = writer
        .append(vec![
            Event::new("turn/start", json!({ "turn": 1 })),
            Event::surface("user/message", json!({ "role": "user" })),
        ])
        .unwrap();
    assert_eq!(
        written.iter().map(|event| event.seq).collect::<Vec<_>>(),
        [0, 1]
    );
    writer
        .append(vec![Event::new(
            "turn/end",
            json!({ "turn": 1, "reason": { "kind": "completed" } }),
        )])
        .unwrap();

    let dir = home.path().join("sessions/--Users-me-project--/session-a");
    assert!(dir.join("session.v4.jsonl.zstd").is_file());
    // 写锁在 POSIX 上是目录里的 session.lock，Windows 上是内核信号量、不建文件（同 0.12）
    assert_eq!(dir.join("session.lock").is_file(), cfg!(unix));
    // 临时文件不留下
    assert_eq!(
        std::fs::read_dir(&dir).unwrap().count(),
        if cfg!(unix) { 2 } else { 1 }
    );

    let loaded = store.read("session-a").unwrap().unwrap();
    assert_eq!(loaded.header, header);
    assert_eq!(loaded.events.len(), 3);
    assert_eq!(loaded.events[1].surface_op, Some(SurfaceOp::Append));
    assert_eq!(store.list().len(), 1);

    // 写锁：同一会话只能有一个写句柄
    assert!(store.open_writer("session-a").is_err());
    drop(writer);
    let (mut writer, loaded) = store.open_writer("session-a").unwrap().unwrap();
    assert_eq!(writer.next_seq(), loaded.events.len() as u64);
    writer
        .append(vec![Event::new("session/end-seed", json!({}))])
        .unwrap();
    assert_eq!(store.read("session-a").unwrap().unwrap().events[3].seq, 3);
}

/// 读 0.12 写下的真实会话：`FTAI_SESSION_SAMPLES` 指向一个 FTAI_HOST_HOME（只读）。没给时跳过。
#[test]
fn reads_sessions_written_by_0_12() {
    let Ok(home) = std::env::var("FTAI_SESSION_SAMPLES") else {
        return;
    };
    let store = SessionStore::new(std::path::Path::new(&home));
    let listed = store.list();
    assert!(!listed.is_empty(), "no sessions under {home}");
    let mut events = 0;
    for session in &listed {
        let loaded = store.read(&session.header.id).unwrap().unwrap();
        assert!(!loaded.torn, "{} torn", session.header.id);
        // 写出的行与读入的一致（键序、范围编码与 0.12 相同）
        for event in &loaded.events {
            let again = Event::from_line(&event.to_line()).unwrap();
            assert_eq!(&again, event);
        }
        events += loaded.events.len();
    }
    eprintln!("read {} sessions, {events} events", listed.len());
}
