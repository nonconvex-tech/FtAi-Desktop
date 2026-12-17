//! 只在一次登录期间开放的 HTTP 回环入口。按原始路径匹配，避免 URL 规范化把其他路径变成回调。

use std::time::Duration;

use ftai_ext::browser_page::{
    CallbackLocale, CallbackPage, CallbackTone, SECURE_HEADERS, render_callback_page,
};
use futures::{StreamExt, stream::FuturesUnordered};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::time::timeout;

use super::{Error, ISSUER, issued_client, random};

const CALLBACK: &str = "/auth/callback";
const IO_TIMEOUT: Duration = Duration::from_secs(3);
const MAX_HEAD: usize = 32 * 1024;

pub(super) struct Code {
    pub client_id: String,
    pub value: String,
}

/// 随机值长度固定，不按相同前缀的长度提前返回。
fn same_secret(actual: &str, expected: &str) -> bool {
    actual.len() == expected.len()
        && actual
            .bytes()
            .zip(expected.bytes())
            .fold(0u8, |diff, (a, b)| diff | (a ^ b))
            == 0
}

/// None 表示不属于本次授权：网页探测、旧回调或伪造的拒绝都不能结束真正的登录。
fn parse_callback(
    target: &str,
    state: &str,
    registered: Option<&str>,
) -> Option<Result<Code, Error>> {
    let (path, query) = target.split_once('?')?;
    if path != CALLBACK || query.contains('#') {
        return None;
    }
    let params = url::form_urlencoded::parse(query.as_bytes()).collect::<Vec<_>>();
    let single = |name: &str| {
        let mut values = params
            .iter()
            .filter(|(key, _)| key == name)
            .map(|(_, value)| value.as_ref());
        let value = values.next();
        if values.next().is_some() {
            Err(Error::InvalidCallback)
        } else {
            Ok(value)
        }
    };
    if !same_secret(single("state").ok()??, state) {
        return None;
    }
    let parse = || {
        if single("iss")?.is_some_and(|issuer| issuer != ISSUER) {
            return Err(Error::InvalidCallback);
        }
        if let Some(error) = single("error")? {
            return Err(match error {
                "access_denied" => Error::Denied,
                "invalid_client" => Error::InvalidClient,
                _ => Error::InvalidCallback,
            });
        }
        let client_id = single("client_id")?
            .or(registered)
            .ok_or(Error::InvalidCallback)?;
        // 首登必须返回签发值；重登可以省略，但不能由回调偷换所选的工作区注册。
        if !issued_client(client_id) || registered.is_some_and(|expected| expected != client_id) {
            return Err(Error::InvalidCallback);
        }
        let code = single("code")?
            .filter(|code| !code.is_empty() && code.bytes().all(|b| b.is_ascii_graphic()))
            .ok_or(Error::InvalidCallback)?;
        Ok(Code {
            client_id: client_id.to_owned(),
            value: code.to_owned(),
        })
    };
    Some(parse())
}

pub(super) struct Loopback {
    socket: TcpListener,
    host: String,
    pub start_url: url::Url,
    pub redirect_uri: String,
}

impl Loopback {
    pub async fn bind() -> Result<Self, Error> {
        let socket = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
            .await
            .map_err(|_| Error::Listener)?;
        let host = socket
            .local_addr()
            .map_err(|_| Error::Listener)?
            .to_string();
        Ok(Self {
            socket,
            start_url: url::Url::parse(&format!("http://{host}/start/{}", random()?))
                .map_err(|_| Error::Listener)?,
            redirect_uri: format!("http://{host}{CALLBACK}"),
            host,
        })
    }

