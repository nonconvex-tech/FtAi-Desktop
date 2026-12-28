//! 一次 FtAi 账号登录的本机回调，照 0.12 的 `login-attempt.ts`（翻译自旧版 Rust 的 `ftai_login_callback_processor`）。
//!
//! 登录在系统浏览器里完成，账号服务带着令牌重定向回本机回环端口。回调地址形状、state 校验、超时与完成页沿用旧实现：
//! 1. 打开时在 127.0.0.1 临时端口监听，回调路径带一次性 nonce，redirect_uri 携带 state；
//! 2. 浏览器访问回调路径：state 与令牌格式通过后交给调用方校验并保存，再 303 跳到不带令牌的完成页，避免凭据留在地址栏
//!    与浏览历史；
//! 3. 浏览器访问完成页：按校验结果渲染成功或失败页，稍后关闭监听。
//!
//! 整个尝试最长 10 分钟。HTTP 只认 GET 的请求行，每个响应都带 `Connection: close`，不需要 HTTP 库。

use std::sync::Arc;
use std::time::Duration;

use base64::Engine;
use ftai_ext::browser_page::{
    CallbackLocale, CallbackPage, CallbackTone, HoverDetail, HoverIcon, SECURE_HEADERS,
    invalid_callback_page, render_callback_page,
};
use futures::future::BoxFuture;
use parking_lot::Mutex;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{oneshot, watch};

/// 一次尝试的结局。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SignInOutcome {
    Succeeded,
    Failed,
    KeyringFailed,
    Unreachable,
    Cancelled,
    Expired,
}

/// 令牌的校验结果：通过并已保存、无效、无法写入钥匙串、或账号服务不可达（界面据此提示重试）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TokenVerdict {
    Accepted,
    Rejected,
    KeyringFailed,
    Unreachable,
}

/// 校验回调带回的令牌并保存。
pub type Accept = Arc<dyn Fn(String) -> BoxFuture<'static, TokenVerdict> + Send + Sync>;

/// 浏览器里完成页的语言，复用 `ftai_ext::browser_page::CallbackLocale`。
pub type Locale = CallbackLocale;

const LOGIN_TOKEN_PARAM: &str = "ft_acc_user_token";
/// 用户可能中途先去完成第三方登录（如扫码），整个尝试留足 10 分钟。
const LOGIN_ATTEMPT_TIMEOUT: Duration = Duration::from_secs(10 * 60);
/// 完成页响应后稍作延迟再关闭监听，让浏览器收完响应。
const CLOSE_AFTER_COMPLETE: Duration = Duration::from_secs(1);
/// 校验成功后浏览器若始终没来取完成页，最多再等这么久就按成功收尾。
const COMPLETE_PAGE_GRACE: Duration = Duration::from_secs(10);
const MAX_TOKEN_BYTES: usize = 64 * 1024;
const MAX_REQUEST_HEAD: usize = 128 * 1024;

/// 一次性随机标识（base64url，无填充），用于 state 与回调路径 nonce。
fn random_url_token(bytes: usize) -> String {
    let mut buffer = vec![0u8; bytes];
    getrandom::fill(&mut buffer).expect("system randomness");
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(buffer)
}

/// 比较回调携带的 state，耗时不随相同前缀长度变化。
fn same_secret(left: &str, right: &str) -> bool {
    left.len() == right.len()
        && left
            .bytes()
            .zip(right.bytes())
            .fold(0u8, |difference, (a, b)| difference | (a ^ b))
            == 0
}

/// 渲染登录完成页（与 Desktop 本体风格一致的极简页；失败原因收敛进 HoverCard）。
pub fn callback_page_html(locale: Locale, success: bool) -> String {
    let verdict = if success {
        Some(TokenVerdict::Accepted)
    } else {
        Some(TokenVerdict::Rejected)
    };
    complete_page_html(locale, verdict)
}

