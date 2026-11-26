//! 设置的「插件权限」，存在数据目录的 `plugins/trust.json`，宿主启动时读，改了当场生效：
//!
//! - 按插件的授权（`grants`，docs/rust-host/plugin-capabilities.md「按插件授权」）：只有危险的能力，按包名记，升级保留，卸载时
//!   删掉（[`Trust::forget`]）。
//!   - 切到完全访问：插件调用时由 Agent 核心问这里（[`ftai_agent::plugin_grants::PluginGrants`]）。没授权时把请求推给桌面端
//!     （`tsPlugins.grantRequests`，不对远程控制的控制端放开），等用户答，最多 [`GRANT_WAIT`]；没有桌面端在等着时直接不放行。
//!   - 代答审批：插件进程桥合并插件的结论时查（[`Trust::granted`]），没授权时审批卡上写明插件的建议，用户在卡上授权
//!     （`tsPlugins.grant`）。
//!   - FTShare 访问令牌（`ftshare.accessToken`，docs/rust-host/plugin-capabilities.md）：同切到完全访问，没授权时问桌面端；令牌随登录的
//!     用户变，所以这一项按插件 × FtAi 用户记（[`PluginGrant::user`]），换用户登录时重新问，另外两项不带用户。
//! - 可信的 Host（`trustedHosts`，默认空）：交给插件 HTTP 的去处（[`PluginWeb`]），宿主转发插件的路由之前，Host 不是本机回环时
//!   查它（crates/host 的 server.rs）。
//!
//! 早先的全局开关 `allowFullAccess` 不再读，不迁移：开过的用户在插件下次要切时再允许一次。文件不在或读不懂时按默认起（读不懂
//! 另记 warn），写法不对的 Host 与授权跳过：失败时收紧，不放宽。

use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use ftai_agent::engine::Engine;
use ftai_agent::plugin_grants::PluginGrants;
use ftai_atomic_write::{WriteOptions, write_file_atomic};
use ftai_ext::{Caller, Capability};
use ftai_framework::Context;
use ftai_remote::{Remote, RemoteError};
use futures::future::BoxFuture;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::{oneshot, watch};
use ts_rs::TS;

use crate::web::{HostPattern, PluginWeb};

/// 等用户答的授权请求最多等这么久，到时按不允许。
pub const GRANT_WAIT: Duration = Duration::from_secs(60);

/// 「插件权限」的设置，也是文件的格式。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PluginTrust {
    /// 用户给插件的授权，按插件名与能力排序；只有危险的能力（[`Capability::dangerous`]）。
    #[serde(default)]
    pub grants: Vec<PluginGrant>,
    /// 可信的 Host，规范化后的写法（小写；`host`、`host:port` 或 `*.example.com`），按添加的顺序。
    #[serde(default)]
    pub trusted_hosts: Vec<String>,
}

/// 一条授权：用户允许这个插件（包名）用这项危险的能力。
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize, TS)]
pub struct PluginGrant {
    pub plugin: String,
    pub capability: Capability,
    /// 给哪位 FtAi 用户（用户 id）：只有随登录的用户而变的能力（[`per_user`]）带，其余为 None。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub user: Option<String>,
}

/// 这项能力的授权按用户记：FTShare 令牌是当前登录用户的，换了用户不能沿用上一位的授权。
pub(crate) fn per_user(capability: Capability) -> bool {
    capability == Capability::FtshareToken
}

impl PluginGrant {
    /// 写法成立：危险的能力，带不带用户与 [`per_user`] 一致。
    fn valid(&self) -> bool {
        self.capability.dangerous() && self.user.is_some() == per_user(self.capability)
    }
}

/// 等用户答的一条授权请求，桌面端按到达的顺序一次弹一个。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct GrantRequest {
    pub id: String,
    /// 发起的插件（包名）。
    pub plugin: String,
    /// 请求的危险能力：切到完全访问，或取 FTShare 令牌。
    pub capability: Capability,
    /// 要切到完全访问的会话；与会话无关的请求（FTShare 令牌）没有。
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub session_id: Option<String>,
}

/// 用户对一条请求的答复：只允许这一次、以后都允许这个插件、拒绝。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
pub enum GrantAnswer {
    Once,
    Always,
    Deny,
}

/// 一条等着的请求：答「以后都允许」时记给 `user`（[`per_user`] 的能力），答复经 `reply` 交回发起方。
struct Pending {
    request: GrantRequest,
    user: Option<String>,
    reply: oneshot::Sender<bool>,
}

const TRUST_FILE: &str = "trust.json";

