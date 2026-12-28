//! 账号服务（account.ft.tech）的接口：当前用户、切换主体、修改签名与退出登录，照 0.12 的 `account-api.ts`
//! （翻译自旧渲染进程的 `account-auth.service.ts`），请求与字段映射照旧；另有设备登录的发起与轮询，以及给插件换 FTShare 令牌的
//! 令牌交换（0.12 都没有）。

use std::time::Duration;

use ftai_remote::RemoteError;
use serde_json::{Value, json};

use crate::http::{
    Clients, REQUEST_TIMEOUT, device_enrollment_invalid, failed_request, invalid_response,
    read_body, read_json, rejected, send, signed_out,
};
use crate::types::{
    DeviceEnrollment, DeviceEnrollmentStatus, EnrolledDevice, FtaiCompany, FtaiUser,
};

/// 一次带令牌请求的结果：用户，以及服务端换发的新令牌（没有换发时为原令牌）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedUser {
    pub user: FtaiUser,
    pub token: String,
}

/// 一轮设备登录：`device_code` 只留在本机用来轮询，`user_code` 给用户看。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeviceGrant {
    pub device_code: String,
    pub user_code: String,
    pub verification_uri: String,
    pub verification_uri_complete: String,
    pub expires_in: Duration,
    /// 两次轮询之间至少隔这么久。
    pub interval: Duration,
}

/// 轮询一次设备登录的结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DevicePoll {
    /// 用户还没确认。
    Pending,
    /// 轮询得太快：之后按给出的间隔。
    SlowDown(Duration),
    /// 用户在确认页拒绝了。
    Denied,
    /// 过期了，或令牌已经取走（只给一次）。
    Expired,
    /// 用户确认了，带回登录令牌。
    Approved(String),
}

/// 设备登录带的添加登记不被认时账号服务给的原因（`user-service/docs/device-login.md`）。
const ENROLLMENT_REFUSED: &str = "登记无效或已过期";

/// 令牌交换（RFC 8693）的签发方式与登录令牌的类型。
const TOKEN_EXCHANGE_GRANT: &str = "urn:ietf:params:oauth:grant-type:token-exchange";
const JWT_TOKEN_TYPE: &str = "urn:ietf:params:oauth:token-type:jwt";
/// 桌面端在账号服务登记的 OAuth2 客户端：只有它可以做令牌交换。
const DESKTOP_CLIENT_ID: &str = "ftai-desktop";
const FTSHARE_SCOPE: &str = "ftshare_subscribe";

/// 令牌交换换来的令牌：带受众，只能用在那个资源上（docs/plugins/capabilities.md）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExchangedToken {
    pub token: String,
    pub expires_in: Duration,
}

#[derive(Clone)]
pub struct AccountApi {
    /// 账号服务的基址，不带结尾的 `/`；可以带路径前缀。
    pub base_url: String,
    clients: Clients,
}

impl AccountApi {
    pub fn new(base_url: String, clients: Clients) -> AccountApi {
        AccountApi { base_url, clients }
    }

    fn url(&self, path: &str) -> String {
        format!("{}{path}", self.base_url)
    }

    fn get(&self, path: &str, token: &str) -> reqwest::RequestBuilder {
        (self.clients.follow)()
            .get(self.url(path))
            .bearer_auth(token)
    }

    fn post(&self, path: &str, token: &str, body: Option<Value>) -> reqwest::RequestBuilder {
        let request = (self.clients.follow)()
            .post(self.url(path))
            .bearer_auth(token);
        match body {
            Some(body) => request
                .header("content-type", "application/json")
                .body(body.to_string()),
            None => request,
        }
    }

    /// 设备登录的两个接口不带登录态。请求体里有设备码、响应里有登录令牌，不跟随跳转。
    fn post_anonymous(&self, path: &str, body: Value) -> reqwest::RequestBuilder {
        (self.clients.no_redirect)()
            .post(self.url(path))
            .header("content-type", "application/json")
            .body(body.to_string())
    }

