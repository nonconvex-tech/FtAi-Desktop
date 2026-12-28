//! 消息来源的登记处：别的插件把自己掌握的消息登记成来源（`ctx.messageFeeds`），主动助理收下它们、定时来读
//! （内部服务 `ctx.messageFeedRegistry`）。登记处放在宿主，两边不必在同一个插件进程里。
//!
//! - `messageFeeds` 只在有插件收来源（[`MessageFeedRegistryApi::open`]）时提供，随它撤销：没有人收时，来源插件的
//!   `ctx.inject(['messageFeeds'], …)` 一直等着；再次收时来源插件重新登记。
//! - 来源随登记它的插件或进程撤销。读到哪里（游标）由收来源的插件保存，来源回来后接着读。

use std::collections::BTreeMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use ftai_ext::{
    ApiError, Callback, Caller, MESSAGE_FEEDS_API, MessageFeedCall, MessageFeedDeclaration,
    MessageFeedEntry, MessageFeedRegistryApi, MessageFeedsApi, Registration, ReservedFeedIds,
};
use futures::FutureExt;
use futures::future::BoxFuture;
use parking_lot::Mutex;
use serde_json::Value;
use tokio::sync::watch;

/// 一轮读取最多等多久。第一次读一大份归档可能要一阵子；到时算这一轮失败，下一轮再试，不让卡住的来源再也读不了。
const POLL_TIMEOUT: Duration = Duration::from_secs(5 * 60);
/// 取游标与候选时用户在等。
const ASK_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_ID: usize = 64;

/// 内部服务的提供方；正在收来源的那一处在 `current` 里。
#[derive(Default)]
pub(crate) struct MessageFeedRegistry {
    current: Arc<Mutex<Option<Arc<Hub>>>>,
}

/// 一次「收来源」期间登记的来源。
struct Hub {
    reserved: ReservedFeedIds,
    feeds: Mutex<BTreeMap<u64, Feed>>,
    changed: watch::Sender<()>,
}

struct Feed {
    declaration: MessageFeedDeclaration,
    callback: Callback,
}

impl Hub {
    fn entries(&self) -> Vec<MessageFeedEntry> {
        self.feeds
            .lock()
            .iter()
            .map(|(registration, feed)| MessageFeedEntry {
                registration: *registration,
                feed: feed.declaration.clone(),
            })
            .collect()
    }

