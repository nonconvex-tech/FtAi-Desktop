//! 日志与 Sentry：宿主自己写应用日志、自己报 error，不经拉起它的进程。
//!
//! - 文件：`tracing` 的 info 及以上按天写进应用日志目录的 `<YYYY-MM-DD>.log`，与主进程、渲染进程是同一个文件、同一种格式
//!   （apps/electron/main/ipc/logger.ipc.ts 的 `formatLogLine`：来源 `host`、窗口 `host`，正文前带事件的 target），反馈包照旧带得上。
//!   几个进程都以追加方式写，一批一次写入，行不会交错。没有日志目录（没有安装说明的宿主）时写到 stderr。
//! - Sentry：error 级的事件与 panic。release、环境与设备标识同主进程（apps/electron/main/sentry.ts），带 `process=host`；
//!   开关同主进程：只在打包版上报，`FTAI_SENTRY_ENABLED` 可覆盖。经宿主的 HTTP 客户端发出（与模型请求同一套 TLS 与系统代理），
//!   不带 sentry 自己的传输层。

use std::fmt::Write as _;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock, mpsc};
use std::time::Duration;

use crate::install::Install;
use parking_lot::Mutex;
use sentry::integrations::tracing::ErrorLayer;
use sentry::{ClientInitGuard, ClientOptions, Envelope, Transport};
use tracing::field::{Field, Visit};
use tracing::{Event, Level, Metadata, Subscriber};
use tracing_subscriber::Layer;
use tracing_subscriber::filter::filter_fn;
use tracing_subscriber::layer::{Context, SubscriberExt};
use tracing_subscriber::registry::Registry;

/// 与主进程相同的 DSN（apps/electron/main/sentry.ts）：由编译期环境变量 `FTAI_SENTRY_DSN` 注入，
/// 留空时不启用 Sentry（开源/社区自编译构建不上报）。宿主的事件以 `process=host` 区分，与以前主进程代报时一样归在一处。
const DSN: Option<&str> = match option_env!("FTAI_SENTRY_DSN") {
    Some(dsn) if !dsn.is_empty() => Some(dsn),
    _ => None,
};
/// 单条日志正文的上限，同主进程（MAX_FRONTEND_LOG_MESSAGE_BYTES）。
const MAX_MESSAGE_BYTES: usize = 16 * 1024;
/// 保留的日志文件数，同主进程（MAX_KEEP_LOG_FILES）。
const MAX_KEEP_LOG_FILES: usize = 14;
/// 退出前等日志与 Sentry 送完的上限。
const FLUSH_TIMEOUT: Duration = Duration::from_secs(2);

enum LogItem {
    Line(String),
    Flush(mpsc::Sender<()>),
}

static WRITER: OnceLock<mpsc::Sender<LogItem>> = OnceLock::new();
static SENTRY: OnceLock<ClientInitGuard> = OnceLock::new();

#[derive(Default)]
struct Message(String);

impl Visit for Message {
    fn record_debug(&mut self, field: &Field, value: &dyn std::fmt::Debug) {
        if field.name() == "message" {
            let _ = write!(self.0, "{value:?}");
        } else {
            let _ = write!(self.0, " {}={value:?}", field.name());
        }
    }

    fn record_str(&mut self, field: &Field, value: &str) {
        if field.name() == "message" {
            self.0.push_str(value);
        } else {
            let _ = write!(self.0, " {}={value}", field.name());
        }
    }
}

struct FileLayer(mpsc::Sender<LogItem>);

impl<S: Subscriber> Layer<S> for FileLayer {
    fn on_event(&self, event: &Event<'_>, _ctx: Context<'_, S>) {
        let level = match *event.metadata().level() {
            Level::ERROR => "ERROR",
            Level::WARN => "WARN",
            Level::INFO => "INFO",
            _ => return,
        };
        let mut message = Message::default();
        event.record(&mut message);
        let _ = self.0.send(LogItem::Line(format_line(
            chrono::Utc::now(),
            level,
            event.metadata().target(),
            &message.0,
        )));
    }
}