/// 设置的存取：写进文件成功之后才换上，交给插件 HTTP；授权与请求的答复也在这里。
pub(crate) struct Trust {
    file: PathBuf,
    current: Mutex<PluginTrust>,
    engine: Arc<Engine>,
    web: Option<Arc<PluginWeb>>,
    /// 等用户答的请求，按到达顺序。
    pending: Mutex<Vec<Pending>>,
    /// 等待中的请求推给桌面端；没有订阅者就是没有桌面端在等着。
    requests: watch::Sender<Vec<GrantRequest>>,
    next: AtomicU64,
}

impl Trust {
    /// 读出设置并交出去；插件撤销时收回（清空可信 Host，授权交还，等着的请求按不允许）。
    pub(crate) fn load(
        ctx: &Context,
        engine: Arc<Engine>,
        web: Option<Arc<PluginWeb>>,
    ) -> Arc<Trust> {
        let file = engine.data_home().join("plugins").join(TRUST_FILE);
        let current = read(&file);
        let trust = Arc::new(Trust {
            file,
            current: Mutex::new(PluginTrust::default()),
            engine: engine.clone(),
            web,
            pending: Mutex::new(Vec::new()),
            requests: watch::Sender::new(Vec::new()),
            next: AtomicU64::new(1),
        });
        trust.apply(current);
        // Agent 核心只拿弱引用：它与这里互相持有会让两边都放不掉
        engine.set_plugin_grants(Some(Arc::new(Grants(Arc::downgrade(&trust)))));
        let revoking = trust.clone();
        ctx.effect(move || {
            revoking.engine.set_plugin_grants(None);
            revoking.pending.lock().unwrap().clear();
            revoking.publish();
            revoking.apply(PluginTrust::default());
        });
        trust
    }

    pub(crate) fn snapshot(&self) -> PluginTrust {
        self.current.lock().unwrap().clone()
    }

    /// 用户给过这个插件这项能力；按用户记的能力（[`per_user`]）要给 `user`，只认给这位用户的授权。
    pub(crate) fn granted(&self, plugin: &str, capability: Capability, user: Option<&str>) -> bool {
        self.current.lock().unwrap().grants.iter().any(|grant| {
            grant.plugin == plugin
                && grant.capability == capability
                && grant.user.as_deref() == user
        })
    }

    /// 记下想经 `approval/request` 代答、但没有授权的插件：这次调用弹卡时写明它建议批准。
    pub(crate) fn suggest(&self, session_id: &str, call_id: &str, plugin: &str) {
        self.engine
            .interactions()
            .suggest(session_id, call_id, plugin);
    }

    /// 给插件一项危险的能力（设置页、审批卡上的「以后让它代答」、请求上的「始终允许」）；不是危险的能力，或带不带用户与
    /// [`per_user`] 不符，报 `invalid_params`。
    fn grant(
        &self,
        plugin: &str,
        capability: Capability,
        user: Option<&str>,
    ) -> Result<PluginTrust, RemoteError> {
        let grant = PluginGrant {
            plugin: plugin.to_owned(),
            capability,
            user: user.map(str::to_owned),
        };
        if !grant.valid() {
            return Err(RemoteError::new(
                "invalid_params",
                format!("`{}` cannot be granted this way", capability.name()),
            ));
        }
        self.change(|trust| {
            if !trust.grants.contains(&grant) {
                trust.grants.push(grant);
                trust.grants.sort();
            }
        })
    }

    fn revoke(
        &self,
        plugin: &str,
        capability: Capability,
        user: Option<&str>,
    ) -> Result<PluginTrust, RemoteError> {
        self.change(|trust| {
            trust.grants.retain(|grant| {
                !(grant.plugin == plugin
                    && grant.capability == capability
                    && grant.user.as_deref() == user)
            })
        })
    }

    /// 插件卸载了：去掉它的授权。卸载已经完成，失败只记日志。
    pub(crate) fn forget(&self, plugin: &str) {
        if let Err(error) = self.change(|trust| trust.grants.retain(|grant| grant.plugin != plugin))
        {
            tracing::warn!(plugin, "cannot drop the plugin's grants: {}", error.message);
        }
    }

