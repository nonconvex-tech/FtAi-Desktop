//! 宿主协议边界上的类型，形状与 0.12 的 `@ftai/plugin-ftai-account/types` 相同（字段 camelCase）。界面的类型由它们生成
//! （tests/typescript.rs）。

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use ts_rs::TS;

/// 用户可切换的登录主体（公司）。后端把 i64 序列化为字符串，内部公司是 `"0"`。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct FtaiCompany {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub avatar: Option<String>,
}

/// 当前登录用户。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct FtaiUser {
    pub id: String,
    pub name: String,
    pub email: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub avatar: Option<String>,
    pub signature: Option<String>,
    /// 当前主体；null 表示个人模式。
    pub active_company_id: Option<String>,
    pub available_companies: Vec<FtaiCompany>,
}

/// 以当前登录身份直连 FTAI 服务端用的地址与请求头，只在宿主进程里传递。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FtaiConnection {
    /// FTAI 服务端地址，可带路径前缀，不带末尾的斜杠。
    pub base_url: String,
    pub user_id: String,
    /// 带登录令牌的请求头。
    pub headers: Vec<(String, String)>,
}

/// 埋点事件的属性：只有标量（净化由界面做）。
pub type TrackingProperties = Map<String, Value>;

/// 额度记录的方向。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum CreditDirection {
    Income,
    Expense,
}

/// 消耗额度的渠道。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum CreditSource {
    Platform,
    Desktop,
    ApiKey,
}

/// 查一页额度记录。时间范围必填：服务端的缺省范围随当前时间移动，翻页时会错位。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CreditRecordsQuery {
    /// 缺省为两个方向都要。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub direction: Option<CreditDirection>,
    /// 缺省为全部渠道；服务端不接受它与 `Income` 同时给。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub source: Option<CreditSource>,
    /// 从 1 开始。
    pub page: u32,
    pub page_size: u32,
    /// 起点（含），RFC 3339。
    pub start: String,
    /// 终点（不含），RFC 3339。
    pub end: String,
}

/// 查一段时间内的额度消耗合计。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CreditOverviewQuery {
    /// 缺省为全部渠道。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub source: Option<CreditSource>,
    /// 起点（含），RFC 3339。
    pub start: String,
    /// 终点（不含），RFC 3339。
    pub end: String,
}

/// 推给界面的登录会话：不含令牌，令牌只留在宿主里。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct AccountSession {
    pub user: FtaiUser,
    /// 当前主体是否属于特殊组织上下文（供可选扩展与功能门控使用）。
    pub internal: bool,
}

/// 一次浏览器登录的进展。校验没通过（`failed`）或账号服务不可达（`unreachable`）后，同一轮仍接受浏览器的重试回跳。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum SignInPhase {
    Waiting,
    Verifying,
    Succeeded,
    Failed,
    #[serde(rename = "keyring-failed")]
    KeyringFailed,
    Unreachable,
    Cancelled,
    Expired,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct SignInState {
    pub id: String,
    pub phase: SignInPhase,
}

/// 模型清单拉取失败的原因码。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
pub enum ModelsFailureCode {
    SignedOut,
    Unreachable,
    Rejected,
    InvalidResponse,
}

/// 模型清单最近一次拉取失败的原因。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ModelsFailure {
    pub code: ModelsFailureCode,
    /// 服务端给出的原因，可能为空。
    pub message: String,
}

/// 账号状态，经 `watch` 推给界面；每次变化推一份完整快照。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct AccountState {
    pub session: Option<AccountSession>,
    /// 登录者的资料是上次核对到的：这次还没能和账号服务核对，后台会接着试。
    pub stale: bool,
    pub sign_in: Option<SignInState>,
    pub models_failure: Option<ModelsFailure>,
}

/// 发起浏览器登录的结果：界面在系统浏览器里打开 `loginUrl`，进展经 `watch` 推送。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SignInStart {
    pub id: String,
    pub login_url: String,
}

/// 发起设备登录的结果，给没有浏览器的机器（命令行）：用户在任意设备的浏览器里打开 `verificationUri` 输入 `userCode`，或直接
/// 打开 `verificationUriComplete`，登录后确认。进展同浏览器登录，经 `watch` 推送。界面不用它，不生成 TS 类型。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceSignInStart {
    pub id: String,
    pub user_code: String,
    pub verification_uri: String,
    pub verification_uri_complete: String,
    /// 这一轮多少秒后过期。
    pub expires_in: u64,
}

/// 设备登录挂到哪一次添加登记上（[`crate::FtaiAccount::enroll_device`]）。已登录的一台机器先登记，新机器发起登录时带上
/// 登记标识与自己的设备标识，登记的那台机器就能查到是谁发起的、登录有没有被确认。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeviceEnrollment {
    /// 登记标识：64 位小写十六进制，登记方生成，不可猜。
    pub id: String,
    /// 发起登录的这台机器的设备标识，登记方据此认出它。
    pub device_id: String,
}

/// 挂在添加登记上的设备登录是哪台机器发起的。机器名与客户端名是发起方自报的，只能用来核对，不能当作身份证明。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EnrolledDevice {
    pub client_name: String,
    pub device_name: String,
    pub device_id: String,
    /// 发起方的来源地址；账号服务拿不到时为空。
    pub ip: Option<String>,
    /// 发起时间（毫秒时间戳）；账号服务给的时间读不懂时为空。
    pub created_at: Option<u64>,
}

/// 一次添加登记进行到哪一步。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DeviceEnrollmentStatus {
    /// 已登记，新机器还没发起登录。
    Waiting,
    /// 新机器发起了登录，等用户在 `verification_uri` 的页面上确认。
    Pending {
        device: EnrolledDevice,
        verification_uri: String,
    },
    Approved {
        device: EnrolledDevice,
    },
    Denied,
    /// 过期了，或账号服务查不到这次登记。
    Expired,
}

/// 导入旧登录令牌的结论（同 0.12）。`Exists` 是新版里登录着，或登录过。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum LegacyTokenImport {
    Imported,
    Exists,
    Rejected,
}

/// 已通过校验的登录会话，只在宿主里用；推给界面前经 [`FtaiSession::public`] 去掉令牌。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FtaiSession {
    pub token: String,
    pub user: FtaiUser,
    pub internal: bool,
}

/// 内部组织的 id（后端把 i64 序列化为字符串）。
const INTERNAL_COMPANY_ID: &str = "0";

impl FtaiSession {
    pub fn new(token: String, user: FtaiUser) -> FtaiSession {
        let internal = user.active_company_id.as_deref() == Some(INTERNAL_COMPANY_ID);
        FtaiSession {
            token,
            user,
            internal,
        }
    }

    /// 登录主体：用户 id 与当前公司（个人模式为 None）。
    pub fn subject(&self) -> (String, Option<String>) {
        (self.user.id.clone(), self.user.active_company_id.clone())
    }

    /// 推给界面的会话：逐个字段挑出，以后给会话加的字段不会默认流到界面。
    pub fn public(&self) -> AccountSession {
        AccountSession {
            user: self.user.clone(),
            internal: self.internal,
        }
    }
}
