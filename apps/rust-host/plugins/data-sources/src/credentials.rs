//! 数据源凭据，照 0.12 的 credentials.ts（翻译自旧版 `credentials.rs`）：每个源一条凭据服务的记录，值是 `{ 字段名: 明文 }`
//! （bearerToken 形态只有 `token`，headers 形态按 header 名各一个字段）。值只进不出：界面只拿到已配置的字段名。
//!
//! 记录键 `ftai-data-source/x<源 id 的十六进制>`：凭据键只允许小写字母、数字与 `-`，源 id 还可以有大写与 `_`，编码后才放得下。
//! 宿主组合让钥匙串提供方把这个作用域映射到旧版的「Ftai Data Source Credentials / 源 id」条目，新旧版本读写同一条。

use std::collections::BTreeMap;
use std::sync::Arc;

use ftai_plugin_credentials_keyring::{CredentialKey, CredentialProvider, CredentialRecord};
use futures::FutureExt;
use serde::Serialize;
use serde_json::Value;
use ts_rs::TS;

use crate::protocol::DataSourceAuth;

/// 记录的作用域；与宿主组合里钥匙串提供方的 `legacyRecordScopes` 一致。
pub const CREDENTIAL_SCOPE: &str = "ftai-data-source";
/// bearerToken 形态在凭据里占用的字段名。
pub const BEARER_TOKEN_FIELD: &str = "token";

/// 一个源的凭据状态（经 remote 交给界面）：只有已配置的字段名（bearerToken 形态为 `token`，headers 形态为各 header 名）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DataSourceCredentialsStatus {
    pub source_id: String,
    pub configured_fields: Vec<String>,
}

/// 源 id → 记录键。
pub fn credential_key_of(source_id: &str) -> anyhow::Result<CredentialKey> {
    let hex: String = source_id
        .bytes()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    CredentialKey::new(CREDENTIAL_SCOPE, &format!("x{hex}"))
}

/// manifest `auth` 要用户填的字段与是否可选；不认识的形态（需要新版本）为 None。
pub fn credential_requirement(auth: &DataSourceAuth) -> Option<(Vec<String>, bool)> {
    match auth {
        DataSourceAuth::None => Some((Vec::new(), true)),
        DataSourceAuth::BearerToken { optional } => {
            Some((vec![BEARER_TOKEN_FIELD.into()], *optional))
        }
        DataSourceAuth::Headers { names, optional } => Some((names.clone(), *optional)),
        // SSO 身份由宿主持有，用户不填任何字段；令牌能否取到在查询时另行判定
        DataSourceAuth::EnterpriseSso => Some((Vec::new(), false)),
        DataSourceAuth::Unsupported(_) => None,
    }
}

fn fields_of(payload: &Value) -> BTreeMap<String, String> {
    payload
        .as_object()
        .map(|object| {
            object
                .iter()
                .filter_map(|(name, value)| {
                    value.as_str().map(|text| (name.clone(), text.to_owned()))
                })
                .collect()
        })
        .unwrap_or_default()
}

pub struct DataSourceCredentials {
    pub provider: Arc<dyn CredentialProvider>,
}

impl DataSourceCredentials {
    /// 某源已配置的凭据；没有时为空。
    pub async fn load(&self, source_id: &str) -> anyhow::Result<BTreeMap<String, String>> {
        let key = credential_key_of(source_id)?;
        Ok(match self.provider.read_record(&key).await? {
            Some(CredentialRecord::Grant { payload }) => fields_of(&payload),
            _ => BTreeMap::new(),
        })
    }

    /// 已配置的字段名（按名字排序，同旧版）。
    pub async fn configured_fields(&self, source_id: &str) -> anyhow::Result<Vec<String>> {
        Ok(self.load(source_id).await?.into_keys().collect())
    }

    /// 合并写入：给出的字段覆盖，空值删除该字段，未提及的保留；合并后为空等价于清除。界面因此只提交改动的字段。
    pub async fn save(
        &self,
        source_id: &str,
        values: BTreeMap<String, String>,
    ) -> anyhow::Result<()> {
        let key = credential_key_of(source_id)?;
        // 变更函数返回 None 表示不改：合并后为空时另行删除
        let empty = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let emptied = empty.clone();
        self.provider
            .modify_record(
                &key,
                Box::new(move |current| {
                    async move {
                        let mut merged = match current {
                            Some(CredentialRecord::Grant { payload }) => fields_of(&payload),
                            _ => BTreeMap::new(),
                        };
                        for (field, value) in values {
                            if value.is_empty() {
                                merged.remove(&field);
                            } else {
                                merged.insert(field, value);
                            }
                        }
                        emptied.store(merged.is_empty(), std::sync::atomic::Ordering::Relaxed);
                        Ok((!merged.is_empty()).then(|| CredentialRecord::Grant {
                            payload: serde_json::to_value(merged).expect("serializable"),
                        }))
                    }
                    .boxed()
                }),
            )
            .await?;
        if empty.load(std::sync::atomic::Ordering::Relaxed) {
            self.provider.delete_record(&key).await?;
        }
        Ok(())
    }

    pub async fn clear(&self, source_id: &str) -> anyhow::Result<()> {
        self.provider
            .delete_record(&credential_key_of(source_id)?)
            .await
    }
}