    /// 发起一轮设备登录。`client_name`、`device_name` 是确认页上给用户看的自述信息。带 `enrollment` 时挂到那次添加登记上；
    /// 账号服务不认这次登记（没登记过、过期、已被用掉）时是 `device-enrollment-invalid`。
    pub async fn start_device_login(
        &self,
        client_name: &str,
        device_name: &str,
        enrollment: Option<&DeviceEnrollment>,
    ) -> Result<DeviceGrant, RemoteError> {
        let mut body = json!({ "client_name": client_name, "device_name": device_name });
        if let Some(enrollment) = enrollment {
            body["enrollment"] = json!(enrollment.id);
            body["device_id"] = json!(enrollment.device_id);
        }
        let response = send(
            self.post_anonymous("/api/v1/user/login/device/start", body),
            &self.base_url,
            REQUEST_TIMEOUT,
        )
        .await?;
        // 登记不被认（没登记过、过期、已被认领、格式不对）时账号服务回 400 与固定的原因文字；它没有给错误码，只能按文字认
        if enrollment.is_some() && response.status().as_u16() == 400 {
            let Err(refused) = read_body(response).await else {
                return Err(invalid_response(
                    "device login was refused without a reason",
                ));
            };
            let reason = refused
                .details
                .as_ref()
                .and_then(|details| details["message"].as_str());
            return Err(match reason {
                Some(ENROLLMENT_REFUSED) => device_enrollment_invalid(),
                _ => refused,
            });
        }
        let payload = read_json(response).await?;
        let text = |key: &str| {
            payload[key]
                .as_str()
                .filter(|value| !value.is_empty())
                .map(str::to_owned)
                .ok_or_else(|| invalid_response(format!("device login has no {key}")))
        };
        Ok(DeviceGrant {
            device_code: text("device_code")?,
            user_code: text("user_code")?,
            verification_uri: text("verification_uri")?,
            verification_uri_complete: text("verification_uri_complete")?,
            expires_in: seconds(&payload["expires_in"])
                .ok_or_else(|| invalid_response("device login has no expires_in"))?,
            interval: seconds(&payload["interval"])
                .ok_or_else(|| invalid_response("device login has no interval"))?,
        })
    }

    /// 轮询一次设备登录。
    pub async fn poll_device_login(&self, device_code: &str) -> Result<DevicePoll, RemoteError> {
        let response = send(
            self.post_anonymous(
                "/api/v1/user/login/device/token",
                json!({ "device_code": device_code }),
            ),
            &self.base_url,
            REQUEST_TIMEOUT,
        )
        .await?;
        let payload = read_json(response).await?;
        match payload["status"].as_str() {
            Some("pending") => Ok(DevicePoll::Pending),
            Some("slow_down") => seconds(&payload["interval"])
                .map(DevicePoll::SlowDown)
                .ok_or_else(|| invalid_response("slow_down has no interval")),
            Some("denied") => Ok(DevicePoll::Denied),
            Some("expired") => Ok(DevicePoll::Expired),
            Some("approved") => payload["token"]
                .as_str()
                .filter(|token| !token.is_empty())
                .map(|token| DevicePoll::Approved(token.to_owned()))
                .ok_or_else(|| invalid_response("approved device login has no token")),
            _ => Err(invalid_response("unknown device login status")),
        }
    }

