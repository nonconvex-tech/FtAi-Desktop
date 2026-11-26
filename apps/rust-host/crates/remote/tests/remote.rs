//! 宿主协议的帧格式、流、取消与按作用域撤销；控制端只能调对它放开的方法。

use std::sync::Arc;
use std::time::Duration;

use ftai_framework::App;
use ftai_remote::{Caller, MethodInfo, REMOTE, Remote, RemoteError, serve, serve_connection};
use futures::StreamExt;
use serde_json::{Value, json};
use tokio::sync::mpsc;
use tokio_stream_shim::UnboundedReceiverStream;

/// tokio-stream 只为这一个适配器不值得引入。
mod tokio_stream_shim {
    use std::pin::Pin;
    use std::task::{Context, Poll};
    use tokio::sync::mpsc::UnboundedReceiver;

    pub struct UnboundedReceiverStream(pub UnboundedReceiver<String>);

    impl futures::Stream for UnboundedReceiverStream {
        type Item = String;
        fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<String>> {
            self.0.poll_recv(cx)
        }
    }
}

struct Client {
    to_host: mpsc::UnboundedSender<String>,
    from_host: mpsc::UnboundedReceiver<String>,
}

impl Client {
    fn connect(remote: Arc<Remote>) -> Client {
        let (to_host, incoming) = mpsc::unbounded_channel();
        let (outgoing, from_host) = mpsc::unbounded_channel();
        tokio::spawn(serve_connection(
            remote,
            UnboundedReceiverStream(incoming),
            outgoing,
        ));
        Client { to_host, from_host }
    }

    /// 经远程控制连上来的控制端。
    fn controller(remote: Arc<Remote>) -> Client {
        let (to_host, incoming) = mpsc::unbounded_channel();
        let (outgoing, from_host) = mpsc::unbounded_channel();
        tokio::spawn(serve(
            remote,
            Caller::Controller,
            UnboundedReceiverStream(incoming),
            outgoing,
        ));
        Client { to_host, from_host }
    }

    fn send(&self, frame: Value) {
        self.to_host.send(frame.to_string()).unwrap();
    }

    async fn next(&mut self) -> Value {
        let frame = tokio::time::timeout(Duration::from_secs(2), self.from_host.recv())
            .await
            .unwrap()
            .unwrap();
        serde_json::from_str(&frame).unwrap()
    }
}

fn host() -> (App, Arc<Remote>) {
    let app = App::new();
    let remote = Arc::new(Remote::default());
    app.context().provide(REMOTE, remote.clone()).unwrap();
    (app, remote)
}

#[tokio::test]
async fn call_and_errors() {
    let (app, remote) = host();
    let plugin = app.context().child("plugin");
    remote
        .call(&plugin, "math.double", |n: i64| async move {
            Ok::<_, RemoteError>(n * 2)
        })
        .unwrap();
    let mut client = Client::connect(remote.clone());
    client.send(json!({ "id": 1, "method": "math.double", "params": 21 }));
    assert_eq!(client.next().await, json!({ "id": 1, "result": 42 }));
    client.send(json!({ "id": 2, "method": "math.double", "params": "x" }));
    assert_eq!(client.next().await["error"]["code"], "invalid_params");
    client.send(json!({ "id": 3, "method": "nope" }));
    assert_eq!(client.next().await["error"]["code"], "unknown_method");

    // 插件停用：方法随之撤销
    plugin.dispose();
    assert_eq!(remote.method_count(), 0);
    client.send(json!({ "id": 4, "method": "math.double", "params": 1 }));
    assert_eq!(client.next().await["error"]["code"], "unknown_method");
}

/// 宿主启动期间（插件还在登记方法）：已经登记的方法照常答，还没登记的等开门再查，有就调用、没有才答 `unknown_method`；
/// 开门之后没有的方法立即答。
#[tokio::test]
async fn while_starting_unregistered_methods_wait_until_open() {
    let app = App::new();
    let remote = Arc::new(Remote::starting());
    app.context().provide(REMOTE, remote.clone()).unwrap();
    remote
        .call(app.context(), "early.ping", |(): ()| async {
            Ok::<_, RemoteError>("early")
        })
        .unwrap();
    let mut client = Client::connect(remote.clone());
    client.send(json!({ "id": 1, "method": "late.ping" }));
    client.send(json!({ "id": 2, "method": "nope" }));
    client.send(json!({ "id": 3, "method": "early.ping" }));
    // 单线程的运行时按顺序跑三个请求：前两个已经在等，先到的是第三个的应答
    assert_eq!(client.next().await, json!({ "id": 3, "result": "early" }));
    remote
        .call(app.context(), "late.ping", |(): ()| async {
            Ok::<_, RemoteError>("late")
        })
        .unwrap();
    remote.open();
    let mut replies = [client.next().await, client.next().await];
    replies.sort_by_key(|reply| reply["id"].as_u64());
    assert_eq!(replies[0], json!({ "id": 1, "result": "late" }));
    assert_eq!(replies[1]["error"]["code"], "unknown_method");
    client.send(json!({ "id": 4, "method": "nope" }));
    assert_eq!(client.next().await["error"]["code"], "unknown_method");
}