    /// 插件要用一项还没授权的危险能力：推给桌面端等用户答，答「始终允许」时记给 `user`（[`per_user`] 的能力）。没有桌面端
    /// 在等着时立即不放行；最多等 [`GRANT_WAIT`]，丢掉返回的 future（调用方不等了）时请求随之撤回。
    pub(crate) fn ask(
        self: &Arc<Self>,
        plugin: String,
        capability: Capability,
        session_id: Option<String>,
        user: Option<String>,
    ) -> BoxFuture<'static, bool> {
        if self.requests.receiver_count() == 0 {
            tracing::info!(
                plugin,
                capability = capability.name(),
                "no desktop is watching grant requests"
            );
            return Box::pin(async { false });
        }
        let id = format!("grant-{}", self.next.fetch_add(1, Ordering::Relaxed));
        let (reply, answered) = oneshot::channel();
        let request = GrantRequest {
            id: id.clone(),
            plugin,
            capability,
            session_id,
        };
        self.pending.lock().unwrap().push(Pending {
            request,
            user,
            reply,
        });
        self.publish();
        let withdraw = Withdraw {
            trust: self.clone(),
            id,
        };
        Box::pin(async move {
            let answer = tokio::time::timeout(GRANT_WAIT, answered).await;
            drop(withdraw);
            matches!(answer, Ok(Ok(true)))
        })
    }

    /// 用户答了一条请求；已经撤回（超时、调用方不等了）的什么也不做。
    fn answer(&self, id: &str, answer: GrantAnswer) -> Result<(), RemoteError> {
        let taken = {
            let mut pending = self.pending.lock().unwrap();
            pending
                .iter()
                .position(|pending| pending.request.id == id)
                .map(|index| pending.remove(index))
        };
        let Some(Pending {
            request,
            user,
            reply,
        }) = taken
        else {
            return Ok(());
        };
        // 「始终允许」记下授权后，同一插件对同一能力（记给同一用户）还在排队的请求问的就是这份授权，一并放行，不再逐条弹给用户。
        // 插件并发取用时会同时排上几条；「拒绝」与「仅允许本次」只答这一条。
        let covered = if answer == GrantAnswer::Always {
            self.grant(&request.plugin, request.capability, user.as_deref())
                .map(|_| self.take_covered(&request, user.as_deref()))
        } else {
            Ok(Vec::new())
        };
        self.publish();
        let covered = covered?;
        let _ = reply.send(answer != GrantAnswer::Deny);
        for pending in covered {
            let _ = pending.reply.send(true);
        }
        Ok(())
    }

    /// 从队列里取出与 `request` 同插件、同能力、记给同一用户的请求。
    fn take_covered(&self, request: &GrantRequest, user: Option<&str>) -> Vec<Pending> {
        let mut pending = self.pending.lock().unwrap();
        let (covered, rest) =
            std::mem::take(&mut *pending)
                .into_iter()
                .partition(|waiting: &Pending| {
                    waiting.request.plugin == request.plugin
                        && waiting.request.capability == request.capability
                        && waiting.user.as_deref() == user
                });
        *pending = rest;
        covered
    }

    fn publish(&self) {
        let requests = self
            .pending
            .lock()
            .unwrap()
            .iter()
            .map(|pending| pending.request.clone())
            .collect();
        self.requests.send_replace(requests);
    }

    /// 加一条可信 Host；写法不对报 `invalid_trusted_host`，已有的不重复加。
    fn add_host(&self, host: &str) -> Result<PluginTrust, RemoteError> {
        let pattern = HostPattern::parse(host).ok_or_else(|| {
            RemoteError::new(
                "invalid_trusted_host",
                format!("not a host pattern: {host:?}"),
            )
        })?;
        let text = pattern.to_string();
        self.change(|trust| {
            if !trust.trusted_hosts.contains(&text) {
                trust.trusted_hosts.push(text);
            }
        })
    }

    /// 去掉一条可信 Host（按规范化后的写法比较）；没有这一条时什么都不做。
    fn remove_host(&self, host: &str) -> Result<PluginTrust, RemoteError> {
        let text =
            HostPattern::parse(host).map_or_else(|| host.to_owned(), |pattern| pattern.to_string());
        self.change(|trust| trust.trusted_hosts.retain(|existing| *existing != text))
    }

    /// 改一份、写进文件，成功后换上；写不进去报 `save_failed`，设置不变。
    fn change(&self, edit: impl FnOnce(&mut PluginTrust)) -> Result<PluginTrust, RemoteError> {
        // 读改写在锁里做完，两个窗口同时改不会互相覆盖
        let mut current = self.current.lock().unwrap();
        let mut next = current.clone();
        edit(&mut next);
        if next != *current {
            write(&self.file, &next).map_err(|error| {
                tracing::error!("saving plugin permissions failed: {error:#}");
                RemoteError::new("save_failed", format!("{error:#}"))
            })?;
            *current = next.clone();
            drop(current);
            self.hand_out(&next);
        }
        Ok(next)
    }

    fn apply(&self, trust: PluginTrust) {
        self.hand_out(&trust);
        *self.current.lock().unwrap() = trust;
    }

    fn hand_out(&self, trust: &PluginTrust) {
        if let Some(web) = &self.web {
            web.set_trusted(
                trust
                    .trusted_hosts
                    .iter()
                    .filter_map(|host| HostPattern::parse(host))
                    .collect(),
            );
        }
    }
}

