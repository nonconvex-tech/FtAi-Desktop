//! 同一数据目录只由持有 daemon 锁的宿主写入。一个写者串行更新注册与激活指针，
//! 两者一次提交；不会出现 A 的 client_id 配上 B 的刷新令牌的中间状态。
use std::path::PathBuf;
use std::sync::Arc;

use base64::{Engine, engine::general_purpose::STANDARD};
use ftai_atomic_write::{WriteOptions, write_file_atomic};
use ftai_plugin_credentials_keyring::{CredentialKey, CredentialProvider, CredentialRecord};
use ring::aead::{AES_256_GCM, Aad, LessSafeKey, Nonce, UnboundKey};
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::oauth::{Grant, ISSUER, Tokens};
use crate::{Account, AccountState, Issue};

#[derive(Clone, Serialize, Deserialize)]
pub(super) struct Registration {
    // 界面只使用本机随机 id，不能反推出账户标识。注册身份由 issuer + sub + client_id 确定。
    pub id: String,
    pub issuer: String,
    pub sub: String,
    pub client_id: String,
    email: Option<String>,
    pub tokens: Option<Tokens>,
    pub pause: Option<Issue>,
}

impl Registration {
    pub fn state(&self) -> AccountState {
        match (&self.tokens, self.pause) {
            (None, Some(Issue::Expired)) => AccountState::Expired,
            (None, _) => AccountState::SignedOut,
            (Some(tokens), _) if !tokens.has_direct_scope() => AccountState::IdentityOnly,
            (_, Some(Issue::Limited)) => AccountState::Limited,
            (_, Some(Issue::Restricted | Issue::Permission)) => AccountState::Restricted,
            _ => AccountState::Authorized,
        }
    }

    pub fn view(&self) -> Account {
        Account {
            id: self.id.clone(),
            label: self.id[..8].to_uppercase(),
            email: self.email.clone(),
            state: self.state(),
        }
    }
}

#[derive(Clone, Serialize, Deserialize)]
pub(super) struct Registrations {
    pub host_id: String,
    pub current: Option<String>,
    pub accounts: Vec<Registration>,
}

impl Default for Registrations {
    fn default() -> Self {
        Self {
            host_id: Uuid::new_v4().urn().to_string(),
            current: None,
            accounts: vec![],
        }
    }
}

impl Registrations {
    pub fn find(&self, id: &str) -> Result<&Registration, Issue> {
        self.accounts
            .iter()
            .find(|account| account.id == id)
            .ok_or(Issue::Identity)
    }

    pub fn change(&mut self, id: &str) -> Result<&mut Registration, Issue> {
        self.accounts
            .iter_mut()
            .find(|account| account.id == id)
            .ok_or(Issue::Identity)
    }

    /// 只有已通过签名、受众和 nonce 校验的 Grant 才能进入这里。新增不能接管已有注册；
    /// 显式重登既要绑定原应用，也要绑定原主体，不能拿相同邮箱或相同主体合并工作区。
    pub fn accept(&mut self, selected: Option<&str>, grant: Grant) -> Result<String, Issue> {
        let id = if let Some(id) = selected {
            let previous = self.find(id)?;
            if previous.issuer != ISSUER
                || previous.sub != grant.sub
                || previous.client_id != grant.client_id
            {
                return Err(Issue::Identity);
            }
            previous.id.clone()
        } else {
            if self
                .accounts
                .iter()
                .any(|account| account.client_id == grant.client_id)
            {
                return Err(Issue::Identity);
            }
            Uuid::new_v4().to_string()
        };
        let next = Registration {
            id: id.clone(),
            issuer: ISSUER.to_owned(),
            sub: grant.sub,
            client_id: grant.client_id,
            email: grant.email,
            tokens: Some(grant.tokens),
            pause: None,
        };
        if selected.is_some() {
            *self.change(&id)? = next;
        } else {
            self.accounts.push(next);
        }
        Ok(id)
    }
}

