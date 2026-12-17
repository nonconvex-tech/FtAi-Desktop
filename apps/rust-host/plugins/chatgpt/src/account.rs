//! 每个宿主一个账号写者。登录在独立可取消的任务中等浏览器；切换、刷新、退出与取凭据
//! 顺序提交。即使原始调用方断开，已经开始的 refresh 也会把轮换后的整组凭据写完。
#[cfg(test)]
mod tests;

use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use ftai_ext::{ModelApi, ModelSpec, RouteCredentials};
use ftai_framework::Context;
use ftai_llm::routes::{CredentialSource, RouteHandle, RouteLoading};
use ftai_llm::{ErrorCode, LlmError};
use ftai_plugin_network::FtaiNetwork;
use futures::future::BoxFuture;
use tokio::sync::{mpsc, oneshot, watch};
use tokio_util::sync::CancellationToken;

use crate::oauth::{self, Grant, Login, Tokens};
use crate::vault::{Registrations, Vault};
use crate::{AccountState, Issue, Model, PROVIDER, Status, browser, models};

pub(super) enum Action {
    SignIn(Option<String>),
    Cancel,
    Refresh,
    Switch(String),
    SignOut(String),
}

pub(super) enum Message {
    Action(Action, oneshot::Sender<Status>),
    Authorized(u64, Result<Grant, Issue>),
    Access(u64, oneshot::Sender<Result<String, Issue>>),
    Failure(u64, Issue),
}

pub(super) type Sender = mpsc::UnboundedSender<Message>;

/// 一个已开始的任务只认其启动时的授权代次。轮换令牌不换代，切号、退出、重新授权
/// 和暂停则全部换代；旧流晚到的失败也不能停掉新的账号。
pub(super) struct Source {
    pub generation: u64,
    pub send: Sender,
    pub network: Arc<FtaiNetwork>,
}

impl CredentialSource for Source {
    fn credentials(
        &self,
        provider: &str,
        api: ModelApi,
    ) -> BoxFuture<'static, Result<RouteCredentials, LlmError>> {
        let valid = provider == PROVIDER && api == ModelApi::OpenaiResponses;
        let send = self.send.clone();
        let generation = self.generation;
        Box::pin(async move {
            let missing = || {
                LlmError::new(
                    ErrorCode::MissingCredential,
                    "Subscription is not available for this task",
                )
            };
            if !valid {
                return Err(missing());
            }
            let (tx, rx) = oneshot::channel();
            send.send(Message::Access(generation, tx))
                .map_err(|_| missing())?;
            let token = rx
                .await
                .map_err(|_| missing())?
                .map_err(|issue| match issue {
                    Issue::Limited => LlmError::new(ErrorCode::Quota, "Subscription usage paused"),
                    Issue::Network | Issue::Unavailable => {
                        LlmError::new(ErrorCode::Server, "Subscription service unavailable")
                    }
                    _ => missing(),
                })?;
            Ok(RouteCredentials {
                base_url: models::API.into(),
                api_key: Some(token),
                headers: Default::default(),
            })
        })
    }

    fn client(&self) -> Option<reqwest::Client> {
        Some(self.network.no_redirect_client())
    }

    fn on_failure(&self, error: &LlmError) {
        if let Some(issue) = models::failure(error) {
            let _ = self.send.send(Message::Failure(self.generation, issue));
        }
    }
}

impl From<oauth::Error> for Issue {
    fn from(error: oauth::Error) -> Self {
        match error {
            oauth::Error::Listener | oauth::Error::InvalidCallback | oauth::Error::InvalidGrant => {
                Self::Callback
            }
            oauth::Error::Timeout => Self::Timeout,
            oauth::Error::Denied => Self::Denied,
            oauth::Error::InvalidIdentity => Self::Identity,
            oauth::Error::InvalidClient => Self::Client,
            oauth::Error::InvalidRefresh => Self::Expired,
            oauth::Error::Network => Self::Network,
            oauth::Error::Protocol => Self::Unavailable,
        }
    }
}

struct Pending {
    attempt: u64,
    selected: Option<String>,
    cancel: CancellationToken,
}

pub(super) struct Session {
    ctx: Context,
    vault: Vault,
    loaded: bool,
    book: Registrations,
    route: RouteHandle,
    source: Arc<Source>,
    models: Vec<ModelSpec>,
    status: watch::Sender<Status>,
    next_attempt: u64,
    pending: Option<Pending>,
}

impl Session {
    pub fn new(
        ctx: Context,
        vault: Vault,
        route: RouteHandle,
        source: Arc<Source>,
        status: watch::Sender<Status>,
    ) -> Self {
        Self {
            ctx,
            vault,
            loaded: false,
            book: Registrations::default(),
            route,
            source,
            models: Vec::new(),
            status,
            next_attempt: 0,
            pending: None,
        }
    }