/// 等着的请求不再等（超时、调用方被丢掉）时撤回，桌面端随之收起。
struct Withdraw {
    trust: Arc<Trust>,
    id: String,
}

impl Drop for Withdraw {
    fn drop(&mut self) {
        let removed = {
            let mut pending = self.trust.pending.lock().unwrap();
            let before = pending.len();
            pending.retain(|pending| pending.request.id != self.id);
            pending.len() != before
        };
        if removed {
            self.trust.publish();
        }
    }
}

/// 交给 Agent 核心的授权。
struct Grants(Weak<Trust>);

impl PluginGrants for Grants {
    fn full_access(&self, caller: &Caller, session_id: &str) -> BoxFuture<'static, bool> {
        let Some(trust) = self.0.upgrade() else {
            return Box::pin(async { false });
        };
        // 一方插件不要授权（同凭据）；外部应用里的插件是命令行装的，声明了就算授权（11-09「命令行装插件不弹确认」）
        if caller.first_party || caller.app.is_some() {
            return Box::pin(async { true });
        }
        // 经 `agent.ctx` 的调用不归属插件，没有可以授权的对象
        let Some(plugin) = caller.plugin.clone() else {
            return Box::pin(async { false });
        };
        if trust.granted(&plugin, Capability::PermissionsFullAccess, None) {
            return Box::pin(async { true });
        }
        trust.ask(
            plugin,
            Capability::PermissionsFullAccess,
            Some(session_id.to_owned()),
            None,
        )
    }
}

/// 读出文件；不在时是默认，读不懂时也是默认（记 warn）。写法不对的 Host 与授权去掉，其余规范化、去重。
fn read(file: &std::path::Path) -> PluginTrust {
    let bytes = match std::fs::read(file) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return PluginTrust::default();
        }
        Err(error) => {
            tracing::warn!("reading plugin permissions failed, using the defaults: {error}");
            return PluginTrust::default();
        }
    };
    /// 文件的原样：授权逐条读，一条写错不连累其余的设置。
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Saved {
        #[serde(default)]
        grants: Vec<Value>,
        #[serde(default)]
        trusted_hosts: Vec<String>,
    }
    let saved: Saved = match serde_json::from_slice(&bytes) {
        Ok(saved) => saved,
        Err(error) => {
            tracing::warn!("plugin permissions are unreadable, using the defaults: {error}");
            return PluginTrust::default();
        }
    };
    let mut trusted_hosts = Vec::new();
    for host in &saved.trusted_hosts {
        match HostPattern::parse(host) {
            Some(pattern) => {
                let text = pattern.to_string();
                if !trusted_hosts.contains(&text) {
                    trusted_hosts.push(text);
                }
            }
            None => tracing::warn!(
                host,
                "skipping an invalid trusted host in plugin permissions"
            ),
        }
    }
    let mut grants: Vec<PluginGrant> = saved
        .grants
        .into_iter()
        .filter_map(|grant| match serde_json::from_value::<PluginGrant>(grant) {
            Ok(grant) if grant.valid() => Some(grant),
            _ => {
                tracing::warn!("skipping an invalid grant in plugin permissions");
                None
            }
        })
        .collect();
    grants.sort();
    grants.dedup();
    PluginTrust {
        grants,
        trusted_hosts,
    }
}

fn write(file: &std::path::Path, trust: &PluginTrust) -> anyhow::Result<()> {
    let text = serde_json::to_vec_pretty(trust)?;
    write_file_atomic(
        file,
        &text,
        WriteOptions {
            mode: 0o644,
            dir_mode: None,
        },
    )?;
    Ok(())
}

#[derive(Deserialize)]
struct GrantParams {
    plugin: String,
    capability: Capability,
    /// 按用户记的能力（[`per_user`]）要给。
    #[serde(default)]
    user: Option<String>,
}

#[derive(Deserialize)]
struct HostParams {
    host: String,
}

#[derive(Deserialize)]
struct AnswerParams {
    id: String,
    answer: GrantAnswer,
}