// Windows 凭据管理器单条容量不足以存下三枚 OAuth 令牌。钥匙串只保存本安装独有的
// 256 位密钥（开发版沿用受限文件凭据），各注册记录及其索引一起认证加密、原子替换。
// 插件空间中的原生作用域与 TS 插件按包名散列的作用域不相交，也不提供可共享的引用。
const FORMAT: &[u8] = b"ftai.chatgpt.registrations.v1";
const NONCE_LEN: usize = 12;

pub(super) struct Vault {
    file: PathBuf,
    credentials: Arc<dyn CredentialProvider>,
    key: Option<LessSafeKey>,
}

impl Vault {
    pub fn new(home: PathBuf, credentials: Arc<dyn CredentialProvider>) -> Self {
        Self {
            file: home.join("chatgpt").join("registrations.v1"),
            credentials,
            key: None,
        }
    }

    async fn key(&mut self, create: bool) -> Result<&LessSafeKey, Issue> {
        if self.key.is_none() {
            let address = CredentialKey::new("chatgpt", "vault").map_err(|_| Issue::Storage)?;
            let current = if create {
                self.credentials
                    .modify_record(
                        &address,
                        Box::new(|existing| {
                            Box::pin(async move {
                                if existing.is_some() {
                                    return Ok(None);
                                }
                                let mut bytes = [0u8; 32];
                                SystemRandom::new()
                                    .fill(&mut bytes)
                                    .map_err(|_| anyhow::anyhow!("key generation failed"))?;
                                Ok(Some(CredentialRecord::Grant {
                                    payload: STANDARD.encode(bytes).into(),
                                }))
                            })
                        }),
                    )
                    .await
            } else {
                self.credentials.read_record(&address).await
            }
            .map_err(|_| Issue::Storage)?;
            let Some(CredentialRecord::Grant { payload }) = current else {
                return Err(Issue::Storage);
            };
            let raw = STANDARD
                .decode(payload.as_str().ok_or(Issue::Storage)?)
                .map_err(|_| Issue::Storage)?;
            self.key = Some(LessSafeKey::new(
                UnboundKey::new(&AES_256_GCM, &raw).map_err(|_| Issue::Storage)?,
            ));
        }
        self.key.as_ref().ok_or(Issue::Storage)
    }

    pub async fn load(&mut self) -> Result<Registrations, Issue> {
        let mut bytes = match std::fs::read(&self.file) {
            // 从未使用时不访问钥匙串，也不为所有桌面用户创建密钥。
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                return Ok(Registrations::default());
            }
            result => result.map_err(|_| Issue::Storage)?,
        };
        let (nonce, data) = bytes
            .split_at_mut_checked(NONCE_LEN)
            .ok_or(Issue::Storage)?;
        let nonce = Nonce::try_assume_unique_for_key(nonce).map_err(|_| Issue::Storage)?;
        let plaintext = self
            .key(false)
            .await?
            .open_in_place(nonce, Aad::from(FORMAT), data)
            .map_err(|_| Issue::Storage)?;
        let book: Registrations = serde_json::from_slice(plaintext).map_err(|_| Issue::Storage)?;
        if book
            .accounts
            .iter()
            .any(|a| a.issuer != ISSUER || Uuid::parse_str(&a.id).is_err())
            || book
                .current
                .as_ref()
                .is_some_and(|id| book.find(id).is_err())
        {
            return Err(Issue::Storage);
        }
        Ok(book)
    }

    pub async fn save(&mut self, book: &Registrations) -> Result<(), Issue> {
        let mut nonce = [0u8; NONCE_LEN];
        SystemRandom::new()
            .fill(&mut nonce)
            .map_err(|_| Issue::Storage)?;
        let mut data = serde_json::to_vec(book).map_err(|_| Issue::Storage)?;
        self.key(true)
            .await?
            .seal_in_place_append_tag(
                Nonce::assume_unique_for_key(nonce),
                Aad::from(FORMAT),
                &mut data,
            )
            .map_err(|_| Issue::Storage)?;
        let encoded = [nonce.as_slice(), &data].concat();
        write_file_atomic(
            &self.file,
            &encoded,
            WriteOptions {
                mode: 0o600,
                dir_mode: Some(0o700),
            },
        )
        .map_err(|_| Issue::Storage)
    }
}
