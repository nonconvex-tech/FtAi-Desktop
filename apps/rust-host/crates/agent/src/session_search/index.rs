//! 索引文件：`$FTAI_HOST_HOME/search-index.sqlite`。它只是会话日志的派生，读不了、版本不同就整个删掉重建，不影响会话。
//!
//! - `messages` 存原文（取片段用），`terms` 是无内容的 FTS5 表，只存倒排与位置，两者以同一个 rowid 对应。
//! - rowid 由消息时间得出（[`rowid_base`]）：FTS5 按 rowid 倒序给出结果时不用排序，取最近的若干条命中不必读完整条倒排链。
//! - 写只在索引线程上，读另开只读连接（WAL），互不等待。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use ftai_session::Stamp;
use rusqlite::{Connection, ErrorCode, OpenFlags, OptionalExtension, params};

use super::extract::{Message, Role};
use super::text::{Term, normalize};

/// 表结构、切分规则或收录口径变了就加一：旧索引删掉重建。
const SCHEMA_VERSION: i64 = 2;
/// 两个连接的页缓存上限（KiB）。
const WRITER_CACHE_KIB: i64 = 8 * 1024;
const READER_CACHE_KIB: i64 = 16 * 1024;

/// `hashsize` 是倒排在内存里攒到多大写一次段（字节）：默认 1 MiB 时首次建索引会写出很多小段再反复合并。
const SCHEMA: &str = "
CREATE TABLE sessions (
    key INTEGER PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    log TEXT NOT NULL,
    len INTEGER NOT NULL,
    modified INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    next_seq INTEGER NOT NULL,
    parent TEXT,
    inherited INTEGER NOT NULL,
    skipped INTEGER NOT NULL
);
CREATE TABLE messages (
    id INTEGER PRIMARY KEY,
    session INTEGER NOT NULL,
    seq INTEGER NOT NULL,
    role INTEGER NOT NULL,
    time INTEGER NOT NULL,
    text TEXT NOT NULL
);
CREATE INDEX messages_by_session ON messages (session);
CREATE VIRTUAL TABLE terms USING fts5(text, content='', contentless_delete=1, tokenize='unicode61', prefix='2 3');
INSERT INTO terms (terms, rank) VALUES ('hashsize', 4194304);
CREATE TABLE build (complete INTEGER NOT NULL);
INSERT INTO build VALUES (0);
";

/// 库坏了、不是数据库：删掉重建能恢复。其余错误（忙、磁盘满）只放弃这一次。
pub(super) fn is_broken(error: &rusqlite::Error) -> bool {
    matches!(
        error.sqlite_error_code(),
        Some(ErrorCode::DatabaseCorrupt | ErrorCode::NotADatabase)
    )
}

/// 写进日志的只有错误码：SQLite 的说明里可能带着查询式，也就是用户搜的词。
pub(super) fn code(error: &rusqlite::Error) -> String {
    error
        .sqlite_error_code()
        .map_or_else(|| "unknown".to_owned(), |code| format!("{code:?}"))
}

/// 查询那一侧发现库坏了时，写的一侧按同样的错误处理。
pub(super) fn damaged() -> rusqlite::Error {
    rusqlite::Error::SqliteFailure(
        rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_CORRUPT),
        None,
    )
}

/// 日志文件的戳在库里的写法；读不到戳时写 0，下次扫描会重读。
fn stamp_columns(stamp: Option<Stamp>) -> (i64, i64) {
    stamp.map_or((0, 0), |stamp| {
        let modified = stamp
            .modified
            .duration_since(UNIX_EPOCH)
            .map_or(0, |since| since.as_nanos());
        (stamp.len as i64, modified as i64)
    })
}

/// 消息在两张表里的 rowid 从哪个值试起：高位是时间，低 16 位区分同一毫秒的消息（导入的会话常整批同一时间）。
fn rowid_base(time: u64, session: i64, seq: u64) -> i64 {
    let spread = (session as u64).wrapping_mul(31).wrapping_add(seq) & 0xffff;
    ((time.min((1 << 46) - 1) << 16) | spread) as i64
}