/// 设置页与桌面端的读写，都不对远程控制的控制端放开：
///
/// - `tsPlugins.trust`、`grant`、`revokeGrant`、`addTrustedHost`、`removeTrustedHost`，都答改完的设置；
/// - `tsPlugins.grantRequests`：等用户答的授权请求（切到完全访问、FTShare 令牌），连上时先给一份，之后每次变化给一份；
///   `answerGrantRequest` 答其中一条。
pub(crate) fn register_host_methods(
    ctx: &Context,
    remote: &Remote,
    trust: &Arc<Trust>,
) -> anyhow::Result<()> {
    let reading = trust.clone();
    remote.call(ctx, "tsPlugins.trust", move |(): ()| {
        let snapshot = reading.snapshot();
        async move { Ok::<_, RemoteError>(snapshot) }
    })?;
    let granting = trust.clone();
    remote.call(ctx, "tsPlugins.grant", move |params: GrantParams| {
        let result = granting.grant(&params.plugin, params.capability, params.user.as_deref());
        async move { result }
    })?;
    let revoking = trust.clone();
    remote.call(ctx, "tsPlugins.revokeGrant", move |params: GrantParams| {
        let result = revoking.revoke(&params.plugin, params.capability, params.user.as_deref());
        async move { result }
    })?;
    let adding = trust.clone();
    remote.call(
        ctx,
        "tsPlugins.addTrustedHost",
        move |params: HostParams| {
            let result = adding.add_host(&params.host);
            async move { result }
        },
    )?;
    let removing = trust.clone();
    remote.call(
        ctx,
        "tsPlugins.removeTrustedHost",
        move |params: HostParams| {
            let result = removing.remove_host(&params.host);
            async move { result }
        },
    )?;
    let watched = trust.clone();
    remote.stream(ctx, "tsPlugins.grantRequests", move |(): ()| {
        let changes = watched.requests.subscribe();
        futures::stream::unfold((changes, true), |(mut changes, first)| async move {
            if !first && changes.changed().await.is_err() {
                return None;
            }
            let requests = changes.borrow_and_update().clone();
            Some((Ok::<_, RemoteError>(requests), (changes, false)))
        })
    })?;
    let answering = trust.clone();
    remote.call(
        ctx,
        "tsPlugins.answerGrantRequest",
        move |params: AnswerParams| {
            let result = answering.answer(&params.id, params.answer);
            async move { result }
        },
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn grant(plugin: &str, capability: Capability) -> PluginGrant {
        PluginGrant {
            plugin: plugin.into(),
            capability,
            user: None,
        }
    }

    #[test]
    fn unreadable_files_fall_back_to_the_defaults() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join(TRUST_FILE);
        assert_eq!(read(&file), PluginTrust::default());
        std::fs::write(&file, "{ not json").unwrap();
        assert_eq!(read(&file), PluginTrust::default());
    }

    #[test]
    fn hand_edited_files_are_normalized_and_invalid_entries_skipped() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join(TRUST_FILE);
        // 早先的全局开关不再读；只有危险的能力能授权，写错的一条不连累其余的
        std::fs::write(
            &file,
            r#"{ "allowFullAccess": true,
                 "grants": [
                   { "plugin": "b", "capability": "approval.answer" },
                   { "plugin": "a", "capability": "permissions.full-access" },
                   { "plugin": "a", "capability": "tools.intercept" },
                   { "plugin": "a", "capability": "nope" },
                   { "plugin": "b", "capability": "approval.answer" },
                   { "plugin": "c", "capability": "ftshare.token", "user": "42" },
                   { "plugin": "c", "capability": "ftshare.token" },
                   { "plugin": "b", "capability": "approval.answer", "user": "42" }
                 ],
                 "trustedHosts": ["Hooks.Example.com", "https://x.com/a", "hooks.example.com", "*.trycloudflare.com"] }"#,
        )
        .unwrap();
        assert_eq!(
            read(&file),
            PluginTrust {
                grants: vec![
                    grant("a", Capability::PermissionsFullAccess),
                    grant("b", Capability::ApprovalAnswer),
                    // FTShare 令牌的授权必须带用户，别的不能带
                    PluginGrant {
                        user: Some("42".into()),
                        ..grant("c", Capability::FtshareToken)
                    },
                ],
                trusted_hosts: vec!["hooks.example.com".into(), "*.trycloudflare.com".into()],
            }
        );
    }

    #[test]
    fn written_settings_read_back() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("plugins").join(TRUST_FILE);
        let trust = PluginTrust {
            grants: vec![
                grant("a", Capability::ApprovalAnswer),
                PluginGrant {
                    user: Some("42".into()),
                    ..grant("a", Capability::FtshareToken)
                },
            ],
            trusted_hosts: vec!["a.example.com:8443".into()],
        };
        write(&file, &trust).unwrap();
        assert_eq!(read(&file), trust);
    }
}
