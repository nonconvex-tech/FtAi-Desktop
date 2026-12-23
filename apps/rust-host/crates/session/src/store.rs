//! 会话存储：列出、读取、建立与追加。没有索引文件，列出就是遍历各项目目录、只解每个会话文件的第一帧（同 0.12）。
//!
//! 写入的耐久性照 0.12：新会话在第一次追加时才落盘，先写临时文件、fsync，再以不覆盖的方式链接到正式文件名；
//! 之后每批事件压成一帧追加并 fsync，失败时截回原长度。写句柄持有会话的写锁（lock.rs）。

use std::fs::{File, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::container;
use crate::format::{Event, FORMAT_VERSION, Header};
use crate::lock::{self, SessionLock};
use crate::paths::{self, LOG_FILE};

pub fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_millis() as u64)
}

/// 列出时取到的一个会话。
#[derive(Debug, Clone)]
pub struct Listed {
    pub header: Header,
    pub dir: PathBuf,
}

impl Listed {
    /// 日志文件此刻的戳；读不到时为 None。
    pub fn stamp(&self) -> Option<Stamp> {
        Stamp::of(&self.dir.join(LOG_FILE))
    }
}

/// 会话日志文件的长度与修改时间。日志只追加，任何一次写入都会改变它：会话目录据此发现别的进程（并存期的 0.12、
/// 直接写存储的导入器）写过哪些会话。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Stamp {
    pub len: u64,
    pub modified: SystemTime,
}

impl Stamp {
    /// 文件此刻的戳；读不到时为 None。
    pub fn of(path: &Path) -> Option<Stamp> {
        let metadata = std::fs::metadata(path).ok()?;
        Some(Stamp {
            len: metadata.len(),
            modified: metadata.modified().ok()?,
        })
    }
}

/// 扫到的一个会话日志：路径与戳，不读内容。
#[derive(Debug, Clone)]
pub struct Scanned {
    pub log: PathBuf,
    pub stamp: Stamp,
}

/// 逐行读一个会话日志，不把整个文件解进内存、也不解析事件：只要其中几类事件的一方（正文搜索的索引）按
/// [`crate::format::line_kind`] 先挑出要的行再解析，占大头的工具结果与流式记录只解压、不建对象。
pub struct LogLines {
    header: Header,
    reader: BufReader<zstd::stream::read::Decoder<'static, BufReader<File>>>,
    line: Vec<u8>,
    read: u64,
}

impl LogLines {
    /// 打开日志、读出会话头；读不出或格式不支持时报错。
    pub fn open(log: &Path) -> anyhow::Result<LogLines> {
        let mut reader = BufReader::new(zstd::stream::read::Decoder::new(File::open(log)?)?);
        let mut line = Vec::new();
        anyhow::ensure!(read_line(&mut reader, &mut line), "empty session file");
        let header: Header = serde_json::from_slice(&line)?;
        ensure_supported(&header)?;
        Ok(LogLines {
            header,
            reader,
            line,
            read: 0,
        })
    }

    pub fn header(&self) -> &Header {
        &self.header
    }

    /// 已经读出的事件行数，也就是下一行的 seq。
    pub fn next_seq(&self) -> u64 {
        self.read
    }

    /// 下一个完整的事件行（不含换行）；读完，或读到残缺的尾部时为 None。
    pub fn next_line(&mut self) -> Option<&str> {
        if !read_line(&mut self.reader, &mut self.line) {
            return None;
        }
        let line = std::str::from_utf8(&self.line).ok()?;
        self.read += 1;
        Some(line)
    }
}

/// 读一整行到 `line`（去掉换行）；没有完整的一行时返回 false（写到一半的帧解压会出错，当作到此为止，同 [`container::decode`]）。
fn read_line(reader: &mut impl BufRead, line: &mut Vec<u8>) -> bool {
    line.clear();
    reader.read_until(b'\n', line).is_ok() && line.pop() == Some(b'\n')
}

fn ensure_supported(header: &Header) -> anyhow::Result<()> {
    anyhow::ensure!(
        header.version == FORMAT_VERSION,
        "unsupported session format version {}",
        header.version
    );
    Ok(())
}

/// 读出的整个会话。
#[derive(Debug, Clone)]
pub struct Loaded {
    pub header: Header,
    pub events: Vec<Event>,
    /// 最后一帧残缺（写到一半崩溃）；读出的是残缺之前的完整事件。
    pub torn: bool,
}

pub struct SessionStore {
    root: PathBuf,
}

