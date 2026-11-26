//! 小程序码接口：对一个本机的假 ft-ai-server，非正式站点要体验版的码、取回响应里的图片；响应里没有图片时当作失败。
//! 在线状态接口：按 server id 取 `online`，登记不在时为 None，响应不是列表时当作失败。

use std::sync::{Arc, Mutex};

use axum::Router;
use axum::extract::{Path, RawQuery, State};
use axum::response::IntoResponse;
use axum::routing::{get, post};
use ftai_plugin_ftai_account::types::FtaiConnection;
use ftai_plugin_remote_control::api::{entry_code, server_online};
use serde_json::{Value, json};

/// 假服务端：记下每次请求的 server id 与查询串，按给定的响应体答复。
#[derive(Clone)]
struct Server {
    requests: Arc<Mutex<Vec<(String, String)>>>,
    reply: Value,
}

async fn code(
    State(server): State<Server>,
    Path(server_id): Path<String>,
    RawQuery(query): RawQuery,
) -> impl IntoResponse {
    server
        .requests
        .lock()
        .unwrap()
        .push((server_id, query.unwrap_or_default()));
    axum::Json(server.reply.clone())
}

async fn servers(State(server): State<Server>) -> impl IntoResponse {
    axum::Json(server.reply.clone())
}

async fn start(reply: Value) -> (Server, FtaiConnection) {
    let server = Server {
        requests: Arc::default(),
        reply,
    };
    let router = Router::new()
        .route(
            "/api/v1/desktop/remote/servers/{server_id}/entry-code",
            post(code),
        )
        .route("/api/v1/desktop/remote/servers", get(servers))
        .with_state(server.clone());
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let connection = FtaiConnection {
        base_url: format!("http://{}", listener.local_addr().unwrap()),
        user_id: "u1".into(),
        headers: Vec::new(),
    };
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    (server, connection)
}

#[tokio::test]
async fn a_non_release_site_asks_for_the_trial_code_and_gets_the_image() {
    let image = "data:image/png;base64,iVBORw0KGgo=";
    let (server, connection) = start(json!({ "image": image })).await;
    let got = entry_code(&reqwest::Client::new(), &connection, "srv 1")
        .await
        .unwrap();
    assert_eq!(got, image);
    assert_eq!(
        *server.requests.lock().unwrap(),
        [("srv 1".to_owned(), "env_version=trial".to_owned())]
    );
}

#[tokio::test]
async fn a_response_without_an_image_is_a_failure() {
    let (_server, connection) = start(json!({ "url_link": "https://wxaurl.cn/x" })).await;
    let error = entry_code(&reqwest::Client::new(), &connection, "srv1")
        .await
        .unwrap_err();
    assert_eq!(error.message, "entry-code response has no image");
}

#[tokio::test]
async fn the_servers_list_tells_whether_this_enrollment_is_online_or_gone() {
    let (_server, connection) = start(json!([
        { "server_id": "srv-1", "online": true },
        { "server_id": "srv-2", "online": false },
    ]))
    .await;
    let client = reqwest::Client::new();
    let online = |id| server_online(&client, &connection, id);
    assert_eq!(online("srv-1").await.unwrap(), Some(true));
    assert_eq!(online("srv-2").await.unwrap(), Some(false));
    assert_eq!(online("srv-3").await.unwrap(), None);
}

#[tokio::test]
async fn a_servers_response_that_is_not_a_list_is_a_failure() {
    let (_server, connection) = start(json!({ "detail": "nope" })).await;
    let error = server_online(&reqwest::Client::new(), &connection, "srv-1")
        .await
        .unwrap_err();
    assert_eq!(error.message, "servers response is not a list");
}