/// 按令牌校验结论渲染完成页；尚未经过回调直接访问完成页时按无效链接兜底。
fn complete_page_html(locale: Locale, verdict: Option<TokenVerdict>) -> String {
    let Some(verdict) = verdict else {
        return invalid_callback_page(locale);
    };
    if verdict == TokenVerdict::Accepted {
        let (tab_title, title, message) = match locale {
            Locale::ZhCn => ("登录完成 · FtAi", "登录完成", "现在可以关闭此页面。"),
            Locale::EnUs => (
                "Sign-in complete · FtAi",
                "Sign-in complete",
                "You can close this page.",
            ),
        };
        return render_callback_page(&CallbackPage {
            locale,
            tone: CallbackTone::Success,
            tab_title,
            title,
            message,
            hover: None,
        });
    }
    let (tab_title, title, message, trigger) = match locale {
        Locale::ZhCn => (
            "登录未完成 · FtAi",
            "登录未完成",
            "请返回 FtAi Desktop 重试。",
            "查看原因",
        ),
        Locale::EnUs => (
            "Sign-in failed · FtAi",
            "Sign-in failed",
            "Return to FtAi Desktop and try again.",
            "Details",
        ),
    };
    let (heading, body) = match (locale, verdict) {
        (Locale::ZhCn, TokenVerdict::KeyringFailed) => (
            "登录凭据没有保存成功",
            "登录凭据没能保存到这台电脑。请返回 FtAi Desktop 重试，或重新打开应用后再登录。",
        ),
        (Locale::ZhCn, TokenVerdict::Unreachable) => (
            "没能完成校验",
            "没有从账号服务拿到有效的应答，登录未完成。请返回 FtAi Desktop 重试。",
        ),
        (Locale::ZhCn, _) => (
            "凭据校验未通过",
            "本次回调携带的登录凭据无效或已过期，请重新从应用发起登录。",
        ),
        (Locale::EnUs, TokenVerdict::KeyringFailed) => (
            "Credentials not saved",
            "The sign-in credentials could not be saved on this computer. Return to FtAi Desktop and try again, or reopen the app and sign in again.",
        ),
        (Locale::EnUs, TokenVerdict::Unreachable) => (
            "Could not verify sign-in",
            "The account service did not give a valid response, so sign-in did not complete. Return to FtAi Desktop and try again.",
        ),
        (Locale::EnUs, _) => (
            "Verification failed",
            "The credential returned by the callback was invalid or expired. Start sign-in again from the app.",
        ),
    };
    render_callback_page(&CallbackPage {
        locale,
        tone: CallbackTone::Error,
        tab_title,
        title,
        message,
        hover: Some(HoverDetail {
            icon: HoverIcon::Info,
            trigger,
            heading,
            meta: None,
            body: Some(body),
            code: None,
        }),
    })
}

/// 一次登录尝试。丢掉它即取消（同 0.12 的 `cancel`）。
pub struct LoginAttempt {
    /// 交给账号服务的回跳地址。
    pub redirect_uri: String,
    /// 尝试结束时兑现；只兑现一次。
    pub outcome: Option<oneshot::Receiver<SignInOutcome>>,
    finish: watch::Sender<Option<SignInOutcome>>,
}

struct Shared {
    locale: Locale,
    accept: Accept,
    callback_path: String,
    complete_path: String,
    state: String,
    /// 最近一次回调的校验结果；同一尝试可多次回调，以最近一次为准。
    verdict: Mutex<Option<TokenVerdict>>,
    finish: watch::Sender<Option<SignInOutcome>>,
    /// 定时收尾：新的安排取代旧的（同 0.12 的 `scheduleFinish` 先清旧定时器）。
    timer: Mutex<Option<tokio::task::AbortHandle>>,
}

impl Shared {
    fn schedule_finish(self: &Arc<Self>, outcome: SignInOutcome, delay: Duration) {
        let finish = self.finish.clone();
        let task = tokio::spawn(async move {
            tokio::time::sleep(delay).await;
            finish.send_if_modified(|current| finish_once(current, outcome));
        });
        if let Some(previous) = self.timer.lock().replace(task.abort_handle()) {
            previous.abort();
        }
    }
}

fn finish_once(current: &mut Option<SignInOutcome>, outcome: SignInOutcome) -> bool {
    if current.is_some() {
        return false;
    }
    *current = Some(outcome);
    true
}

impl LoginAttempt {
    /// 在回环地址的临时端口开始监听。
    pub async fn open(locale: Locale, accept: Accept) -> std::io::Result<LoginAttempt> {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
        let port = listener.local_addr()?.port();
        let nonce = random_url_token(32);
        let state = random_url_token(32);
        let callback_path = format!("/auth/callback/{nonce}");
        let complete_path = format!("/auth/complete/{nonce}");
        let redirect_uri = format!("http://127.0.0.1:{port}{callback_path}?state={state}");
        let (finish, mut finished) = watch::channel(None);
        let (report, outcome) = oneshot::channel();
        let shared = Arc::new(Shared {
            locale,
            accept,
            callback_path,
            complete_path,
            state,
            verdict: Mutex::new(None),
            finish: finish.clone(),
            timer: Mutex::new(None),
        });
        tokio::spawn(async move {
            let deadline = tokio::time::sleep(LOGIN_ATTEMPT_TIMEOUT);
            tokio::pin!(deadline);
            let mut connections = tokio::task::JoinSet::new();
            let outcome = loop {
                tokio::select! {
                    () = &mut deadline => break SignInOutcome::Expired,
                    changed = finished.changed() => {
                        // 发送端全没了（尝试被丢掉）算取消
                        let outcome = if changed.is_ok() { *finished.borrow() } else { None };
                        if let Some(outcome) = outcome.or(changed.is_err().then_some(SignInOutcome::Cancelled)) {
                            break outcome;
                        }
                    }
                    accepted = listener.accept() => {
                        if let Ok((stream, _)) = accepted {
                            connections.spawn(handle(shared.clone(), stream));
                        }
                    }
                }
            };
            // 关掉监听与进行中的连接（浏览器的 keep-alive 连接不会自己断）
            drop(listener);
            connections.abort_all();
            if let Some(timer) = shared.timer.lock().take() {
                timer.abort();
            }
            let _ = report.send(outcome);
        });
        Ok(LoginAttempt {
            redirect_uri,
            outcome: Some(outcome),
            finish,
        })
    }

