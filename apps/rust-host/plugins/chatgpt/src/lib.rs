//! ChatGPT 订阅：仅在本机桌面注册，凭据和授权过程不跨过 Rust 宿主边界。
mod account;
mod browser;
mod models;
mod oauth;
mod vault;
mod view;

use std::path::PathBuf;
use std::sync::Arc;

use ftai_ext::ModelRoute;
use ftai_framework::{Context, PluginSpec};
use ftai_llm::routes::LLM;
use ftai_plugin_credentials_keyring::{PLUGIN_CREDENTIALS, StoreRestored};
use ftai_plugin_network::FTAI_NETWORK;
use ftai_remote::{REMOTE, Remote, RemoteError};
use serde::Deserialize;
use tokio::sync::{mpsc, oneshot, watch};

use account::{Action, Message, Sender, Session, Source};
pub use view::{Account, AccountState, Issue, Model, Status};

const PROVIDER: &str = "chatgpt";

#[derive(Deserialize)]
struct Config {
    home: PathBuf,
}

#[derive(Deserialize)]
struct Select {
    id: String,
}

#[derive(Deserialize)]
struct SignIn {
    id: Option<String>,
}

fn register(
    ctx: &Context,
    remote: &Remote,
    send: Sender,
    status: watch::Receiver<Status>,
) -> anyhow::Result<()> {
    let calls = remote.desktop();
    let current = status.clone();
    calls.call(ctx, "subscription.chatgpt.status", move |(): ()| {
        let snapshot = current.borrow().clone();
        async move { Ok(snapshot) }
    })?;
    calls.stream(ctx, "subscription.chatgpt.watch", move |(): ()| {
        futures::stream::unfold((status.clone(), true), |(mut status, first)| async move {
            if !first && status.changed().await.is_err() {
                return None;
            }
            let snapshot = status.borrow_and_update().clone();
            Some((Ok(snapshot), (status, false)))
        })
    })?;
    fn action<P>(
        send: &Sender,
        command: fn(P) -> Action,
    ) -> impl Fn(P) -> futures::future::BoxFuture<'static, Result<Status, RemoteError>> + use<P>
    {
        let send = send.clone();
        move |params| {
            let (reply, receive) = oneshot::channel();
            let _ = send.send(Message::Action(command(params), reply));
            Box::pin(async move {
                receive
                    .await
                    .map_err(|_| RemoteError::new("unavailable", "Subscription disconnected"))
            })
        }
    }
    calls.call(
        ctx,
        "subscription.chatgpt.signIn",
        action(&send, |p: SignIn| Action::SignIn(p.id)),
    )?;
    calls.call(
        ctx,
        "subscription.chatgpt.cancel",
        action(&send, |()| Action::Cancel),
    )?;
    calls.call(
        ctx,
        "subscription.chatgpt.refresh",
        action(&send, |()| Action::Refresh),
    )?;
    calls.call(
        ctx,
        "subscription.chatgpt.switchAccount",
        action(&send, |p: Select| Action::Switch(p.id)),
    )?;
    calls.call(
        ctx,
        "subscription.chatgpt.signOut",
        action(&send, |p: Select| Action::SignOut(p.id)),
    )
}

pub fn plugin() -> PluginSpec {
    PluginSpec::new(PROVIDER, |ctx: Context, config: Config| async move {
        let remote = ctx
            .get(REMOTE)
            .ok_or_else(|| anyhow::anyhow!("remote unavailable"))?;
        let routes = ctx
            .get(LLM)
            .ok_or_else(|| anyhow::anyhow!("llm unavailable"))?;
        let credentials = ctx
            .get(PLUGIN_CREDENTIALS)
            .ok_or_else(|| anyhow::anyhow!("credentials unavailable"))?;
        let network = ctx
            .get(FTAI_NETWORK)
            .ok_or_else(|| anyhow::anyhow!("network unavailable"))?;
        let (send, inbox) = mpsc::unbounded_channel();
        let (status, snapshots) = watch::channel(Status {
            loading: true,
            ..Status::default()
        });
        let source = Arc::new(Source {
            generation: 0,
            send: send.clone(),
            network,
        });
        // 保留名称，不把空目录当作可用路由。插件退出由 Context 撤回路由和所有监听。
        let route = routes.register_subscription(
            &ctx,
            ModelRoute {
                provider: PROVIDER.into(),
                display_name: "ChatGPT".into(),
                models: vec![],
            },
            source.clone(),
        )?;
        // 凭据的存放处又能用了：重读登录记录
        let returning = send.clone();
        ctx.on::<StoreRestored, _, _>(move |()| {
            let (reply, _) = oneshot::channel();
            let _ = returning.send(Message::Action(Action::Refresh, reply));
            async {}
        });
        register(&ctx, &remote, send, snapshots)?;
        let session = Session::new(
            ctx.clone(),
            vault::Vault::new(config.home, credentials),
            route,
            source,
            status,
        );
        ctx.spawn(session.run(inbox, routes.loading()));
        Ok(())
    })
    .inject(&[
        REMOTE.name(),
        LLM.name(),
        PLUGIN_CREDENTIALS.name(),
        FTAI_NETWORK.name(),
    ])
}
