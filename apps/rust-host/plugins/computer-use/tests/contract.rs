//! 插件与小程序的契约：起一个只实现协议、不碰系统的假小程序进程，核对线上方法名与参数，
//! 以及小程序回的业务错误怎么变成 `HelperError`。
//!
//! 两侧各写各的实现，靠 `cu-protocol` 对齐；这里同时加载两侧（插件用 `Method`，假小程序
//! 按字节收发），改了任一侧的字符串或字段形状都会红。

#![cfg(unix)]

use std::path::PathBuf;

use cu_protocol::{ErrorCode, ErrorData, Method, PermissionKind, Request, Response, RpcError};
use ftai_plugin_computer_use::helper::HelperClient;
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
    tokio::time::timeout(std::time::Duration::from_secs(5), receiver.recv())
        .await
        .expect("等不到插件发来的请求")
        .expect("假小程序提前结束了")
}

#[tokio::test]
async fn 插件发给小程序的方法名与参数与协议一致() {
    let dir = tempfile::tempdir().unwrap();
    let (socket, mut requests) = fake_helper(&dir, json!({ "result": { "ok": true } }));
    let client = HelperClient::connect(socket, None).await.unwrap();

    let result = client
        .call(
            Method::AppState,
            json!({ "bundle_id": "com.apple.TextEdit", "window_id": 7 }),
        )
        .await
        .unwrap();
    assert_eq!(result, json!({ "ok": true }));

    let request: Request = next_request(&mut requests).await;
    assert_eq!(request.jsonrpc, "2.0");
    assert_eq!(request.method, "app.state", "方法名按协议");
    assert_eq!(
        request.params,
        Some(json!({ "bundle_id": "com.apple.TextEdit", "window_id": 7 })),
        "参数按协议原样下发，不改字段名"
    );
}

#[tokio::test]
async fn 粘贴的方法名就是协议里的那个() {
    let dir = tempfile::tempdir().unwrap();
    let (socket, mut requests) = fake_helper(
        &dir,
        json!({ "result": { "method": "keyboard", "confirmed": false } }),
    );
    let client = HelperClient::connect(socket, None).await.unwrap();
    client
        .call(
            Method::AppPaste,
            json!({ "bundle_id": "com.apple.TextEdit", "window_id": 7, "text": "你好" }),
        )
        .await
        .unwrap();
    assert_eq!(next_request(&mut requests).await.method, "app.paste");
}

#[tokio::test]
async fn 小程序回的业务错误带出错误码与data() {
    let dir = tempfile::tempdir().unwrap();
    let (socket, _requests) = fake_helper(
        &dir,
        json!({
            "error": serde_json::to_value(RpcError::business(ErrorData::code(
                ErrorCode::BlockedApp
            )))
            .unwrap()
        }),
    );
    let client = HelperClient::connect(socket, None).await.unwrap();
    let error = client
        .call(
            Method::AppClick,
            json!({ "bundle_id": "com.apple.keychainaccess", "window_id": 1 }),
        )
        .await
        .unwrap_err();
    assert_eq!(error.code, Some(ErrorCode::BlockedApp));
    assert_eq!(
        error.data.as_ref().map(|data| data.code),
        Some(ErrorCode::BlockedApp)
    );
}

#[tokio::test]
async fn 小程序回协议错误时不带业务码() {
    let dir = tempfile::tempdir().unwrap();
    let (socket, _requests) = fake_helper(
        &dir,
        json!({ "error": serde_json::to_value(RpcError::method_not_found("app.paste")).unwrap() }),
    );
    let client = HelperClient::connect(socket, None).await.unwrap();
    let error = client.call(Method::AppPaste, json!({})).await.unwrap_err();
    assert_eq!(error.code, None, "协议层错误没有业务码");
    assert!(!error.message.is_empty());
}

#[tokio::test]
async fn 小程序报缺系统权限时带出缺哪一项() {
    // 缺辅助功能还是屏幕录制，界面与提示都要能分开说，所以 `data.permission` 不能丢。
    let dir = tempfile::tempdir().unwrap();
    let (socket, _requests) = fake_helper(
        &dir,
        json!({
            "error": serde_json::to_value(RpcError::business(ErrorData {
                code: ErrorCode::PermissionMissing,
                permission: Some(PermissionKind::ScreenRecording),
                reason: None,
                retry_after_ms: None,
                other_conversation: false,
                window_id: None,
            }))
            .unwrap()
        }),
    );
    let client = HelperClient::connect(socket, None).await.unwrap();
    let error = client
        .call(
            Method::AppState,
            json!({ "bundle_id": "com.apple.Safari", "window_id": 1 }),
        )
        .await
        .unwrap_err();
    assert_eq!(error.code, Some(ErrorCode::PermissionMissing));
    assert_eq!(
        error.data.as_ref().and_then(|data| data.permission),
        Some(PermissionKind::ScreenRecording),
        "缺哪一项要原样带出，不能只说「缺权限」"
    );
}

#[tokio::test]
async fn 连不上小程序时报错而不是挂住() {
    let dir = tempfile::tempdir().unwrap();
    // 没有监听者的 socket 路径：connect 必须失败，调用方据此拉起小程序。
    let socket = dir.path().join("missing.sock");
    let client = HelperClient::connect(socket, None).await;
    assert!(client.is_err(), "连不上要报错");
}

#[tokio::test]
async fn 契约_user_interacting_带出_retry_after_ms_user_changed_不带() {
    // 让路对齐 Codex：插件靠 `data.code` 认出这两个码、靠 `data.retry_after_ms` 决定睡多久。
    // 小程序用协议类型拼回复，拼出来必须就是这份线上字面量（小程序一侧的契约用例锁同一份）。
    let interacting: Value = serde_json::from_str(
        r#"{"code":-32000,"message":"user_interacting","data":{"code":"user_interacting","retry_after_ms":1500}}"#,
    )
    .unwrap();
    let changed: Value = serde_json::from_str(
        r#"{"code":-32000,"message":"user_changed","data":{"code":"user_changed"}}"#,
    )
    .unwrap();
    assert_eq!(
        serde_json::to_value(RpcError::business(ErrorData {
            code: ErrorCode::UserInteracting,
            permission: None,
            reason: None,
            retry_after_ms: Some(1500),
            other_conversation: false,
            window_id: None,
        }))
        .unwrap(),
        interacting
    );
    assert_eq!(
        serde_json::to_value(RpcError::business(ErrorData::code(ErrorCode::UserChanged))).unwrap(),
        changed
    );

    for (wire, code, retry_after_ms) in [
        (interacting, ErrorCode::UserInteracting, Some(1500)),
        (changed, ErrorCode::UserChanged, None),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let (socket, _requests) = fake_helper(&dir, json!({ "error": wire }));
        let client = HelperClient::connect(socket, None).await.unwrap();
        let error = client
            .call(
                Method::AppClick,
                json!({ "bundle_id": "com.apple.TextEdit", "window_id": 1, "element": 3 }),
            )
            .await
            .unwrap_err();
        assert_eq!(error.code, Some(code), "{error:?}");
        assert_eq!(
            error.data.as_ref().and_then(|data| data.retry_after_ms),
            retry_after_ms,
            "{error:?}"
        );
    }
}
