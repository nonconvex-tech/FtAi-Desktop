//! 凭据（0.12 的 `ctx.credentials`）的线上类型，字段同 0.12。给插件看的描述里没有放值的位置；记录本身按 JSON 传
//! （`{ kind: 'api-key', key?, env? }` 或 `{ kind: 'grant', payload }`），形状由 SDK 写明、宿主校验。

use serde::{Deserialize, Serialize};
use serde_json::Value;
use ts_rs::TS;

/// 解析出的凭据值与提供它的来源层：`plugin`（插件的空间）、`env`（插件进程的启动环境）、`keyring` 或 `file`（FtAi 的存储）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ResolvedCredential {
    pub value: String,
    pub source: String,
}

/// 一个引用的状态，给配置界面看，不含值。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct CredentialInfo {
    /// `resolve` 此刻能不能给出值。
    pub configured: bool,
    /// 给出值的来源层，同 `ResolvedCredential` 的 `source`；没有配置时没有。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    /// `set` 能不能写：插件的空间排在启动环境之前，总能写。
    pub writable: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
pub enum CredentialRecordKind {
    ApiKey,
    Grant,
}

/// 一条记录的状态，不含值。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct CredentialRecordInfo {
    pub configured: bool,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<CredentialRecordKind>,
    pub writable: bool,
}

/// 枚举记录时的一项：插件自己写的地址与类型，不含值。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct CredentialRecordEntry {
    pub key: String,
    pub kind: CredentialRecordKind,
}

/// `credentials.modifyRecord` 的流：先给锁内读到的记录与租约，插件跑完变更函数后以 `commitRecord(lease, 新记录)` 交回，宿主写下后
/// 给写入后的记录，流随之结束。插件丢掉流（变更函数抛错、插件进程退出）时什么也不写。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum CredentialModifyFrame {
    Current {
        lease: String,
        record: Option<Value>,
    },
    Settled {
        record: Option<Value>,
    },
}

/// 给一个插件的凭据变化（`credentials.updates`）：只有它读得到的那些，引用对应 `credentials/reference-updated`，记录对应
/// `credentials/record-updated`（插件自己写的地址）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum CredentialUpdate {
    Reference { reference: String },
    Record { key: String },
}