    /// 带登录态登记一次添加（见 [`DeviceEnrollment`]），返回登记多少秒后过期。`client_name`、`device_name` 是这台机器的自述，
    /// 确认页上告诉用户是从哪台机器发起的。令牌放在 Authorization 头里（账号服务对这组接口只认这一种，见
    /// `user-service/docs/device-login.md`），不跟随跳转。
    pub async fn enroll_device(
        &self,
        token: &str,
        enrollment: &str,
        client_name: &str,
        device_name: &str,
    ) -> Result<u64, RemoteError> {
        let response = send(
            (self.clients.no_redirect)()
                .post(self.url("/api/v1/user/login/device/enroll"))
                .bearer_auth(token)
                .header("content-type", "application/json")
                .body(
                    json!({
                        "enrollment": enrollment,
                        "client_name": client_name,
                        "device_name": device_name,
                    })
                    .to_string(),
                ),
            &self.base_url,
            REQUEST_TIMEOUT,
        )
        .await?;
        let payload = enrollment_reply(response).await?;
        payload["expires_in"]
            .as_u64()
            .ok_or_else(|| invalid_response("device enrollment has no expires_in"))
    }

    /// 带登录态查一次添加登记进行到哪一步；只有登记的那位用户查得到，别人查到的是过期。
    pub async fn device_enrollment(
        &self,
        token: &str,
        enrollment: &str,
    ) -> Result<DeviceEnrollmentStatus, RemoteError> {
        let response = send(
            (self.clients.no_redirect)()
                .get(self.url("/api/v1/user/login/device/enroll"))
                .query(&[("enrollment", enrollment)])
                .bearer_auth(token),
            &self.base_url,
            REQUEST_TIMEOUT,
        )
        .await?;
        let payload = enrollment_reply(response).await?;
        let device = || {
            let device = &payload["device"];
            let text = |key: &str| device[key].as_str().map(str::trim).unwrap_or_default();
            let (device_name, device_id) = (text("device_name"), text("device_id"));
            if device_name.is_empty() || device_id.is_empty() {
                return Err(invalid_response("device enrollment has no device"));
            }
            let ip = text("ip");
            Ok(EnrolledDevice {
                client_name: text("client_name").to_owned(),
                device_name: device_name.to_owned(),
                device_id: device_id.to_owned(),
                // 账号服务拿不到来源地址时写 "unknown"
                ip: (!ip.is_empty() && ip != "unknown").then(|| ip.to_owned()),
                created_at: beijing_time_millis(text("created_at")),
            })
        };
        match payload["status"].as_str() {
            Some("waiting") => Ok(DeviceEnrollmentStatus::Waiting),
            Some("pending") => Ok(DeviceEnrollmentStatus::Pending {
                device: device()?,
                verification_uri: payload["verification_uri"]
                    .as_str()
                    .filter(|uri| !uri.is_empty())
                    .map(str::to_owned)
                    .ok_or_else(|| invalid_response("device enrollment has no verification_uri"))?,
            }),
            Some("approved") => Ok(DeviceEnrollmentStatus::Approved { device: device()? }),
            Some("denied") => Ok(DeviceEnrollmentStatus::Denied),
            Some("expired") => Ok(DeviceEnrollmentStatus::Expired),
            _ => Err(invalid_response("unknown device enrollment status")),
        }
    }

    /// 用登录令牌换一枚受众为 `resource` 的短期令牌（docs/plugins/capabilities.md）；登录令牌被拒（`invalid_grant`：失效、
    /// 停用、主体已不成立）时为 None，由调用方当作没登录。别的拒绝（客户端或受众不被允许、限流）与网络错误照常报错。
    pub async fn exchange_token(
        &self,
        login_token: &str,
        resource: &str,
    ) -> Result<Option<ExchangedToken>, RemoteError> {
        let body = url::form_urlencoded::Serializer::new(String::new())
            .append_pair("grant_type", TOKEN_EXCHANGE_GRANT)
            .append_pair("client_id", DESKTOP_CLIENT_ID)
            .append_pair("subject_token", login_token)
            .append_pair("subject_token_type", JWT_TOKEN_TYPE)
            .append_pair("resource", resource)
            .append_pair("scope", FTSHARE_SCOPE)
            .finish();
        // 请求体里有登录令牌、响应里有新令牌：不跟随跳转
        let response = send(
            (self.clients.no_redirect)()
                .post(self.url("/oauth2/token"))
                .header("content-type", "application/x-www-form-urlencoded")
                .body(body),
            &self.base_url,
            REQUEST_TIMEOUT,
        )
        .await?;
        let status = response.status();
        let text = response
            .text()
            .await
            .map_err(|error| failed_request(&self.base_url, &error))?;
        let payload: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
        if !status.is_success() {
            // 失败照 RFC 6749 §5.2：`{ error, error_description }`
            let error = payload["error"].as_str().unwrap_or_default();
            if error == "invalid_grant" {
                return Ok(None);
            }
            return Err(
                rejected(format!("HTTP {}", status.as_u16()), error.to_owned())
                    .http_status(status.as_u16()),
            );
        }
        let token = payload["access_token"]
            .as_str()
            .filter(|token| !token.is_empty())
            .ok_or_else(|| invalid_response("token exchange has no access_token"))?;
        let expires_in = seconds(&payload["expires_in"])
            .filter(|lifetime| !lifetime.is_zero())
            .ok_or_else(|| invalid_response("token exchange has no expires_in"))?;
        Ok(Some(ExchangedToken {
            token: token.to_owned(),
            expires_in,
        }))
    }

