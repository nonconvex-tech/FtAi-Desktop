//! 契约（宿主一侧）：停止电脑操控时宿主丢掉正在等回复的那次调用，小程序那端随即读到连接关闭（0 字节）。
//!
//! 小程序在短抢前台前等用户停手时，靠这一点发现调用方已经走了（`server::hung_up`），放弃还没投递的那一步。
//! 另一半契约（小程序对已关闭的对端判「已断开」）在 `apps/computer-use/helper/tests/hangup.rs`。
//!
//! 假小程序只收请求、不回复；不用真实的等待，不起子进程。

#![cfg(unix)]

use std::io::Read;
use std::path::PathBuf;

use cu_protocol::{Method, Request};
use ftai_plugin_computer_use::helper::HelperClient;
use serde_json::json;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::mpsc;

/// 假小程序：接住每个连接，读到一行请求后不回复，把请求连同这条连接交给测试。
/// `HelperClient::connect` 会先试连一次，那条连接一个字节不发就关了，跳过它。
fn silent_helper(
    dir: &tempfile::TempDir,
) -> (PathBuf, mpsc::UnboundedReceiver<(Request, UnixStream)>) {
    let socket = dir.path().join("h.sock");
    let listener = UnixListener::bind(&socket).unwrap();
    let (sender, receiver) = mpsc::unbounded_channel();
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let mut reader = BufReader::new(stream);
            let mut line = String::new();
            match reader.read_line(&mut line).await {
                Ok(0) | Err(_) => continue,
                Ok(_) => {}
            }
            let request: Request = serde_json::from_str(line.trim_end()).unwrap();
            if sender.send((request, reader.into_inner())).is_err() {
                return;
            }
        }
    });
    (socket, receiver)
}

#[tokio::test]
async fn 宿主丢掉等回复的调用后_小程序那端读到连接关闭() {
    let dir = tempfile::tempdir().unwrap();
    let (socket, mut held) = silent_helper(&dir);
    let client = HelperClient::connect(socket, None).await.unwrap();

    let mut call = client.call(
        Method::AppPressKey,
        json!({ "bundle_id": "com.apple.TextEdit", "window_id": 7, "key": "a", "modifiers": ["cmd"] }),
    );
    // 推着调用往前走，直到假小程序收到这一行请求。假小程序不回复，调用不会自己结束。
    let (request, stream) = tokio::select! {
        outcome = &mut call => panic!("假小程序没有回复，调用不该自己结束：{outcome:?}"),
        held = held.recv() => held.expect("假小程序提前结束了"),
    };
    assert_eq!(request.method, "app.pressKey");

    // 停止时宿主丢掉这次调用：future 连同它持有的连接一起释放。
    drop(call);

    // 换成非阻塞的标准库连接直接读一次：连接关了读到 0 字节；还开着则是 WouldBlock。不等、不轮询。
    let mut stream = stream.into_std().unwrap();
    let mut byte = [0u8; 1];
    let read = stream.read(&mut byte);
    assert!(
        matches!(read, Ok(0)),
        "宿主丢掉调用后连接应已关闭（读到 0 字节），实际：{read:?}"
    );
}
