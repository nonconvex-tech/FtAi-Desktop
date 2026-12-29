//! 界面用的接口：凭据此刻存不存得下（`credentialStore.watch`），存不下时怎么办。凭据存在文件里的（开发版、命令行安装包）总是存得下。
//! 都不对远程控制的控制端放开。

use std::sync::Arc;

use ftai_framework::Context;
use ftai_remote::{REMOTE, RemoteError};
use tokio::sync::watch;

use crate::keyring::KeyringProvider;
use crate::store::{CredentialStore, StoreState};

/// 没有宿主协议时（测试）不登记。
pub(crate) fn register(
    ctx: &Context,
    store: Option<(Arc<CredentialStore>, [Arc<KeyringProvider>; 2])>,
) -> anyhow::Result<()> {
    let Some(remote) = ctx.get(REMOTE) else {
        return Ok(());
    };
    // 没有存放处的一直是「存得下」；发送端留着，订阅才不会随即结束
    let always = watch::Sender::new(StoreState::Saved);
    let states = match &store {
        Some((store, _)) => store.subscribe(),
        None => always.subscribe(),
    };
    remote.stream(ctx, "credentialStore.watch", move |(): ()| {
        let _ = &always;
        futures::stream::unfold((states.clone(), true), |(mut states, first)| async move {
            if !first {
                states.changed().await.ok()?;
            }
            let state = *states.borrow_and_update();
            Some((Ok::<_, RemoteError>(state), (states, false)))
        })
    })?;
    let Some((store, providers)) = store else {
        return Ok(());
    };
    let owned = store.clone();
    remote.call(ctx, "credentialStore.retry", move |(): ()| {
        let store = owned.clone();
        async move { store.retry().await.map_err(RemoteError::from) }
    })?;
    let owned = store.clone();
    remote.call(ctx, "credentialStore.impact", move |(): ()| {
        let store = owned.clone();
        async move { Ok::<_, RemoteError>(store.impact().await) }
    })?;
    remote.call(ctx, "credentialStore.startOver", move |(): ()| {
        let (store, providers) = (store.clone(), providers.clone());
        async move {
            store.start_over().await.map_err(RemoteError::from)?;
            for provider in &providers {
                if let Err(error) = provider.prune_index().await {
                    tracing::warn!("cannot prune the credential index: {error:#}");
                }
            }
            Ok::<_, RemoteError>(())
        }
    })
}