    /// 用令牌取当前用户；令牌失效（401）时为 None。401 只在这里判定为令牌失效，其余失败不清令牌：服务端或网络抖动
    /// 不应让用户被迫重新登录。
    pub async fn current_user(&self, token: &str) -> Result<Option<VerifiedUser>, RemoteError> {
        let response = send(
            self.get("/api/v1/user/current", token),
            &self.base_url,
            REQUEST_TIMEOUT,
        )
        .await?;
        if response.status().as_u16() == 401 {
            return Ok(None);
        }
        Ok(Some(self.verified(read_json(response).await?, token)?))
    }

    /// 切换登录主体。服务端换发携带新主体上下文的令牌，之后的请求必须改用它。`company_id` 为 None 表示切回个人模式。
    pub async fn switch_company(
        &self,
        token: &str,
        company_id: Option<&str>,
    ) -> Result<VerifiedUser, RemoteError> {
        // 后端字段是 i64，个人模式传 null；保持 null 而非省略字段。id 不是数字时同 JS 的 Number()，JSON 里是 null
        let company = company_id
            .and_then(|id| id.parse::<i64>().ok())
            .map_or(Value::Null, Value::from);
        let body = json!({ "company_id": company });
        let response = send(
            self.post("/api/v1/user/switch", token, Some(body)),
            &self.base_url,
            REQUEST_TIMEOUT,
        )
        .await?;
        self.verified(read_json(response).await?, token)
    }

    pub async fn update_signature(&self, token: &str, signature: &str) -> Result<(), RemoteError> {
        let response = send(
            self.post(
                "/api/v1/user/current",
                token,
                Some(json!({ "signature": signature })),
            ),
            &self.base_url,
            REQUEST_TIMEOUT,
        )
        .await?;
        read_json(response).await?;
        Ok(())
    }

    /// 请服务端作废令牌。失败由调用方决定如何处理（退出登录时照样清本地）。
    pub async fn logout(&self, token: &str) -> Result<(), RemoteError> {
        send(
            self.post("/api/v1/user/logout", token, None),
            &self.base_url,
            REQUEST_TIMEOUT,
        )
        .await?;
        Ok(())
    }

    fn verified(&self, payload: Value, token: &str) -> Result<VerifiedUser, RemoteError> {
        let Some(account) = payload
            .as_object()
            .filter(|account| account.contains_key("id"))
        else {
            return Err(invalid_response("current user has no id"));
        };
        let rotated = account
            .get("token")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or_default();
        Ok(VerifiedUser {
            user: self.map_user(account),
            token: if rotated.is_empty() {
                token.to_owned()
            } else {
                rotated.to_owned()
            },
        })
    }