fn read_header(path: &Path) -> anyhow::Result<Header> {
    let bytes = std::fs::read(path)?;
    let header: Header = serde_json::from_str(&container::decode_first_line(&bytes)?)?;
    ensure_supported(&header)?;
    Ok(header)
}

impl SessionStore {
    /// `host_home` 下的 `sessions/`。
    pub fn new(host_home: &Path) -> SessionStore {
        SessionStore {
            root: host_home.join("sessions"),
        }
    }

    /// 全部会话的头。读不出或格式不支持的跳过（同 0.12 的列表）。
    pub fn list(&self) -> Vec<Listed> {
        let mut sessions = Vec::new();
        let Ok(projects) = std::fs::read_dir(&self.root) else {
            return sessions;
        };
        for project in projects.flatten() {
            let Ok(entries) = std::fs::read_dir(project.path()) else {
                continue;
            };
            for entry in entries.flatten() {
                let dir = entry.path();
                let log = dir.join(LOG_FILE);
                if !log.is_file() {
                    continue;
                }
                match read_header(&log) {
                    Ok(header) => sessions.push(Listed { header, dir }),
                    Err(error) => {
                        tracing::warn!(path = %log.display(), "skipped unreadable session: {error:#}")
                    }
                }
            }
        }
        sessions
    }

    /// 全部会话日志的路径与戳，不读内容（会话目录的索引据此只重读变了的会话）。
    pub fn scan(&self) -> Vec<Scanned> {
        let mut scanned = Vec::new();
        let Ok(projects) = std::fs::read_dir(&self.root) else {
            return scanned;
        };
        for project in projects.flatten() {
            let Ok(entries) = std::fs::read_dir(project.path()) else {
                continue;
            };
            for entry in entries.flatten() {
                let log = entry.path().join(LOG_FILE);
                if let Some(stamp) = Stamp::of(&log).filter(|_| log.is_file()) {
                    scanned.push(Scanned { log, stamp });
                }
            }
        }
        scanned
    }

    /// 读出一个会话日志文件（[`SessionStore::scan`] 扫到的路径）。
    pub fn load(&self, log: &Path) -> anyhow::Result<Loaded> {
        load(log)
    }

    /// 按 id 找会话。
    pub fn find(&self, id: &str) -> Option<Listed> {
        // id 可能来自插件与模型的参数：空串没有对应的会话，不走 encode_segment 的断言
        if id.is_empty() {
            return None;
        }
        let segment = paths::encode_segment(id);
        let projects = std::fs::read_dir(&self.root).ok()?;
        projects.flatten().find_map(|project| {
            let dir = project.path().join(&segment);
            let header = read_header(&dir.join(LOG_FILE)).ok()?;
            (header.id == id).then_some(Listed { header, dir })
        })
    }

    /// 读出整个会话；没有时为 None。
    pub fn read(&self, id: &str) -> anyhow::Result<Option<Loaded>> {
        let Some(listed) = self.find(id) else {
            return Ok(None);
        };
        load(&listed.dir.join(LOG_FILE)).map(Some)
    }

    /// 为已有的会话取写句柄：先加写锁再读（同 0.12）。尾部残缺时拒绝写，交给 0.12 修复（不做截断重写）。
    pub fn open_writer(&self, id: &str) -> anyhow::Result<Option<(Writer, Loaded)>> {
        let Some(listed) = self.find(id) else {
            return Ok(None);
        };
        let lock = lock::acquire(&listed.dir)?;
        let path = listed.dir.join(LOG_FILE);
        let loaded = load(&path)?;
        anyhow::ensure!(
            !loaded.torn,
            "session {id} has a damaged tail and cannot be appended to"
        );
        let writer = Writer {
            dir: listed.dir,
            path,
            header: loaded.header.clone(),
            cursor: loaded.events.len() as u64,
            materialized: true,
            _lock: lock,
        };
        Ok(Some((writer, loaded)))
    }

    /// 为新会话取写句柄。会话目录与写锁现在建好，文件在第一次追加时才写出。
    pub fn create_writer(&self, header: Header) -> anyhow::Result<Writer> {
        // id 可能来自插件的参数：报错，不走 encode_segment 的断言（调用方常持着锁，panic 会毒化它）
        anyhow::ensure!(!header.id.is_empty(), "a session id must not be empty");
        anyhow::ensure!(
            self.find(&header.id).is_none(),
            "session {} already exists",
            header.id
        );
        let dir = paths::session_dir(&self.root, header.cwd.as_deref(), &header.id);
        std::fs::create_dir_all(&dir)?;
        let lock = lock::acquire(&dir)?;
        let path = dir.join(LOG_FILE);
        Ok(Writer {
            dir,
            path,
            header,
            cursor: 0,
            materialized: false,
            _lock: lock,
        })
    }