    /// 并行读有限个请求头，避免浏览器的空闲预连接阻塞真正的重定向。所有任务随下一个阶段一起回收。
    async fn receive<T>(&self, accept: impl Fn(&str) -> Option<T>) -> Result<(Browser, T), Error> {
        let mut reads = FuturesUnordered::new();
        loop {
            tokio::select! {
                connection = self.socket.accept(), if reads.len() < 8 => {
                    let (stream, _) = connection.map_err(|_| Error::Listener)?;
                    reads.push(timeout(IO_TIMEOUT, read_request(stream, &self.host)));
                }
                Some(request) = reads.next(), if !reads.is_empty() => {
                    let Ok(Some((browser, target))) = request else { continue };
                    if let Some(value) = accept(&target) {
                        return Ok((browser, value));
                    }
                    let _ = browser.respond("404 Not Found", "", "").await;
                }
            }
        }
    }

    pub async fn start(&self) -> Result<Browser, Error> {
        let path = self.start_url.path();
        let (browser, ()) = self
            .receive(|target| same_secret(target, path).then_some(()))
            .await?;
        Ok(browser)
    }

    pub async fn callback(
        &self,
        state: &str,
        client_id: Option<&str>,
    ) -> Result<(Browser, Result<Code, Error>), Error> {
        self.receive(|target| parse_callback(target, state, client_id))
            .await
    }

    /// 让浏览器最终停在不带 code 或 state 的页面。页面不反射任何回调内容，也不影响已取得的结果。
    pub async fn complete(&self, reply: Browser, success: bool) {
        let Ok(secret) = random() else { return };
        let path = format!("/complete/{secret}");
        let _ = timeout(IO_TIMEOUT, async {
            reply.redirect(&path).await?;
            let (browser, ()) = self
                .receive(|target| same_secret(target, &path).then_some(()))
                .await?;
            let locale = browser.locale;
            let (title, message) = match (locale, success) {
                (CallbackLocale::ZhCn, true) => ("登录完成", "现在可以关闭此页面。"),
                (CallbackLocale::EnUs, true) => ("Sign-in complete", "You can close this page."),
                (CallbackLocale::ZhCn, false) => ("登录未完成", "请返回 FtAi Desktop 重试。"),
                (CallbackLocale::EnUs, false) => {
                    ("Sign-in failed", "Return to FtAi Desktop and try again.")
                }
            };
            let page = render_callback_page(&CallbackPage {
                locale,
                tone: if success {
                    CallbackTone::Success
                } else {
                    CallbackTone::Error
                },
                tab_title: "ChatGPT · FtAi Desktop",
                title,
                message,
                hover: None,
            });
            browser
                .respond(
                    "200 OK",
                    "Content-Type: text/html; charset=utf-8\r\n",
                    &page,
                )
                .await
        })
        .await;
    }
}

pub(super) struct Browser {
    stream: TcpStream,
    locale: CallbackLocale,
}