    fn map_user(&self, account: &serde_json::Map<String, Value>) -> FtaiUser {
        let id = match &account["id"] {
            Value::String(id) => id.clone(),
            other => other.to_string(),
        };
        let text = |key: &str| account.get(key).and_then(Value::as_str).map(str::to_owned);
        let email = text("email").unwrap_or_default();
        let name = text("name")
            .map(|name| name.trim().to_owned())
            .filter(|name| !name.is_empty())
            .or_else(|| (!email.is_empty()).then(|| email.clone()))
            .unwrap_or_else(|| id.clone());
        FtaiUser {
            avatar: self.avatar_url(account.get("avatar_url")),
            signature: text("signature"),
            // 个人模式下后端返回 null；保持 null 而不是回落成空串，否则无法与 id 为 "0" 的公司区分
            active_company_id: account
                .get("context")
                .and_then(|context| context.get("active_company_id"))
                .and_then(Value::as_str)
                .map(str::to_owned),
            available_companies: account
                .get("available_companies")
                .and_then(Value::as_array)
                .map(|companies| {
                    companies
                        .iter()
                        .filter_map(|company| {
                            let id = company.get("id")?.as_str().filter(|id| !id.is_empty())?;
                            // 公司名缺失时回落到 id，保证选择列表里始终有可读标识
                            let name = company
                                .get("name")
                                .and_then(Value::as_str)
                                .map(str::trim)
                                .filter(|name| !name.is_empty())
                                .unwrap_or(id);
                            Some(FtaiCompany {
                                id: id.to_owned(),
                                name: name.to_owned(),
                                avatar: self.avatar_url(company.get("avatar_url")),
                            })
                        })
                        .collect()
                })
                .unwrap_or_default(),
            id,
            name,
            email,
        }
    }

    /// 头像地址补全为绝对地址：协议相对的补 https，站内路径接到账号服务上。
    fn avatar_url(&self, value: Option<&Value>) -> Option<String> {
        let trimmed = value?.as_str()?.trim();
        if trimmed.is_empty() {
            return None;
        }
        let lower = trimmed.to_lowercase();
        Some(
            if lower.starts_with("http://") || lower.starts_with("https://") {
                trimmed.to_owned()
            } else if let Some(rest) = trimmed.strip_prefix("//") {
                format!("https://{rest}")
            } else if trimmed.starts_with('/') {
                self.url(trimmed)
            } else {
                trimmed.to_owned()
            },
        )
    }
}

/// 添加登记两个接口的响应：401 是登录态失效，其余照常读并拆信封。
async fn enrollment_reply(response: reqwest::Response) -> Result<Value, RemoteError> {
    if response.status().as_u16() == 401 {
        return Err(signed_out());
    }
    read_json(response).await
}

/// 账号服务给的东八区时间（`2026-11-10 19:00:00`）换成毫秒时间戳，读不懂时为 None。界面按用户的时区与语言显示。
fn beijing_time_millis(text: &str) -> Option<u64> {
    let (date, time) = text.split_once(' ')?;
    let mut date = date.splitn(3, '-').map(str::parse::<i64>);
    let (year, month, day) = (date.next()?.ok()?, date.next()?.ok()?, date.next()?.ok()?);
    let mut time = time.splitn(3, ':').map(str::parse::<i64>);
    let (hour, minute, second) = (time.next()?.ok()?, time.next()?.ok()?, time.next()?.ok()?);
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || !(0..24).contains(&hour)
        || !(0..60).contains(&minute)
        || !(0..60).contains(&second)
    {
        return None;
    }
    // 公历日期到 1970-01-01 起的天数（Howard Hinnant 的 days_from_civil）
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    let seconds = days * 86_400 + hour * 3_600 + minute * 60 + second - 8 * 3_600;
    u64::try_from(seconds).ok().map(|seconds| seconds * 1_000)
}

/// 服务端给的秒数（非负的有限数，可以带小数）。
fn seconds(value: &Value) -> Option<Duration> {
    Duration::try_from_secs_f64(value.as_f64()?).ok()
}