    fn publish(&self, issue: Option<Issue>, loading: bool) {
        self.status.send_modify(|status| {
            *status = Status {
                revision: status.revision.wrapping_add(1),
                accounts: self.book.accounts.iter().map(|a| a.view()).collect(),
                current_id: self.book.current.clone(),
                models: self.models.iter().map(Model::from).collect(),
                signing_in: self.pending.is_some(),
                issue,
                loading,
            };
        });
    }

    fn publish_route(&mut self, models: Vec<ModelSpec>, invalidate: bool) {
        if invalidate {
            self.source = Arc::new(Source {
                generation: self.source.generation + 1,
                send: self.source.send.clone(),
                network: self.source.network.clone(),
            });
        }
        self.route
            .replace_subscription(models.clone(), self.source.clone());
        self.models = models;
    }

    /// 只有成功恢复或确认首次使用才能写入，不能在钥匙串暂时不可用时以空记录覆盖。
    async fn restore(&mut self) -> Result<(), Issue> {
        self.book = self.vault.load().await?;
        self.loaded = true;
        if let Some(id) = self.book.current.clone() {
            if let Some(pause) = self.book.find(&id)?.pause {
                return Err(pause);
            }
            self.select(id, false).await?;
        }
        Ok(())
    }

    pub async fn run(mut self, mut inbox: mpsc::UnboundedReceiver<Message>, loading: RouteLoading) {
        let result = self.restore().await;
        self.publish(result.err(), false);
        drop(loading);
        self.dispatch(&mut inbox).await;
    }

    async fn dispatch(&mut self, inbox: &mut mpsc::UnboundedReceiver<Message>) {
        while let Some(message) = inbox.recv().await {
            match message {
                Message::Action(action, reply) => {
                    let result = self.act(action).await;
                    self.publish(result.err(), false);
                    let _ = reply.send(self.status.borrow().clone());
                }
                Message::Authorized(attempt, result) => {
                    if self.pending.as_ref().is_none_or(|p| p.attempt != attempt) {
                        continue;
                    }
                    let selected = self.pending.take().unwrap().selected;
                    let result = match result {
                        Ok(grant) => self.accept(selected, grant).await,
                        Err(issue) => Err(issue),
                    };
                    self.publish(result.err(), false);
                }
                Message::Access(generation, reply) => {
                    if reply.is_closed() {
                        continue;
                    }
                    if generation != self.source.generation
                        || self.models.is_empty()
                        || !self.ctx.is_active()
                    {
                        let _ = reply.send(Err(Issue::Permission));
                        continue;
                    }
                    let result = self.access().await;
                    if let Err(issue) = &result {
                        self.publish(Some(*issue), false);
                    }
                    let _ = reply.send(result);
                }
                Message::Failure(generation, issue) => {
                    if generation != self.source.generation {
                        continue;
                    }
                    let problem = self.fail(issue).await.err().unwrap_or(issue);
                    self.publish(Some(problem), false);
                }
            }
        }
    }

    async fn act(&mut self, action: Action) -> Result<(), Issue> {
        if !self.loaded {
            self.restore().await?;
        }
        match action {
            Action::Cancel => {
                if let Some(pending) = self.pending.take() {
                    pending.cancel.cancel();
                }
                Ok(())
            }
            Action::SignOut(id) => {
                if let Some(pending) = self.pending.take() {
                    pending.cancel.cancel();
                }
                self.sign_out(id).await
            }
            _ if self.pending.is_some() => Err(Issue::Busy),
            Action::SignIn(id) => self.sign_in(id).await,
            // 切换和刷新都是用户主动操作。只有重新取得账号目录后才解除暂停。
            Action::Switch(id) => self.select(id, true).await,
            Action::Refresh => {
                let Some(id) = self.book.current.clone() else {
                    return Ok(());
                };
                self.select(id, true).await
            }
        }
    }

    async fn sign_in(&mut self, selected: Option<String>) -> Result<(), Issue> {
        let prior = selected
            .as_deref()
            .map(|id| self.book.find(id))
            .transpose()?;
        // 首次授权前持久化 host id，即使用户中途取消，下一次仍是同一台设备。
        self.vault.save(&self.book).await?;
        let mut login = Login::begin(
            &self.source.network.no_redirect_client(),
            &self.book.host_id,
            prior.map(|p| p.client_id.as_str()),
        )
        .await?;
        if let Some(previous) = prior.and_then(|p| p.tokens.as_ref()) {
            login = login.with_previous(previous);
        }
        let cancel = CancellationToken::new();
        self.next_attempt += 1;
        let attempt = self.next_attempt;
        self.pending = Some(Pending {
            attempt,
            selected,
            cancel: cancel.clone(),
        });
        let send = self.source.send.clone();
        self.ctx.spawn(async move {
            // 有的系统启动器会等浏览器退出，监听与启动必须并行。
            let start = browser::launch(login.url().to_owned());
            let finish = login.finish();
            tokio::pin!(finish);
            let flow = async {
                tokio::select! {
                    result = start => { result?; finish.await.map_err(Issue::from) },
                    result = &mut finish => result.map_err(Issue::from),
                }
            };
            tokio::select! {
                biased;
                _ = cancel.cancelled() => {},
                result = flow => { let _ = send.send(Message::Authorized(attempt, result)); }
            }
        });
        Ok(())
    }