#[tokio::test]
async fn stream_items_then_end_and_cancel() {
    let (app, remote) = host();
    remote
        .stream(app.context(), "count.to", |n: u32| {
            futures::stream::iter((1..=n).map(Ok::<_, RemoteError>))
        })
        .unwrap();
    remote
        .stream(app.context(), "forever", |(): ()| {
            futures::stream::unfold(0u32, |n| async move {
                tokio::time::sleep(Duration::from_millis(5)).await;
                Some((Ok::<_, RemoteError>(n), n + 1))
            })
        })
        .unwrap();
    let mut client = Client::connect(remote.clone());
    client.send(json!({ "id": 7, "method": "count.to", "params": 3 }));
    for n in 1..=3 {
        assert_eq!(client.next().await, json!({ "id": 7, "item": n }));
    }
    assert_eq!(client.next().await, json!({ "id": 7, "result": null }));

    client.send(json!({ "id": 8, "method": "forever", "params": null }));
    assert_eq!(client.next().await["id"], 8);
    client.send(json!({ "cancel": 8 }));
    // 取消后至多再收到已在路上的一两帧，之后不再有
    tokio::time::sleep(Duration::from_millis(30)).await;
    while client.from_host.try_recv().is_ok() {}
    tokio::time::sleep(Duration::from_millis(30)).await;
    assert!(client.from_host.try_recv().is_err());
}

#[tokio::test]
async fn disposing_the_plugin_ends_its_running_calls_and_streams() {
    let (app, remote) = host();
    let plugin = app.context().child("plugin");
    // 两个方法各自拿着插件的状态：作用域撤销后进行中的调用要放开它
    let state = Arc::new(());
    let held = state.clone();
    remote
        .call(&plugin, "slow.wait", move |(): ()| {
            let held = held.clone();
            async move {
                let _held = held;
                std::future::pending::<Result<(), RemoteError>>().await
            }
        })
        .unwrap();
    let held = state.clone();
    remote
        .stream(&plugin, "slow.watch", move |(): ()| {
            let held = held.clone();
            futures::stream::once(async { Ok::<_, RemoteError>(1u32) }).chain(
                futures::stream::once(async move {
                    let _held = held;
                    std::future::pending::<Result<u32, RemoteError>>().await
                }),
            )
        })
        .unwrap();
    let mut client = Client::connect(remote.clone());
    client.send(json!({ "id": 1, "method": "slow.wait" }));
    client.send(json!({ "id": 2, "method": "slow.watch" }));
    assert_eq!(client.next().await, json!({ "id": 2, "item": 1 }));
    // 两个调用都已开始：方法闭包与进行中的调用各持有一份
    assert_eq!(Arc::strong_count(&state), 5);

    plugin.dispose();
    let mut ended = [client.next().await, client.next().await];
    ended.sort_by_key(|frame| frame["id"].as_u64());
    for (frame, id) in ended.iter().zip([1, 2]) {
        assert_eq!(frame["id"], id);
        assert_eq!(frame["error"]["code"], "unavailable");
    }
    assert_eq!(Arc::strong_count(&state), 1);
}

#[tokio::test]
async fn duplicate_method_rejected() {
    let (app, remote) = host();
    remote
        .call(app.context(), "a", |(): ()| async {
            Ok::<_, RemoteError>(())
        })
        .unwrap();
    assert!(
        remote
            .call(app.context(), "a", |(): ()| async {
                Ok::<_, RemoteError>(())
            })
            .is_err()
    );
}

/// 控制端只能调放开的方法，其余与方法不存在一样；本机照常都能调。放开的方法随插件撤销，没登记过的名字放不开。
#[tokio::test]
async fn controllers_reach_only_methods_opened_to_them() {
    let (app, remote) = host();
    let plugin = app.context().child("plugin");
    remote
        .call(&plugin, "chat.send", |(): ()| async {
            Ok::<_, RemoteError>("sent")
        })
        .unwrap();
    remote
        .call(&plugin, "files.read", |(): ()| async {
            Ok::<_, RemoteError>("secret")
        })
        .unwrap();
    remote
        .stream(&plugin, "chat.follow", |(): ()| {
            futures::stream::iter([Ok::<_, RemoteError>(1)])
        })
        .unwrap();
    assert!(
        remote
            .open_to_controllers(&["chat.send", "chat.nope"])
            .is_err()
    );
    assert!(
        remote.controller_methods().is_empty(),
        "nothing opened when one name is wrong"
    );
    remote
        .open_to_controllers(&["chat.send", "chat.follow"])
        .unwrap();
    assert_eq!(
        remote.controller_methods(),
        [
            MethodInfo {
                name: "chat.follow",
                stream: true
            },
            MethodInfo {
                name: "chat.send",
                stream: false
            },
        ]
    );

    let mut controller = Client::controller(remote.clone());
    controller.send(json!({ "id": 1, "method": "chat.send" }));
    assert_eq!(
        controller.next().await,
        json!({ "id": 1, "result": "sent" })
    );
    controller.send(json!({ "id": 2, "method": "files.read" }));
    assert_eq!(controller.next().await["error"]["code"], "unknown_method");
    controller.send(json!({ "id": 3, "method": "chat.follow" }));
    assert_eq!(controller.next().await, json!({ "id": 3, "item": 1 }));
    assert_eq!(controller.next().await, json!({ "id": 3, "result": null }));

    let mut local = Client::connect(remote.clone());
    local.send(json!({ "id": 1, "method": "files.read" }));
    assert_eq!(local.next().await, json!({ "id": 1, "result": "secret" }));

    plugin.dispose();
    assert!(remote.controller_methods().is_empty());
}