/// 库里记着的一个日志文件。
pub(super) struct Known {
    pub id: String,
    len: i64,
    modified: i64,
    skipped: bool,
}

impl Known {
    /// 不用重读：没变过，或是不收的会话（子 agent）。
    pub(super) fn current(&self, stamp: Stamp) -> bool {
        self.skipped || (self.len, self.modified) == stamp_columns(Some(stamp))
    }
}

/// 库里一个会话的进度。
#[derive(Clone, Copy)]
pub(super) struct Progress {
    key: i64,
    pub created_at: u64,
    pub next_seq: u64,
    inherited: u64,
}

/// 要写进索引的一个会话：新增的消息与读到的位置。
pub(super) struct Update {
    pub id: String,
    pub log: PathBuf,
    /// 读之前取的戳：之后的写入会让它对不上，下次再补。
    pub stamp: Option<Stamp>,
    pub created_at: u64,
    pub next_seq: u64,
    /// 分叉的来源会话。
    pub parent: Option<String>,
    /// 分叉继承来的消息到哪个 seq 为止（不含）；它们不进索引，查询时据此归回来源的那一份。
    pub inherited: u64,
    /// 不收的会话（子 agent）：只记文件，之后不再读它。
    pub skipped: bool,
    /// 丢掉以前收的，从头来过。
    pub replace: bool,
    pub messages: Vec<Message>,
}

pub(super) struct Index {
    connection: Connection,
}

impl Index {
    /// 打开写连接；没有时建出，版本不同时为 None，由调用方删掉重建。
    pub(super) fn open(path: &Path) -> rusqlite::Result<Option<Index>> {
        let mut connection = Connection::open(path)?;
        connection.busy_timeout(std::time::Duration::from_secs(5))?;
        connection.pragma_update(None, "journal_mode", "WAL")?;
        // 丢了最后几次提交只是少几条，下次按文件的戳补上；不必每次落盘
        connection.pragma_update(None, "synchronous", "NORMAL")?;
        connection.pragma_update(None, "cache_size", -WRITER_CACHE_KIB)?;
        connection.pragma_update(None, "journal_size_limit", 16 * 1024 * 1024)?;
        let version: i64 = connection.pragma_query_value(None, "user_version", |row| row.get(0))?;
        let tables: i64 =
            connection.query_row("SELECT count(*) FROM sqlite_master", [], |row| row.get(0))?;
        if tables == 0 {
            let transaction = connection.transaction()?;
            transaction.execute_batch(SCHEMA)?;
            transaction.pragma_update(None, "user_version", SCHEMA_VERSION)?;
            transaction.commit()?;
        } else if version != SCHEMA_VERSION {
            return Ok(None);
        }
        Ok(Some(Index { connection }))
    }

    /// 不连着任何文件：重建之前用它换下原来的连接。
    pub(super) fn detached() -> rusqlite::Result<Index> {
        Ok(Index {
            connection: Connection::open_in_memory()?,
        })
    }

    /// 首次建索引做完了没有。
    pub(super) fn complete(&self) -> rusqlite::Result<bool> {
        self.connection
            .query_row("SELECT complete FROM build", [], |row| row.get(0))
    }

    /// 记下首次建索引做完了。那时页缓存已经涨满，之后只是零星地写，用不着，还给系统。
    pub(super) fn mark_complete(&self) -> rusqlite::Result<()> {
        let first = self
            .connection
            .execute("UPDATE build SET complete = 1 WHERE complete = 0", [])?
            > 0;
        if first {
            self.connection.execute_batch("PRAGMA shrink_memory")?;
        }
        Ok(())
    }