    async fn accept(&mut self, selected: Option<String>, grant: Grant) -> Result<(), Issue> {
        let mut next = self.book.clone();
        let id = next.accept(selected.as_deref(), grant)?;
        // 新账号在目录拉取成功前不能顶掉仍可用的旧账号。仅有身份的授权也应保留供用户补授。
        if next.current.is_none() {
            next.current = Some(id.clone());
        }
        self.vault.save(&next).await?;
        self.book = next;
        if self.book.current.as_ref() == Some(&id) {
            self.publish_route(vec![], true);
        }
        self.publish(None, true);
        self.select(id, false).await
    }

    async fn sign_out(&mut self, id: String) -> Result<(), Issue> {
        self.book.find(&id)?;
        if self.book.current.as_ref() == Some(&id) {
            self.publish_route(vec![], true);
            self.book.current = None;
        }
        let account = self.book.change(&id)?;
        let client_id = account.client_id.clone();
        let tokens = account.tokens.take();
        account.pause = None;
        self.publish(None, true);
        // 先使本机重启后也无法继续使用；只在内存中保留用于撤销的最后一份，失败也不恢复。
        let saved = self.vault.save(&self.book).await;
        let mut result = Ok(());
        if let Some(tokens) = tokens {
            result = oauth::revoke(
                &self.source.network.no_redirect_client(),
                &client_id,
                &tokens,
            )
            .await
            .map_err(|_| Issue::Revocation);
        }
        saved.and(result)
    }

    async fn access(&mut self) -> Result<String, Issue> {
        let id = self.book.current.clone().ok_or(Issue::Permission)?;
        if self.book.find(&id)?.state() != AccountState::Authorized {
            return Err(Issue::Permission);
        }
        self.fresh_token(&id).await
    }

    async fn fresh_token(&mut self, id: &str) -> Result<String, Issue> {
        let account = self.book.find(id)?;
        let previous = account.tokens.as_ref().ok_or(Issue::Expired)?;
        if !previous.has_direct_scope() {
            return Err(Issue::Permission);
        }
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| Issue::Client)?
            .as_secs() as i64;
        if previous.expires_at > now + 60 {
            return Ok(previous.access_token.clone());
        }
        let replacement = oauth::refresh(
            &self.source.network.no_redirect_client(),
            &account.client_id,
            &account.sub,
            previous,
        )
        .await;
        self.rotated(id, replacement).await
    }

    async fn rotated(
        &mut self,
        id: &str,
        replacement: Result<Tokens, oauth::Error>,
    ) -> Result<String, Issue> {
        let account = self.book.change(id)?;
        let result = match replacement {
            Ok(tokens) => {
                let token = tokens
                    .has_direct_scope()
                    .then(|| tokens.access_token.clone());
                account.tokens = Some(tokens);
                token.ok_or(Issue::Permission)
            }
            Err(oauth::Error::InvalidRefresh) => {
                account.tokens = None;
                account.pause = Some(Issue::Expired);
                Err(Issue::Expired)
            }
            Err(error) => return Err(error.into()),
        };
        let saved = self.vault.save(&self.book).await;
        if (result.is_err() || saved.is_err()) && self.book.current.as_deref() == Some(id) {
            self.publish_route(vec![], true);
        }
        saved.and(result)
    }

    async fn select(&mut self, id: String, retry_paused: bool) -> Result<(), Issue> {
        if !retry_paused && let Some(issue) = self.book.find(&id)?.pause {
            return Err(issue);
        }
        let token = self.fresh_token(&id).await?;
        let available =
            match models::discover(&self.source.network.no_redirect_client(), &token).await {
                Ok(models) => models,
                Err(problem) => {
                    if self.book.current.as_ref() == Some(&id) {
                        self.fail(problem).await?;
                    }
                    return Err(problem);
                }
            };
        self.activate(id, available).await
    }

    async fn activate(&mut self, id: String, available: Vec<ModelSpec>) -> Result<(), Issue> {
        let changed = self.book.current.as_ref() != Some(&id);
        if changed || self.book.find(&id)?.pause.is_some() {
            let mut next = self.book.clone();
            next.change(&id)?.pause = None;
            next.current = Some(id);
            self.vault.save(&next).await?;
            self.book = next;
        }
        self.publish_route(available, changed);
        Ok(())
    }

    async fn fail(&mut self, issue: Issue) -> Result<(), Issue> {
        if matches!(
            issue,
            Issue::Limited | Issue::Restricted | Issue::Permission | Issue::NoModels
        ) {
            self.publish_route(vec![], true);
            if issue != Issue::NoModels
                && let Some(id) = self.book.current.clone()
            {
                self.book.change(&id)?.pause = Some(issue);
                self.vault.save(&self.book).await?;
            }
        }
        Ok(())
    }
}
