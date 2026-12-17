//! 对界面只暴露展示快照。不能直接序列化 OAuth 注册记录或返回上游的错误文本。
use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum Issue {
    Denied,
    Timeout,
    Browser,
    Callback,
    Identity,
    Network,
    Storage,
    Permission,
    Limited,
    Restricted,
    Expired,
    Unavailable,
    Unsupported,
    Revocation,
    NoModels,
    Busy,
    Client,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum AccountState {
    Authorized,
    IdentityOnly,
    SignedOut,
    Expired,
    Limited,
    Restricted,
}

#[derive(Clone, Serialize, TS)]
pub struct Account {
    pub id: String,
    pub email: Option<String>,
    pub label: String,
    pub state: AccountState,
}

#[derive(Clone, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct Model {
    pub id: String,
    pub name: String,
    pub images: bool,
    pub reasoning_efforts: Vec<String>,
}

#[derive(Clone, Default, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub revision: u32,
    pub accounts: Vec<Account>,
    pub current_id: Option<String>,
    pub models: Vec<Model>,
    pub signing_in: bool,
    pub issue: Option<Issue>,
    pub loading: bool,
}
