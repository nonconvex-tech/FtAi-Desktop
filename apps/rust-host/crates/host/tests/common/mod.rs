//! 测试扮演拉起宿主的进程：stdout 上的 `ready` 给出宿主协议的地址，生命周期通道在同一端口的 `/lifecycle`（src/lifecycle.rs）。

#![allow(dead_code)]

use std::time::Duration;

use serde_json::{Value, json};

pub type Socket = tungstenite::WebSocket<tungstenite::stream::MaybeTlsStream<std::net::TcpStream>>;

/// 一条生命周期通道。
pub struct Lifecycle(Socket);

impl Lifecycle {
    /// 按 `ready` 给的地址连上生命周期通道。
    pub fn connect(ready_url: &str) -> Lifecycle {
        let url = ready_url.replacen("/ws?", "/lifecycle?", 1);
        let (socket, _) = tungstenite::connect(url).unwrap();
        Lifecycle(socket)
    }

    pub fn send(&mut self, frame: Value) {
        self.0
            .send(tungstenite::Message::text(frame.to_string()))
            .unwrap();
    }

    /// 请宿主退出。
    pub fn shutdown(&mut self) {
        self.send(json!({ "type": "shutdown" }));
    }

    /// 下一帧；`timeout` 内没有或通道已关时为 None。
    pub fn next(&mut self, timeout: Duration) -> Option<Value> {
        if let tungstenite::stream::MaybeTlsStream::Plain(stream) = self.0.get_ref() {
            stream.set_read_timeout(Some(timeout)).unwrap();
        }
        loop {
            match self.0.read() {
                Ok(tungstenite::Message::Text(text)) => return serde_json::from_str(&text).ok(),
                Ok(_) => continue,
                Err(_) => return None,
            }
        }
    }
}

/// 经宿主协议调一次方法（新开一条 `/ws` 连接，不算客户端），返回结果；出错时 panic。
pub fn call(ready_url: &str, method: &str, params: Value) -> Value {
    try_call(ready_url, method, params).unwrap_or_else(|error| panic!("{method}: {error}"))
}

/// 同 [`call`]，出错时返回错误（`{ code, message, … }`）。
#[allow(dead_code)]
pub fn try_call(ready_url: &str, method: &str, params: Value) -> Result<Value, Value> {
    let (mut socket, _) = tungstenite::connect(ready_url).unwrap();
    // 宿主卡住时用例失败，不一直等下去（装插件要跑 pnpm，给足时间）
    if let tungstenite::stream::MaybeTlsStream::Plain(stream) = socket.get_ref() {
        stream
            .set_read_timeout(Some(Duration::from_secs(120)))
            .unwrap();
    }
    let frame = json!({ "id": 1, "method": method, "params": params }).to_string();
    socket.send(tungstenite::Message::text(frame)).unwrap();
    loop {
        if let tungstenite::Message::Text(text) = socket.read().unwrap() {
            let frame: Value = serde_json::from_str(&text).unwrap();
            if frame["id"] == 1 && frame.get("item").is_none() {
                let _ = socket.close(None);
                return match frame.get("error") {
                    Some(error) => Err(error.clone()),
                    None => Ok(frame["result"].clone()),
                };
            }
        }
    }
}
