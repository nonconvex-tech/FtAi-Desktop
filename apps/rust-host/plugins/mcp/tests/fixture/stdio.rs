//! stdio 的测试服务器（只给本插件的测试用，见 server.rs）：第一个参数是 JSON 规格，按行读写 JSON-RPC。

#[path = "server.rs"]
mod server;

use std::io::{BufRead, Write};

use server::{Action, Fixture};

fn main() {
    let spec: serde_json::Value =
        serde_json::from_str(&std::env::args().nth(1).unwrap_or_else(|| "{}".into()))
            .expect("fixture spec must be JSON");
    if let Some(text) = spec["stderr"].as_str() {
        eprintln!("{text}");
    }
    if let Some(code) = spec["exit"].as_i64() {
        std::process::exit(code as i32);
    }
    if let Some(path) = spec["envLog"].as_str() {
        let env: serde_json::Map<String, serde_json::Value> = std::env::vars()
            .map(|(key, value)| (key, value.into()))
            .collect();
        std::fs::write(path, serde_json::Value::Object(env).to_string()).unwrap();
    }
    // 连上之后过一会儿自己退出（测重连）
    if let Some(ms) = spec["exitAfterMs"].as_u64() {
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(ms));
            std::process::exit(0);
        });
    }
    let mut fixture = Fixture::new(spec);
    let stdin = std::io::stdin();
    let mut stdout = std::io::stdout();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        let Ok(message) = serde_json::from_str::<serde_json::Value>(&line) else {
            continue;
        };
        let (delay, messages) = match fixture.handle(&message) {
            Action::Send(messages) => (0, messages),
            Action::Delay(ms, messages) => (ms, messages),
            Action::Exit(code) => std::process::exit(code),
        };
        if delay > 0 {
            std::thread::sleep(std::time::Duration::from_millis(delay));
        }
        for message in messages {
            let _ = writeln!(stdout, "{message}");
        }
        let _ = stdout.flush();
    }
}