/// 一行日志，同主进程的 `formatLogLine`（来源 host、窗口 host，正文是 `[<target>] <消息>`，截到 16 KB）。
fn format_line(
    at: chrono::DateTime<chrono::Utc>,
    level: &str,
    target: &str,
    message: &str,
) -> String {
    let body = format!("[{target}] {message}");
    format!(
        "[{}] [{level}] (host) [window=host]: {}\n",
        at.format("%Y-%m-%dT%H:%M:%S%.3fZ"),
        truncate_utf8(&body, MAX_MESSAGE_BYTES)
    )
}

fn truncate_utf8(text: &str, max: usize) -> &str {
    if text.len() <= max {
        return text;
    }
    let mut end = max;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

/// 按天的文件名，取本地日期，同主进程的 `getDailyLogFilename`。
fn daily_file(dir: &Path) -> PathBuf {
    dir.join(chrono::Local::now().format("%Y-%m-%d.log").to_string())
}

/// 只留最新的 [`MAX_KEEP_LOG_FILES`] 个日切文件，同主进程的 `cleanOldLogFiles`；几个进程都会清，结果一样。
fn clean_old_files(dir: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut files: Vec<String> = entries
        .filter_map(|entry| entry.ok()?.file_name().into_string().ok())
        .filter(|name| is_daily_file(name))
        .collect();
    files.sort();
    let excess = files.len().saturating_sub(MAX_KEEP_LOG_FILES);
    for name in &files[..excess] {
        let _ = std::fs::remove_file(dir.join(name));
    }
}

fn is_daily_file(name: &str) -> bool {
    let bytes = name.as_bytes();
    bytes.len() == 14
        && name.ends_with(".log")
        && bytes[..10].iter().enumerate().all(|(index, byte)| {
            if index == 4 || index == 7 {
                *byte == b'-'
            } else {
                byte.is_ascii_digit()
            }
        })
}

/// 写日志的线程：攒下已到的行一次写出；每批重新以追加方式打开当天的文件，跨过零点自然换文件、顺便清旧文件。
fn run_writer(dir: Option<PathBuf>, lines: mpsc::Receiver<LogItem>) {
    let mut cleaned_for: Option<PathBuf> = None;
    while let Ok(first) = lines.recv() {
        let mut batch = String::new();
        let mut acks = Vec::new();
        for item in std::iter::once(first).chain(lines.try_iter()) {
            match item {
                LogItem::Line(line) => batch.push_str(&line),
                LogItem::Flush(ack) => acks.push(ack),
            }
        }
        if !batch.is_empty() {
            match &dir {
                Some(dir) => {
                    let file = daily_file(dir);
                    if cleaned_for.as_ref() != Some(&file) {
                        let _ = std::fs::create_dir_all(dir);
                        clean_old_files(dir);
                        cleaned_for = Some(file.clone());
                    }
                    // 落盘失败不影响宿主
                    let _ = std::fs::OpenOptions::new()
                        .create(true)
                        .append(true)
                        .open(&file)
                        .and_then(|mut file| file.write_all(batch.as_bytes()));
                }
                None => {
                    let _ = std::io::stderr().write_all(batch.as_bytes());
                }
            }
        }
        for ack in acks {
            let _ = ack.send(());
        }
    }
}

/// 后台服务的 stderr 记进日志：拉起者转交完 `ready` 就不再读宿主的 stderr，而宿主与它的子进程（插件进程、MCP 服务器转写的
/// 输出）写到 stderr 的是插件的日志、未捕获异常与 panic。把 stderr 换成一条管道，读出的每行记成 warn、来源 `stderr`，同以前
/// 主进程代记。在起子进程之前调用，子进程继承的就是这条管道。日志本身写到 stderr（没有日志目录）时不换，免得读回自己写的，
/// 返回 false。
pub fn capture_stderr(install: &Install) -> bool {
    if install.log_dir.is_none() {
        return false;
    }
    let Ok((reader, writer)) = std::io::pipe() else {
        return false;
    };
    // 先起读的线程：换不成时写端随之关掉，线程读到结尾就退出
    let reading = std::thread::Builder::new()
        .name("host-stderr".into())
        .spawn(move || {
            use std::io::BufRead as _;
            let mut reader = std::io::BufReader::new(reader);
            let mut line = Vec::new();
            while reader
                .read_until(b'\n', &mut line)
                .is_ok_and(|read| read > 0)
            {
                let text = String::from_utf8_lossy(&line);
                if !text.trim().is_empty() {
                    tracing::warn!(target: "stderr", "{}", text.trim_end());
                }
                line.clear();
            }
        });
    reading.is_ok() && redirect_stderr(writer)
}

fn redirect_stderr(writer: std::io::PipeWriter) -> bool {
    #[cfg(unix)]
    {
        use std::os::fd::AsRawFd;
        // SAFETY: 把管道写端复制到 2 上，原来的 2 随之关闭；写端本身随 `writer` 关掉，2 上的那份留到进程结束
        unsafe { libc::dup2(writer.as_raw_fd(), 2) >= 0 }
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::IntoRawHandle;
        crate::daemon::replace_std_handle(
            windows_sys::Win32::System::Console::STD_ERROR_HANDLE,
            writer.into_raw_handle(),
        )
    }
}

/// 第三方传输库（如 `rmcp::transport::worker`）对外部/本地 MCP 的 502、401、端口未启动等环境错误一律记 `error`，
/// 保留在本地日志文件里供排查，但不直接推给 Sentry，免得淹没真正的宿主故障。
fn is_excluded_sentry_target(target: &str) -> bool {
    target == "rmcp" || target.starts_with("rmcp::")
}

fn sentry_accepts(metadata: &Metadata<'_>) -> bool {
    *metadata.level() == Level::ERROR && !is_excluded_sentry_target(metadata.target())
}

/// 装上日志与 Sentry。在起别的线程之前调用一次。
pub fn install(install: &Install) {
    let (sender, lines) = mpsc::channel();
    let dir = install.log_dir.clone();
    std::thread::Builder::new()
        .name("host-log".into())
        .spawn(move || run_writer(dir, lines))
        .expect("the log thread starts");
    let _ = WRITER.set(sender.clone());
    let subscriber = Registry::default()
        .with(FileLayer(sender))
        .with(ErrorLayer::new().with_filter(filter_fn(sentry_accepts)));
    tracing::subscriber::set_global_default(subscriber).expect("logging installs once");
    if let Some(guard) = init_sentry(install) {
        let _ = SENTRY.set(guard);
    }
}

/// 等已写下的日志落盘、已报的事件送出，各有上限；进程退出前调用。
pub fn flush() {
    if let Some(writer) = WRITER.get() {
        let (ack, done) = mpsc::channel();
        if writer.send(LogItem::Flush(ack)).is_ok() {
            let _ = done.recv_timeout(FLUSH_TIMEOUT);
        }
    }
    if let Some(guard) = SENTRY.get() {
        guard.flush(Some(FLUSH_TIMEOUT));
    }
}

fn sentry_enabled(install: &Install) -> bool {
    match std::env::var("FTAI_SENTRY_ENABLED").as_deref() {
        Ok("1") => true,
        Ok("0") => false,
        _ => install.released(),
    }
}

fn init_sentry(install: &Install) -> Option<ClientInitGuard> {
    let dsn = DSN.and_then(|raw| raw.parse().ok())?;
    if !sentry_enabled(install) {
        return None;
    }
    let http = match ftai_llm::http_client() {
        Ok(http) => http,
        Err(error) => {
            tracing::warn!("sentry is off: {error:#}");
            return None;
        }
    };
    let mut options = ClientOptions::default();
    options.dsn = Some(dsn);
    // 同主进程：release 三端共用，环境按是不是发给用户的构建
    options.release = install
        .version
        .as_ref()
        .map(|version| format!("ftai-desktop@{version}").into());
    options.environment = Some(
        if install.released() {
            "production"
        } else {
            "development"
        }
        .into(),
    );
    options.transport = Some(Arc::new(move |options: &ClientOptions| {
        Arc::new(HttpTransport::start(options, http.clone())) as Arc<dyn Transport>
    }));
    // 离开本机前最后一道：说明与报错里可能带着用户目录、网址参数和令牌
    options.before_send = Some(Arc::new(|event| Some(without_personal_information(event))));
    let guard = sentry::init(options);
    let device = install.user_data.as_deref().and_then(read_device_id);
    sentry::configure_scope(|scope| {
        scope.set_tag("process", "host");
        // 设备标识同主进程（apps/electron/main/device-id.ts）：灰度分桶与崩溃按机器归在一处。只读不建，文件由主进程建
        if let Some(device) = device {
            let mut user = sentry::User::default();
            user.id = Some(device);
            scope.set_user(Some(user));
        }
    });
    Some(guard)
}

fn without_personal_information(
    mut event: sentry::protocol::Event<'static>,
) -> sentry::protocol::Event<'static> {
    let clean = |text: &mut Option<String>| {
        if let Some(text) = text {
            *text = ftai_remote::redact(text);
        }
    };
    clean(&mut event.message);
    if let Some(entry) = &mut event.logentry {
        entry.message = ftai_remote::redact(&entry.message);
    }
    for exception in &mut event.exception {
        clean(&mut exception.value);
    }
    event
}

