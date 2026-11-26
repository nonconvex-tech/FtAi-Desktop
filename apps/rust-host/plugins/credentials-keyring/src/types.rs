//! 凭据服务的数据类型，形状与 0.12 的 `credentials` 一致：两种键（引用与记录）、存下的记录、
//! 给配置界面看的描述（只有来源与可写性，没有值）。

use std::collections::BTreeMap;
use std::fmt;

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// 一项凭据的引用：POSIX 环境变量名（如 `FTAI_USER_TOKEN`）。
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub struct CredentialRef(String);

impl CredentialRef {
    pub fn new(name: impl Into<String>) -> anyhow::Result<CredentialRef> {
        let name = name.into();
        if !CredentialRef::is_valid(&name) {
            anyhow::bail!("credential ref \"{name}\" must match /^[A-Za-z_][A-Za-z0-9_]*$/");
        }
        Ok(CredentialRef(name))
    }

    /// 能否作为引用名：首字符是字母或下划线，其余是字母、数字或下划线。
    pub fn is_valid(name: &str) -> bool {
        let mut chars = name.chars();
        chars
            .next()
            .is_some_and(|first| first.is_ascii_alphabetic() || first == '_')
            && chars.all(|char| char.is_ascii_alphanumeric() || char == '_')
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl TryFrom<String> for CredentialRef {
    type Error = anyhow::Error;

    fn try_from(value: String) -> anyhow::Result<CredentialRef> {
        CredentialRef::new(value)
    }
}

impl From<CredentialRef> for String {
    fn from(value: CredentialRef) -> String {
        value.0
    }
}

impl fmt::Display for CredentialRef {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

/// 一条记录的地址 `<scope>/<id>`：scope 是拥有它的插件名，id 是该插件自己的寻址单位。
/// 两段都只允许小写字母、数字与 `-`，所以与引用的文法不相交。
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub struct CredentialKey(String);

impl CredentialKey {
    pub fn new(scope: &str, id: &str) -> anyhow::Result<CredentialKey> {
        for segment in [scope, id] {
            if !CredentialKey::is_segment(segment) {
                anyhow::bail!(
                    "credential key segment \"{segment}\" must match /^[a-z][a-z0-9-]*$/"
                );
            }
        }
        Ok(CredentialKey(format!("{scope}/{id}")))
    }

    /// 解析存下的 `<scope>/<id>`。
    pub fn parse(value: &str) -> anyhow::Result<CredentialKey> {
        let segments: Vec<&str> = value.split('/').collect();
        match segments.as_slice() {
            [scope, id] => CredentialKey::new(scope, id),
            _ => anyhow::bail!("credential key \"{value}\" must be \"<scope>/<id>\""),
        }
    }

    pub fn is_segment(value: &str) -> bool {
        let mut chars = value.chars();
        chars.next().is_some_and(|first| first.is_ascii_lowercase())
            && chars.all(|char| char.is_ascii_lowercase() || char.is_ascii_digit() || char == '-')
    }

    pub fn scope(&self) -> &str {
        &self.0[..self.0.find('/').expect("validated key")]
    }

    pub fn id(&self) -> &str {
        &self.0[self.0.find('/').expect("validated key") + 1..]
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl TryFrom<String> for CredentialKey {
    type Error = anyhow::Error;

    fn try_from(value: String) -> anyhow::Result<CredentialKey> {
        CredentialKey::parse(&value)
    }
}

impl From<CredentialKey> for String {
    fn from(value: CredentialKey) -> String {
        value.0
    }
}

impl fmt::Display for CredentialKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

/// 一条存下的记录。序列化形状即 0.12 写进存储的 JSON：`{"kind":"api-key","key":…,"env":{…}}`、`{"kind":"grant","payload":…}`。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum CredentialRecord {
    /// API key、提供方的环境变量，或两者都有；两者都没有表示拥有者确认这条路由靠环境自带的鉴权。
    ApiKey {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        key: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        env: Option<BTreeMap<String, String>>,
    },
    /// 一次授权的产物，由拥有者按自己的格式写入；凭据服务不解读它。
    Grant {
        #[serde(default)]
        payload: Value,
    },
}

impl CredentialRecord {
    pub fn kind(&self) -> RecordKind {
        match self {
            CredentialRecord::ApiKey { .. } => RecordKind::ApiKey,
            CredentialRecord::Grant { .. } => RecordKind::Grant,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RecordKind {
    ApiKey,
    Grant,
}

/// 解析出的凭据值与提供它的来源层（`env`、`file`、`keyring`）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedCredential {
    pub value: String,
    pub source: String,
}

/// 一个引用的状态，给配置界面看，不含值。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CredentialInfo {
    pub configured: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    pub writable: bool,
}

/// 一条记录的状态，给配置界面看，不含值。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CredentialRecordInfo {
    pub configured: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<RecordKind>,
    pub writable: bool,
}

/// 枚举记录时的一项：地址与类型，不含值。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CredentialRecordEntry {
    pub key: CredentialKey,
    pub kind: RecordKind,
}