    /// 库里记着的日志文件。
    pub(super) fn known(&self) -> rusqlite::Result<HashMap<PathBuf, Known>> {
        let mut statement = self
            .connection
            .prepare_cached("SELECT log, id, len, modified, skipped FROM sessions")?;
        let rows = statement.query_map([], |row| {
            let log: String = row.get(0)?;
            let known = Known {
                id: row.get(1)?,
                len: row.get(2)?,
                modified: row.get(3)?,
                skipped: row.get(4)?,
            };
            Ok((PathBuf::from(log), known))
        })?;
        rows.collect()
    }

    pub(super) fn progress(&self, id: &str) -> rusqlite::Result<Option<Progress>> {
        progress_in(&self.connection, id)
    }

    /// 一次事务写一批会话。
    pub(super) fn write(&mut self, updates: Vec<Update>) -> rusqlite::Result<()> {
        let transaction = self.connection.transaction()?;
        let mut pending: Vec<(i64, i64, Message)> = Vec::new();
        for update in updates {
            let progress = progress_in(&transaction, &update.id)?;
            if let Some(progress) = progress.filter(|_| update.replace) {
                delete_messages(&transaction, progress.key)?;
            }
            let from = progress
                .filter(|_| !update.replace)
                .map_or(0, |progress| progress.next_seq);
            let inherited = progress
                .filter(|_| !update.replace)
                .map_or(0, |progress| progress.inherited);
            let (len, modified) = stamp_columns(update.stamp);
            let key: i64 = transaction
                .prepare_cached(
                    "INSERT INTO sessions (id, log, len, modified, created_at, next_seq, parent, inherited, skipped)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
                     ON CONFLICT (id) DO UPDATE SET log = ?2, len = ?3, modified = ?4, created_at = ?5,
                         next_seq = ?6, parent = ?7, inherited = ?8, skipped = ?9
                     RETURNING key",
                )?
                .query_row(
                    params![
                        update.id,
                        update.log.to_string_lossy(),
                        len,
                        modified,
                        update.created_at,
                        update.next_seq.max(from),
                        update.parent,
                        update.inherited.max(inherited),
                        update.skipped,
                    ],
                    |row| row.get(0),
                )?;
            // 随记随收与读文件会重叠，已经收过的不再收
            let fresh = update
                .messages
                .into_iter()
                .filter(|message| message.seq >= from);
            pending.extend(
                fresh.map(|message| (rowid_base(message.time, key, message.seq), key, message)),
            );
        }
        // FTS5 遇到变小的 rowid 会立刻把攒着的倒排写成一段：整批按 rowid 升序写，一次事务只写一段
        pending.sort_by_key(|(base, _, _)| *base);
        {
            let mut row = transaction.prepare_cached(
                "INSERT OR IGNORE INTO messages (id, session, seq, role, time, text) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            )?;
            let mut terms =
                transaction.prepare_cached("INSERT INTO terms (rowid, text) VALUES (?1, ?2)")?;
            for (base, key, message) in pending {
                let role = message.role == Role::Assistant;
                let mut id = base;
                while row.execute(params![
                    id,
                    key,
                    message.seq,
                    role,
                    message.time,
                    message.text
                ])? == 0
                {
                    id += 1;
                }
                terms.execute(params![id, normalize(&message.text)])?;
            }
        }
        transaction.commit()
    }

    pub(super) fn remove<'a>(
        &mut self,
        ids: impl IntoIterator<Item = &'a str>,
    ) -> rusqlite::Result<()> {
        let transaction = self.connection.transaction()?;
        for id in ids {
            if let Some(progress) = progress_in(&transaction, id)? {
                delete_messages(&transaction, progress.key)?;
                transaction.execute("DELETE FROM sessions WHERE key = ?1", [progress.key])?;
            }
        }
        transaction.commit()
    }
}

fn progress_in(connection: &Connection, id: &str) -> rusqlite::Result<Option<Progress>> {
    connection
        .prepare_cached("SELECT key, created_at, next_seq, inherited FROM sessions WHERE id = ?1")?
        .query_row([id], |row| {
            Ok(Progress {
                key: row.get(0)?,
                created_at: row.get(1)?,
                next_seq: row.get(2)?,
                inherited: row.get(3)?,
            })
        })
        .optional()
}