/// 主进程存在 userData 下的本机安装标识（UUID v4 的规范形式）；没有或不像时为 None。
fn read_device_id(user_data: &Path) -> Option<String> {
    let text = std::fs::read_to_string(user_data.join("device-id")).ok()?;
    let id = text.trim();
    let groups: Vec<&str> = id.split('-').collect();
    let lengths = groups.iter().map(|group| group.len()).collect::<Vec<_>>();
    (lengths == [8, 4, 4, 4, 12]
        && groups
            .iter()
            .all(|group| group.bytes().all(|byte| byte.is_ascii_hexdigit())))
    .then(|| id.to_owned())
}

enum Outgoing {
    Envelope(Box<Envelope>),
    Flush(mpsc::Sender<()>),
}

/// 经宿主的 HTTP 客户端把事件发到 Sentry：一个线程逐个发，排队超过上限就丢，免得网络不通时攒在内存里。
struct HttpTransport {
    queue: Mutex<mpsc::SyncSender<Outgoing>>,
}

impl HttpTransport {
    fn start(options: &ClientOptions, http: reqwest::Client) -> HttpTransport {
        let (queue, outgoing) = mpsc::sync_channel::<Outgoing>(30);
        let target = options.dsn.as_ref().map(|dsn| {
            (
                dsn.envelope_api_url().to_string(),
                dsn.to_auth(Some(&options.user_agent)).to_string(),
            )
        });
        std::thread::Builder::new()
            .name("host-sentry".into())
            .spawn(move || {
                let Ok(runtime) = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                else {
                    return;
                };
                for item in outgoing {
                    match item {
                        Outgoing::Envelope(envelope) => {
                            let (Some((url, auth)), Ok(body)) =
                                (&target, envelope_bytes(&envelope))
                            else {
                                continue;
                            };
                            let request = http
                                .post(url)
                                .header("X-Sentry-Auth", auth)
                                .header("Content-Type", "application/x-sentry-envelope")
                                .timeout(Duration::from_secs(15))
                                .body(body);
                            // 在运行时里发起（reqwest 的计时器要它）；送不出去就算了：Sentry 不是业务数据，不重试、不落盘
                            runtime.block_on(async move {
                                let _ = request.send().await;
                            });
                        }
                        Outgoing::Flush(ack) => {
                            let _ = ack.send(());
                        }
                    }
                }
            })
            .expect("the sentry thread starts");
        HttpTransport {
            queue: Mutex::new(queue),
        }
    }
}