impl Browser {
    async fn respond(mut self, status: &str, extra: &str, body: &str) -> Result<(), Error> {
        let response = format!(
            "HTTP/1.1 {status}\r\n{SECURE_HEADERS}X-Frame-Options: DENY\r\n{extra}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        timeout(IO_TIMEOUT, self.stream.write_all(response.as_bytes()))
            .await
            .map_err(|_| Error::Listener)?
            .map_err(|_| Error::Listener)
    }

    pub async fn redirect(self, destination: &str) -> Result<(), Error> {
        self.respond("302 Found", &format!("Location: {destination}\r\n"), "")
            .await
    }
}

async fn read_request(mut stream: TcpStream, host: &str) -> Option<(Browser, String)> {
    let mut head = Vec::new();
    let mut chunk = [0; 4096];
    while head.len() < MAX_HEAD {
        let n = stream.read(&mut chunk).await.ok()?;
        if n == 0 || head.len() + n > MAX_HEAD {
            return None;
        }
        head.extend_from_slice(&chunk[..n]);
        if head.ends_with(b"\r\n\r\n") {
            let (target, locale) = request_target(&head, host)?;
            return Some((Browser { stream, locale }, target));
        }
    }
    None
}

fn request_target(head: &[u8], host: &str) -> Option<(String, CallbackLocale)> {
    let mut headers = [httparse::EMPTY_HEADER; 64];
    let mut request = httparse::Request::new(&mut headers);
    if request.parse(head).ok()? != httparse::Status::Complete(head.len())
        || request.method != Some("GET")
    {
        return None;
    }
    // 只接受发给精确回环地址和临时端口的无正文请求，拒绝重复 Host、DNS 重绑定和流水线请求。
    let mut found_host = false;
    let mut language = None;
    for header in request.headers.iter() {
        if header.name.eq_ignore_ascii_case("host") {
            if found_host || header.value != host.as_bytes() {
                return None;
            }
            found_host = true;
        } else if header.name.eq_ignore_ascii_case("accept-language") {
            language = std::str::from_utf8(header.value).ok();
        } else if header.name.eq_ignore_ascii_case("transfer-encoding")
            || (header.name.eq_ignore_ascii_case("content-length") && header.value != b"0")
        {
            return None;
        }
    }
    if !found_host {
        return None;
    }
    let locale =
        CallbackLocale::from_accept_language(language).unwrap_or_else(CallbackLocale::from_system);
    Some((request.path?.to_owned(), locale))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn browser_request_must_target_the_bound_host_and_port() {
        let host = "127.0.0.1:1455";
        let parse = |method: &str, headers: &str| {
            let request = format!(
                "{method} /start/opaque HTTP/1.1\r\nAccept-Language: en-US\r\n{headers}\r\n\r\n"
            );
            request_target(request.as_bytes(), host)
        };
        assert_eq!(
            parse("GET", "hOsT: 127.0.0.1:1455"),
            Some(("/start/opaque".into(), CallbackLocale::EnUs))
        );
        for invalid in [
            "",
            "Host: localhost:1455",
            "Host: 127.0.0.1:1456",
            "Host: example.invalid:1455",
            "Host: 127.0.0.1:1455\r\nHost: 127.0.0.1:1455",
            "Host: 127.0.0.1:1455\r\nTransfer-Encoding: chunked",
            "Host: 127.0.0.1:1455\r\nContent-Length: 1",
        ] {
            assert!(parse("GET", invalid).is_none());
        }
        assert!(parse("POST", "Host: 127.0.0.1:1455").is_none());
    }

    #[test]
    fn foreign_requests_and_ambiguous_state_cannot_cancel_a_pending_login() {
        for target in [
            "/auth/callback?error=access_denied",
            "/auth/callback?state=stale&error=access_denied",
            "/auth/callback?state=s&st%61te=stale&code=c",
            "/callback?state=s&code=c",
            "/other/../auth/callback?state=s&code=c",
            "http://example.invalid/auth/callback?state=s&code=c",
            "/auth/callback?state=s&code=c#fragment",
        ] {
            assert!(parse_callback(target, "s", Some("registered")).is_none());
        }
        let denied = parse_callback(
            "/auth/callback?state=s&code=c&error=access_denied",
            "s",
            Some("registered"),
        )
        .unwrap();
        assert_eq!(denied.err(), Some(Error::Denied));
    }

    #[test]
    fn issued_registration_is_required_on_first_sign_in_and_immutable_on_return() {
        let parse = |query: &str, registered| {
            parse_callback(&format!("/auth/callback?state=s&{query}"), "s", registered).unwrap()
        };
        let first = parse("code=a%2Bb&client_id=issued&scope=untrusted", None).unwrap();
        assert_eq!(first.client_id, "issued");
        assert_eq!(first.value, "a+b");
        for query in ["code=a", "code=a&client_id=issued"] {
            assert_eq!(parse(query, Some("issued")).unwrap().client_id, "issued");
        }
        for query in [
            "code=a",
            "code=a&client_id=dynamic_agent_client",
            "code=a&client_id=",
            "client_id=issued",
        ] {
            assert_eq!(parse(query, None).err(), Some(Error::InvalidCallback));
        }
        for query in [
            "code=a&client_id=other",
            "code=a&client_id=issued&client_id=other",
            "code=a&code=b",
            "code=a&iss=https%3A%2F%2Fexample.invalid",
            "code=",
            "code=a%0D%0Ab",
        ] {
            assert_eq!(
                parse(query, Some("issued")).err(),
                Some(Error::InvalidCallback)
            );
        }
    }
}