    fn check(&self, id: &str) -> Result<(), ApiError> {
        let valid = id.len() <= MAX_ID
            && id.starts_with(|first: char| first.is_ascii_lowercase() || first.is_ascii_digit())
            && id
                .bytes()
                .all(|byte| matches!(byte, b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_'));
        if !valid {
            return Err(ApiError::new(
                "message-feeds/invalid-id",
                format!("invalid feed id: {id}"),
            ));
        }
        let ReservedFeedIds { ids, prefixes } = &self.reserved;
        if ids.iter().any(|reserved| reserved == id)
            || prefixes.iter().any(|prefix| id.starts_with(prefix))
        {
            return Err(ApiError::new(
                "message-feeds/reserved",
                format!("feed id is reserved: {id}"),
            ));
        }
        Ok(())
    }
}

/// 给来源插件的 `messageFeeds`。
struct Feeds(Arc<Hub>);

impl MessageFeedsApi for Feeds {
    fn register(
        &self,
        registration: &Registration,
        feed: MessageFeedDeclaration,
    ) -> anyhow::Result<()> {
        static NEXT: AtomicU64 = AtomicU64::new(1);
        // 外部应用只能碰它自己建的会话，它的消息不进用户的主动助理
        if registration.caller.app.is_some() {
            return Err(ApiError::new(
                "forbidden",
                "message feeds are not available to external apps",
            )
            .into());
        }
        self.0.check(&feed.id)?;
        let id = NEXT.fetch_add(1, Ordering::Relaxed);
        {
            let mut feeds = self.0.feeds.lock();
            if feeds.values().any(|other| other.declaration.id == feed.id) {
                return Err(ApiError::new(
                    "message-feeds/duplicate",
                    format!("feed id already registered: {}", feed.id),
                )
                .into());
            }
            feeds.insert(
                id,
                Feed {
                    declaration: feed,
                    callback: registration.callback.clone(),
                },
            );
        }
        self.0.changed.send_replace(());
        let hub = self.0.clone();
        registration.scope.effect(move || {
            hub.feeds.lock().remove(&id);
            hub.changed.send_replace(());
        });
        Ok(())
    }
}

impl MessageFeedRegistry {
    /// 经来源插件的回调问一次。丢掉返回的 future 时来源那边收到取消信号。
    fn ask(
        &self,
        registration: u64,
        call: MessageFeedCall,
        timeout: Duration,
    ) -> BoxFuture<'static, anyhow::Result<Value>> {
        let callback = self.current.lock().as_ref().and_then(|hub| {
            let feeds = hub.feeds.lock();
            Some(feeds.get(&registration)?.callback.clone())
        });
        async move {
            let callback = callback.ok_or_else(|| {
                ApiError::new("message-feeds/gone", "this feed is no longer registered")
            })?;
            tokio::time::timeout(timeout, callback(serde_json::to_value(call)?))
                .await
                .map_err(|_| {
                    ApiError::new("message-feeds/timeout", "the feed did not answer in time")
                })?
        }
        .boxed()
    }
}

impl MessageFeedRegistryApi for MessageFeedRegistry {
    fn open(&self, registration: &Registration, reserved: ReservedFeedIds) -> anyhow::Result<()> {
        let hub = Arc::new(Hub {
            reserved,
            feeds: Mutex::default(),
            changed: watch::Sender::new(()),
        });
        // 已经有插件在收时在这里失败，不动原来的那一处
        registration.scope.provide(
            MESSAGE_FEEDS_API,
            Arc::new(Feeds(hub.clone())) as Arc<dyn MessageFeedsApi>,
        )?;
        *self.current.lock() = Some(hub.clone());
        let current = self.current.clone();
        let closing = hub.clone();
        registration.scope.effect(move || {
            let mut current = current.lock();
            if current
                .as_ref()
                .is_some_and(|open| Arc::ptr_eq(open, &closing))
            {
                *current = None;
            }
        });
        // 一次只送一份、送完再看有没有新的变化：收到的总是按先后的全量，连续的变化合成一次
        let callback = registration.callback.clone();
        let mut changes = hub.changed.subscribe();
        registration.scope.spawn(async move {
            loop {
                changes.borrow_and_update();
                let sent = match serde_json::to_value(hub.entries()) {
                    Ok(entries) => callback(entries).await.map(drop),
                    Err(error) => Err(error.into()),
                };
                if let Err(error) = sent {
                    tracing::warn!("delivering the message feeds failed: {error:#}");
                }
                if changes.changed().await.is_err() {
                    return;
                }
            }
        });
        Ok(())
    }

    fn poll(
        &self,
        _caller: &Caller,
        feed: u64,
        cursor: Value,
        options: BTreeMap<String, Vec<String>>,
    ) -> BoxFuture<'static, anyhow::Result<Value>> {
        self.ask(
            feed,
            MessageFeedCall::Poll { cursor, options },
            POLL_TIMEOUT,
        )
    }

    fn since(
        &self,
        _caller: &Caller,
        feed: u64,
        at: f64,
    ) -> BoxFuture<'static, anyhow::Result<Value>> {
        self.ask(feed, MessageFeedCall::Since { at }, ASK_TIMEOUT)
    }

    fn choices(
        &self,
        _caller: &Caller,
        feed: u64,
        key: String,
    ) -> BoxFuture<'static, anyhow::Result<Value>> {
        self.ask(feed, MessageFeedCall::Choices { key }, ASK_TIMEOUT)
    }
}