fn envelope_bytes(envelope: &Envelope) -> std::io::Result<Vec<u8>> {
    let mut body = Vec::new();
    envelope.to_writer(&mut body)?;
    Ok(body)
}

impl Transport for HttpTransport {
    fn send_envelope(&self, envelope: Envelope) {
        let _ = self
            .queue
            .lock()
            .try_send(Outgoing::Envelope(Box::new(envelope)));
    }

    fn flush(&self, timeout: Duration) -> bool {
        let (ack, done) = mpsc::channel();
        if self.queue.lock().try_send(Outgoing::Flush(ack)).is_err() {
            return false;
        }
        done.recv_timeout(timeout).is_ok()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 与主进程的 formatLogLine 同形：时间是 UTC 的 ISO 串到毫秒，正文前带 target。
    #[test]
    fn lines_match_the_main_process_format() {
        let at = chrono::DateTime::parse_from_rfc3339("2026-11-09T03:04:05.678Z")
            .unwrap()
            .with_timezone(&chrono::Utc);
        assert_eq!(
            format_line(at, "WARN", "ftai_plugin_mcp", "server exited code=1"),
            "[2026-11-09T03:04:05.678Z] [WARN] (host) [window=host]: [ftai_plugin_mcp] server exited code=1\n"
        );
    }

    /// 截断落在字符边界上，同主进程的 truncateUtf8。
    #[test]
    fn long_messages_are_cut_on_a_character_boundary() {
        let text = "中".repeat(MAX_MESSAGE_BYTES);
        let cut = truncate_utf8(&text, MAX_MESSAGE_BYTES);
        assert!(cut.len() <= MAX_MESSAGE_BYTES && cut.len() > MAX_MESSAGE_BYTES - 3);
        assert!(cut.chars().all(|c| c == '中'));
    }

    /// 只认 `YYYY-MM-DD.log`，留最新的 14 个。
    #[test]
    fn old_daily_files_are_removed() {
        let dir = tempfile::tempdir().unwrap();
        for day in 1..=16 {
            std::fs::write(dir.path().join(format!("2026-10-{day:02}.log")), "").unwrap();
        }
        std::fs::write(dir.path().join("other.log"), "").unwrap();
        clean_old_files(dir.path());
        let mut left: Vec<String> = std::fs::read_dir(dir.path())
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .collect();
        left.sort();
        assert_eq!(left.len(), 15);
        assert_eq!(left[0], "2026-10-03.log");
        assert!(left.contains(&"other.log".to_owned()));
    }

    /// 事件经宿主的 HTTP 客户端发到 DSN 的 envelope 地址，带鉴权头；flush 等它送完。对着本机的假服务端，不发到真实的 Sentry。
    #[test]
    fn events_are_posted_to_the_envelope_endpoint() {
        use std::io::{BufRead, BufReader, Read};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream);
            let mut head = Vec::new();
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                if line == "\r\n" {
                    break;
                }
                head.push(line.trim_end().to_owned());
            }
            let length: usize = head
                .iter()
                .find_map(|line| {
                    line.to_ascii_lowercase()
                        .strip_prefix("content-length: ")
                        .map(str::to_owned)
                })
                .unwrap()
                .parse()
                .unwrap();
            let mut body = vec![0; length];
            reader.read_exact(&mut body).unwrap();
            let _ = std::io::Write::write_all(
                reader.get_mut(),
                b"HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n",
            );
            (head, String::from_utf8_lossy(&body).into_owned())
        });
        let mut options = ClientOptions::default();
        options.dsn = format!("http://public@127.0.0.1:{port}/42").parse().ok();
        let transport = HttpTransport::start(&options, reqwest::Client::new());
        let mut event = sentry::protocol::Event::default();
        event.message = Some("host broke".into());
        transport.send_envelope(Envelope::from(event));
        assert!(transport.flush(Duration::from_secs(10)));
        let (head, body) = server.join().unwrap();
        assert_eq!(head[0], "POST /api/42/envelope/ HTTP/1.1");
        assert!(
            head.iter().any(|line| line
                .to_ascii_lowercase()
                .starts_with("x-sentry-auth: sentry sentry_key=public")),
            "{head:?}"
        );
        assert!(body.contains("host broke"), "{body}");
    }

    #[test]
    fn the_device_id_must_look_like_a_uuid() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(read_device_id(dir.path()), None);
        std::fs::write(dir.path().join("device-id"), "not-a-uuid").unwrap();
        assert_eq!(read_device_id(dir.path()), None);
        std::fs::write(
            dir.path().join("device-id"),
            "0f8fad5b-d9cb-469f-a165-70867728950e\n",
        )
        .unwrap();
        assert_eq!(
            read_device_id(dir.path()).as_deref(),
            Some("0f8fad5b-d9cb-469f-a165-70867728950e")
        );
    }

    #[test]
    fn sentry_filter_excludes_rmcp_targets_only() {
        assert!(is_excluded_sentry_target("rmcp"));
        assert!(is_excluded_sentry_target("rmcp::transport::worker"));
        assert!(!is_excluded_sentry_target("ftai_host"));
        assert!(!is_excluded_sentry_target("ftai_plugin_mcp::connection"));
        assert!(!is_excluded_sentry_target("rmcp_other"));
    }
}
