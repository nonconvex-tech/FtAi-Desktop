//! `ftaiComputerUse.requestPermission` 的协议映射：起一个只实现协议的假小程序进程，核对设置页的
//! camelCase 权限种类怎么转成协议里的 snake_case、小程序回的 `prompted` / `opened_settings` /
//! `granted` 怎么折成 camelCase，以及坏 kind 报参数错误且不向小程序发请求。
//!
//! 两侧各写各的实现，靠 `cu-protocol` 对齐；改了任一侧的字符串或字段形状都会红。

#![cfg(unix)]

use std::path::PathBuf;
use std::time::Duration;

use cu_protocol::{Request, Response};
use ftai_plugin_computer_use::helper::HelperClient;
use ftai_plugin_computer_use::request_permission;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::mpsc;

/// 假小程序：每个连接读一行请求，把请求交给测试，再回一条预先定好的 reply。
fn fake_helper(
    dir: &tempfile::TempDir,
    reply: Value,
) -> (PathBuf, mpsc::UnboundedReceiver<Request>) {
    let socket = dir.path().join("h.sock");
    let listener = UnixListener::bind(&socket).unwrap();
    let (sender, receiver) = mpsc::unbounded_channel();
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let sender = sender.clone();
            let reply = reply.clone();
            tokio::spawn(async move { serve(stream, sender, reply).await });
        }
    });
    (socket, receiver)
}

async fn serve(stream: UnixStream, sender: mpsc::UnboundedSender<Request>, reply: Value) {
    let (reader, mut writer) = stream.into_split();
    let mut reader = BufReader::new(reader);
    let mut line = String::new();
    if reader.read_line(&mut line).await.unwrap() == 0 {
        return;
    }
    let request: Request = serde_json::from_str(line.trim_end()).unwrap();
    let id = request.id.clone().unwrap_or(Value::Null);
    let _ = sender.send(request);
    let response = if reply.get("error").is_some() {
        Response::failure(id, serde_json::from_value(reply["error"].clone()).unwrap())
    } else {
        Response::success(id, reply["result"].clone())
    };
    let mut text = serde_json::to_string(&response).unwrap();
    text.push('\n');
    writer.write_all(text.as_bytes()).await.unwrap();
}

async fn next_request(receiver: &mut mpsc::UnboundedReceiver<Request>) -> Request {
    tokio::time::timeout(Duration::from_secs(5), receiver.recv())
        .await
        .expect("等不到插件发来的请求")
        .expect("假小程序提前结束了")
}

#[tokio::test]
async fn 三种权限的_kind_都转成协议里的_snake_case_并下发() {
    let cases = [
        ("accessibility", "accessibility"),
        ("screenRecording", "screen_recording"),
        ("inputMonitoring", "input_monitoring"),
    ];
    for (input, expected) in cases {
        let dir = tempfile::tempdir().unwrap();
        let (socket, mut requests) = fake_helper(
            &dir,
            json!({ "result": { "prompted": true, "opened_settings": false, "granted": true } }),
        );
        let client = HelperClient::connect(socket, None).await.unwrap();

        request_permission(&client, input).await.unwrap();

        let request = next_request(&mut requests).await;
        assert_eq!(request.method, "permissions.request", "方法名按协议");
        assert_eq!(
            request.params,
            Some(json!({ "kind": expected })),
            "设置页的 {input} 要换成协议里的 {expected}"
        );
    }
}

#[tokio::test]
async fn 小程序的返回折成_camel_case() {
    let dir = tempfile::tempdir().unwrap();
    let (socket, _requests) = fake_helper(
        &dir,
        json!({ "result": { "prompted": false, "opened_settings": true, "granted": false } }),
    );
    let client = HelperClient::connect(socket, None).await.unwrap();

    let value = request_permission(&client, "screenRecording")
        .await
        .unwrap();

    assert_eq!(
        value,
        json!({ "prompted": false, "openedSettings": true, "granted": false }),
        "字段名按设置页的 camelCase 给，不能把小程序的 snake_case 原样透出去"
    );
}

#[tokio::test]
async fn 不认识的_kind_报参数错误且不向小程序发请求() {
    let dir = tempfile::tempdir().unwrap();
    let (socket, mut requests) = fake_helper(&dir, json!({ "result": {} }));
    let client = HelperClient::connect(socket, None).await.unwrap();

    let error = request_permission(&client, "screen_recording")
        .await
        .unwrap_err();

    assert_eq!(error.code, "invalid_params", "坏 kind 是参数错误");
    let delivered = tokio::time::timeout(Duration::from_millis(200), requests.recv()).await;
    assert!(delivered.is_err(), "坏 kind 不能往小程序发请求");
}