#[cfg(test)]
mod tests {
    use ftai_framework::{App, Context};
    use futures::StreamExt;
    use serde_json::json;
    use tokio::sync::mpsc;

    use super::*;

    fn registration(scope: Context, app: Option<&str>, callback: Callback) -> Registration {
        Registration {
            scope,
            caller: Caller {
                app: app.map(str::to_owned),
                ..Caller::host()
            },
            callback,
            stream: Arc::new(|_| futures::stream::empty().boxed()),
            pull: Arc::new(|_| futures::stream::empty().boxed()),
        }
    }

    fn feed(id: &str) -> MessageFeedDeclaration {
        MessageFeedDeclaration {
            id: id.into(),
            rewindable: false,
            info: json!({ "name": id }),
        }
    }

    fn echo() -> Callback {
        Arc::new(|call| async move { Ok(call) }.boxed())
    }

    fn code(result: anyhow::Result<impl Sized>) -> &'static str {
        let error = result.err().expect("the call fails");
        error.downcast::<ApiError>().expect("a stable code").code
    }

    /// 收来源的那一侧：打开登记处，返回收到的清单。
    fn open(
        registry: &MessageFeedRegistry,
        scope: Context,
    ) -> mpsc::UnboundedReceiver<Vec<MessageFeedEntry>> {
        let (sender, lists) = mpsc::unbounded_channel();
        let callback: Callback = Arc::new(move |entries| {
            let _ = sender.send(serde_json::from_value(entries).unwrap());
            async { Ok(Value::Null) }.boxed()
        });
        let reserved = ReservedFeedIds {
            ids: vec!["git".into()],
            prefixes: vec!["inbox-".into()],
        };
        registry
            .open(&registration(scope, None, callback), reserved)
            .unwrap();
        lists
    }

    #[tokio::test]
    async fn feeds_are_offered_only_while_someone_collects_them() {
        let app = App::new();
        let registry = MessageFeedRegistry::default();
        assert!(app.context().get(MESSAGE_FEEDS_API).is_none());

        let collector = app.context().child("collector");
        let mut lists = open(&registry, collector.clone());
        assert!(lists.recv().await.unwrap().is_empty());
        let feeds = app.context().get(MESSAGE_FEEDS_API).unwrap();

        let source = app.context().child("source");
        feeds
            .register(&registration(source.clone(), None, echo()), feed("mail"))
            .unwrap();
        let entries = lists.recv().await.unwrap();
        assert_eq!(entries[0].feed, feed("mail"));
        let id = entries[0].registration;
        let answer = registry.since(&Caller::host(), id, 5.0).await.unwrap();
        assert_eq!(answer, json!({ "type": "since", "at": 5.0 }));

        source.dispose();
        assert!(lists.recv().await.unwrap().is_empty());
        let gone = registry.since(&Caller::host(), id, 5.0).await;
        assert_eq!(code(gone), "message-feeds/gone");

        collector.dispose();
        assert!(app.context().get(MESSAGE_FEEDS_API).is_none());
    }

    #[tokio::test]
    async fn unusable_ids_are_refused() {
        let app = App::new();
        let registry = MessageFeedRegistry::default();
        let _lists = open(&registry, app.context().child("collector"));
        let feeds = app.context().get(MESSAGE_FEEDS_API).unwrap();
        let register = |id: &str, from: Option<&str>| {
            let scope = app.context().child("source");
            feeds.register(&registration(scope, from, echo()), feed(id))
        };
        register("mail", None).unwrap();
        assert_eq!(code(register("mail", None)), "message-feeds/duplicate");
        assert_eq!(code(register("git", None)), "message-feeds/reserved");
        assert_eq!(code(register("inbox-a", None)), "message-feeds/reserved");
        for id in ["", "-a", "A", "a b", &"a".repeat(65)] {
            assert_eq!(code(register(id, None)), "message-feeds/invalid-id");
        }
        assert_eq!(code(register("chat", Some("editor"))), "forbidden");
    }
}