    /// 由调用方结束尝试（新一轮登录或用户取消）。
    pub fn cancel(&self) {
        self.finish
            .send_if_modified(|current| finish_once(current, SignInOutcome::Cancelled));
    }
}

impl Drop for LoginAttempt {
    fn drop(&mut self) {
        self.cancel();
    }
}

async fn respond(stream: &mut TcpStream, status: &str, extra: &str, body: &str) {
    let response = format!(
        "HTTP/1.1 {status}\r\n{SECURE_HEADERS}{extra}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(response.as_bytes()).await;
    let _ = stream.shutdown().await;
}

/// 读请求头，返回方法与请求目标；连接断开或头太长时为 None。
async fn read_request_line(stream: &mut TcpStream) -> Option<(String, String)> {
    let mut head = Vec::new();
    let mut buffer = [0u8; 4096];
    while !head.windows(4).any(|window| window == b"\r\n\r\n") {
        let read = stream.read(&mut buffer).await.ok()?;
        if read == 0 || head.len() + read > MAX_REQUEST_HEAD {
            return None;
        }
        head.extend_from_slice(&buffer[..read]);
    }
    let text = String::from_utf8_lossy(&head);
    let mut parts = text.lines().next()?.split_whitespace();
    Some((parts.next()?.to_owned(), parts.next()?.to_owned()))
}

async fn handle(shared: Arc<Shared>, mut stream: TcpStream) {
    let Some((method, target)) = read_request_line(&mut stream).await else {
        return;
    };
    if method != "GET" {
        respond(&mut stream, "405 Method Not Allowed", "", "").await;
        return;
    }
    let Ok(url) = url::Url::parse(&format!("http://127.0.0.1{target}")) else {
        let page = invalid_callback_page(shared.locale);
        respond(
            &mut stream,
            "400 Bad Request",
            "Content-Type: text/html; charset=utf-8\r\n",
            &page,
        )
        .await;
        return;
    };
    if url.path() == shared.callback_path {
        let Some(token) = acceptable_token(&url, &shared.state) else {
            let page = invalid_callback_page(shared.locale);
            respond(
                &mut stream,
                "400 Bad Request",
                "Content-Type: text/html; charset=utf-8\r\n",
                &page,
            )
            .await;
            return;
        };
        let verdict = (shared.accept)(token).await;
        *shared.verdict.lock() = Some(verdict);
        if verdict == TokenVerdict::Accepted {
            shared.schedule_finish(SignInOutcome::Succeeded, COMPLETE_PAGE_GRACE);
        }
        let location = format!("Location: {}\r\n", shared.complete_path);
        respond(&mut stream, "303 See Other", &location, "").await;
        return;
    }
    if url.path() == shared.complete_path {
        let verdict = *shared.verdict.lock();
        let success = verdict == Some(TokenVerdict::Accepted);
        let page = complete_page_html(shared.locale, verdict);
        respond(
            &mut stream,
            if success { "200 OK" } else { "400 Bad Request" },
            "Content-Type: text/html; charset=utf-8\r\n",
            &page,
        )
        .await;
        let outcome = match verdict {
            Some(TokenVerdict::Accepted) => SignInOutcome::Succeeded,
            Some(TokenVerdict::KeyringFailed) => SignInOutcome::KeyringFailed,
            Some(TokenVerdict::Unreachable) => SignInOutcome::Unreachable,
            _ => SignInOutcome::Failed,
        };
        shared.schedule_finish(outcome, CLOSE_AFTER_COMPLETE);
        return;
    }
    if url.path() == "/favicon.ico" {
        respond(&mut stream, "404 Not Found", "", "").await;
        return;
    }
    let page = invalid_callback_page(shared.locale);
    respond(
        &mut stream,
        "404 Not Found",
        "Content-Type: text/html; charset=utf-8\r\n",
        &page,
    )
    .await;
}

/// state 一致且令牌非空、不超长时返回令牌。与浏览器的 `URLSearchParams.get` 一致取第一个值。
fn acceptable_token(url: &url::Url, expected_state: &str) -> Option<String> {
    let first = |name: &str| {
        url.query_pairs()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.into_owned())
    };
    let state = first("state")?;
    let token = first(LOGIN_TOKEN_PARAM)?.trim().to_owned();
    if !same_secret(&state, expected_state) || token.is_empty() || token.len() > MAX_TOKEN_BYTES {
        return None;
    }
    Some(token)
}