    /// 永久删除一个已落盘会话在磁盘上的目录（含日志与锁文件）；调用方须先释放该会话的写句柄（Windows 上持锁会删不掉）。
    /// 不存在时返回 `Ok(false)`；保留 `<projectKey>` 父目录，避免与同项目并发新建会话抢目录。
    pub fn delete(&self, id: &str) -> anyhow::Result<bool> {
        let Some(listed) = self.find(id) else {
            return Ok(false);
        };
        match std::fs::remove_dir_all(&listed.dir) {
            Ok(()) => Ok(true),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(error) => Err(error.into()),
        }
    }
}

fn load(path: &Path) -> anyhow::Result<Loaded> {
    let decoded = container::decode(&std::fs::read(path)?)?;
    let mut lines = decoded.lines.into_iter();
    let header_line = lines
        .next()
        .ok_or_else(|| anyhow::anyhow!("empty session file {}", path.display()))?;
    let header: Header = serde_json::from_str(&header_line)?;
    ensure_supported(&header)?;
    let mut events = Vec::new();
    for (index, line) in lines.enumerate() {
        let event = Event::from_line(&line)?;
        anyhow::ensure!(
            event.seq == index as u64,
            "event seq {} at row {index}",
            event.seq
        );
        events.push(event);
    }
    Ok(Loaded {
        header,
        events,
        torn: decoded.torn,
    })
}

/// 写句柄：持有写锁，按批追加事件。
pub struct Writer {
    dir: PathBuf,
    path: PathBuf,
    header: Header,
    /// 下一个事件的 seq。
    cursor: u64,
    /// 文件已经写出。
    materialized: bool,
    _lock: SessionLock,
}

#[cfg(unix)]
fn sync_dir(dir: &Path) -> std::io::Result<()> {
    std::fs::File::open(dir)?.sync_all()
}

#[cfg(not(unix))]
fn sync_dir(_dir: &Path) -> std::io::Result<()> {
    Ok(())
}

impl Writer {
    pub fn header(&self) -> &Header {
        &self.header
    }

    pub fn next_seq(&self) -> u64 {
        self.cursor
    }

    /// 会话日志文件的路径（第一次追加之前文件还不存在）。
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// 追加一批事件：依次分配 seq，没给时间的取当前时间；整批压成一帧写入并 fsync。返回落盘后的事件。
    pub fn append(&mut self, mut events: Vec<Event>) -> anyhow::Result<Vec<Event>> {
        if events.is_empty() {
            return Ok(events);
        }
        let now = now_millis();
        for (offset, event) in events.iter_mut().enumerate() {
            event.seq = self.cursor + offset as u64;
            if event.time == 0 {
                event.time = now;
            }
        }
        let lines: Vec<String> = events.iter().map(Event::to_line).collect();
        let batch = container::frame(&lines)?;
        if self.materialized {
            self.append_frame(&batch)?;
        } else {
            self.materialize(&batch)?;
        }
        self.cursor += events.len() as u64;
        Ok(events)
    }

    /// 第一次落盘：会话头一帧加第一批一帧写进临时文件，fsync，再不覆盖地链接到正式文件名。
    fn materialize(&mut self, batch: &[u8]) -> anyhow::Result<()> {
        let mut bytes = container::frame(&[serde_json::to_string(&self.header)?])?;
        bytes.extend_from_slice(batch);
        let suffix: String = uuid::Uuid::new_v4()
            .simple()
            .to_string()
            .chars()
            .take(12)
            .collect();
        let temp = self.dir.join(format!("{LOG_FILE}.{suffix}.tmp"));
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp)?;
        let written = file
            .write_all(&bytes)
            .and_then(|()| file.sync_all())
            .and_then(|()| std::fs::hard_link(&temp, &self.path));
        let _ = std::fs::remove_file(&temp);
        written?;
        sync_dir(&self.dir)?;
        self.materialized = true;
        Ok(())
    }

    /// 追加一帧并 fsync；失败时截回原长度，已提交的字节不改写。
    fn append_frame(&mut self, batch: &[u8]) -> anyhow::Result<()> {
        let mut file = OpenOptions::new().append(true).open(&self.path)?;
        let size = file.metadata()?.len();
        if let Err(error) = file.write_all(batch).and_then(|()| file.sync_all()) {
            let _ = file.set_len(size).and_then(|()| file.sync_all());
            return Err(error.into());
        }
        Ok(())
    }
}