fn delete_messages(connection: &Connection, session: i64) -> rusqlite::Result<()> {
    connection.execute(
        "DELETE FROM terms WHERE rowid IN (SELECT id FROM messages WHERE session = ?1)",
        [session],
    )?;
    connection.execute("DELETE FROM messages WHERE session = ?1", [session])?;
    Ok(())
}

/// 索引文件连同它的 WAL 与共享内存文件。
pub(super) fn files(path: &Path) -> [PathBuf; 3] {
    ["-wal", "-shm", ""].map(|suffix| {
        let mut file = path.as_os_str().to_owned();
        file.push(suffix);
        file.into()
    })
}

/// 删掉索引；调用方要先关掉所有连接（Windows 删不掉开着的文件）。
pub(super) fn delete_files(path: &Path) {
    for file in files(path) {
        if let Err(error) = std::fs::remove_file(&file)
            && error.kind() != std::io::ErrorKind::NotFound
        {
            tracing::warn!("removing the session search index failed: {error}");
        }
    }
}

/// 命中的一条消息。
#[derive(Debug, Clone, Copy)]
pub(super) struct Hit {
    pub id: i64,
    pub session: i64,
    pub seq: u64,
    pub role: Role,
    pub time: u64,
}

/// 库里的一个会话与它的分叉来源。
pub(super) struct Origin {
    pub key: i64,
    pub id: String,
    pub parent: Option<String>,
    pub inherited: u64,
}

pub(super) struct Reader {
    connection: Connection,
}

impl Reader {
    pub(super) fn open(path: &Path) -> rusqlite::Result<Reader> {
        let connection = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        connection.busy_timeout(std::time::Duration::from_secs(1))?;
        connection.pragma_update(None, "cache_size", -READER_CACHE_KIB)?;
        Ok(Reader { connection })
    }

    pub(super) fn sessions(&self) -> rusqlite::Result<Vec<Origin>> {
        let mut statement = self
            .connection
            .prepare_cached("SELECT key, id, parent, inherited FROM sessions WHERE skipped = 0")?;
        let rows = statement.query_map([], |row| {
            Ok(Origin {
                key: row.get(0)?,
                id: row.get(1)?,
                parent: row.get(2)?,
                inherited: row.get(3)?,
            })
        })?;
        rows.collect()
    }

    /// 同一条消息里有全部 `terms` 的消息，从新到旧逐条交给 `visit`，它返回 false 时停下。
    pub(super) fn scan(
        &self,
        terms: &[&Term],
        mut visit: impl FnMut(Hit) -> bool,
    ) -> rusqlite::Result<()> {
        let query = terms
            .iter()
            .map(|term| term.fts())
            .collect::<Vec<_>>()
            .join(" AND ");
        let mut statement = self.connection.prepare_cached(
            "SELECT messages.id, messages.session, messages.seq, messages.role, messages.time
             FROM terms CROSS JOIN messages ON messages.id = terms.rowid
             WHERE terms MATCH ?1 ORDER BY terms.rowid DESC",
        )?;
        let mut rows = statement.query([query])?;
        while let Some(row) = rows.next()? {
            let hit = Hit {
                id: row.get(0)?,
                session: row.get(1)?,
                seq: row.get(2)?,
                role: if row.get(3)? {
                    Role::Assistant
                } else {
                    Role::User
                },
                time: row.get(4)?,
            };
            if !visit(hit) {
                break;
            }
        }
        Ok(())
    }

    pub(super) fn text(&self, id: i64) -> rusqlite::Result<Option<String>> {
        self.connection
            .prepare_cached("SELECT text FROM messages WHERE id = ?1")?
            .query_row([id], |row| row.get(0))
            .optional()
    }
}
