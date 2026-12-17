//! 宿主协议的帧格式、流、取消与按作用域撤销；控制端只能调对它放开的方法。

use std::sync::Arc;
use std::time::Duration;

use ftai_framework::App;
use ftai_remote::{Caller, MethodInfo, REMOTE, Remote, RemoteError, serve, serve_connection};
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
        Self::from_caller(remote, Caller::Controller)
    }

    fn from_caller(remote: Arc<Remote>, caller: Caller) -> Client {
        let (to_host, incoming) = mpsc::unbounded_channel();
        let (outgoing, from_host) = mpsc::unbounded_channel();
        tokio::spawn(serve(
            remote,
            caller,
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

#[tokio::test]
async fn desktop_only_methods_never_reach_other_local_or_controller_connections() {
    let (app, remote) = host();
    remote
        .desktop()
        .call(app.context(), "access.read", |(): ()| async {
            Ok::<_, RemoteError>(Caller::current() == Caller::Desktop)
        })
        .unwrap();
    remote
        .desktop()
        .stream(app.context(), "access.watch", |(): ()| {
            futures::stream::once(async {
                Ok::<_, RemoteError>(Caller::current() == Caller::Desktop)
            })
        })
        .unwrap();
    assert!(
        remote
            .open_to_controllers(&["access.read", "access.watch"])
            .is_err()
    );
    for caller in [Caller::Controller, Caller::Local, Caller::Desktop] {
        let mut client = Client::from_caller(remote.clone(), caller);
        for method in ["access.read", "access.watch"] {
            client.send(json!({ "id": 1, "method": method, "caller": "desktop" }));
            let reply = client.next().await;
            if caller != Caller::Desktop {
                assert_eq!(reply["error"]["code"], "unknown_method");
            } else if method == "access.read" {
                assert_eq!(reply["result"], true);
            } else {
                assert_eq!(reply["item"], true);
            }
        }
    }
}
