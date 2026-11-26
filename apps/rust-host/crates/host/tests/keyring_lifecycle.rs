//! 宿主可执行文件的钥匙串与生命周期（docs/rust-host/architecture.md「进程模型」）：起真实的宿主，测试扮演拉起它的进程。
//! 钥匙串经钥匙串小助手代办：用 node 跑真实的 `keyring-helper.cjs`，只把原生模块换成内存里的假钥匙串（[`fake_helper`]）。
//! 出网代理的设置是「手动且有用户名」，宿主启动时要读代理密码，打包版组合下向小助手要旧版的那一条；开发版组合（文件凭据）不起
//! 小助手。另有数据导入：导入器跑一轮，其间经生命周期通道要旧登录令牌。
//! 还借代理密码把出网插件拦在启动中途，测页面早于插件登记方法发来的调用（冷启动时的 `providers.list` 就是这样）。

mod common;

use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use common::{Lifecycle, Socket};
use serde_json::{Value, json};

/// 假钥匙串：替掉 `process.dlopen`，再照常运行真实的小助手脚本。每个请求追加到 `requests.log`；`proxy-password` 答 `secret`，
/// 其余没有条目。目录里有 `hold` 时，读 `proxy-password` 要等 `release` 出现才答。
fn fake_helper(dir: &Path) -> PathBuf {
    let script = concat!(env!("CARGO_MANIFEST_DIR"), "/keyring-helper.cjs");
    let path = dir.join("fake-helper.cjs");
    std::fs::write(
        &path,
        format!(
            r#"
const fs = require('node:fs')
const path = require('node:path')
const at = (name) => path.join(__dirname, name)
const wait = () => new Promise((resolve) => {{
  const check = () => (fs.existsSync(at('hold')) && !fs.existsSync(at('release')) ? setTimeout(check, 20) : resolve())
  check()
}})
class AsyncEntry {{
  constructor(service, account) {{ this.service = service; this.account = account }}
  record(op, value) {{
    fs.appendFileSync(at('requests.log'), JSON.stringify({{ op, service: this.service, account: this.account, value }}) + '\n')
  }}
  async getPassword() {{
    this.record('get')
    if (this.account !== 'proxy-password') return null
    await wait()
    return 'secret'
  }}
  async setPassword(value) {{ this.record('set', value) }}
  async deleteCredential() {{ this.record('delete'); return false }}
}}
process.dlopen = (module) => {{ module.exports = {{ AsyncEntry }} }}
require({script:?}).main('fake')
"#
        ),
    )
    .unwrap();
    path
}

fn has_node() -> bool {
    Command::new("node")
        .arg("--version")
        .output()
        .is_ok_and(|output| output.status.success())
}

/// 小助手收到的请求。
fn requests(dir: &Path) -> Vec<Value> {
    std::fs::read_to_string(dir.join("requests.log"))
        .unwrap_or_default()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect()
}

/// 等小助手收到读代理密码的请求。
fn wait_for_password_request(dir: &Path) -> Value {
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        if let Some(request) = requests(dir)
            .into_iter()
            .find(|request| request["account"] == "proxy-password")
        {
            return request;
        }
        assert!(
            Instant::now() < deadline,
            "the proxy password was never asked for"
        );
        std::thread::sleep(Duration::from_millis(20));
    }
}

struct Host {
    child: Child,
    url: String,
    lifecycle: Lifecycle,
    /// stderr 上的日志行（没有安装说明的宿主把日志写到 stderr）。
    logs: mpsc::Receiver<String>,
}

impl Host {
    fn start(dir: &Path, extra_env: &[(&str, &str)]) -> Host {
        let ftai_home = dir.join("ftai");
        std::fs::create_dir_all(ftai_home.join("desktop")).unwrap();
        std::fs::write(
            ftai_home.join("desktop").join("fetch-proxy.json"),
            r#"{"mode":"manual","url":"http://127.0.0.1:9/","username":"alice","noProxy":""}"#,
        )
        .unwrap();
        let mut command = Command::new(env!("CARGO_BIN_EXE_ftai-rust-host"));
        command
            .arg("--standalone")
            .current_dir(dir)
            .env("FTAI_HOST_HOME", dir.join("host"))
            .env("FTAI_HOME", &ftai_home)
            .env("FTAI_APP_EXECUTABLE", "node")
            .env("FTAI_KEYRING_HELPER", fake_helper(dir))
            .env_remove("FTAI_DEV_FILE_CREDENTIALS")
            .env_remove("FTAI_PLUGIN_RUNTIME")
            .env_remove("FTAI_IMPORTER")
            .env_remove("FTAI_DESKTOP_LOG_DIR")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        for (name, value) in extra_env {
            command.env(name, value);
        }
        let mut child = command.spawn().unwrap();
        let (sender, logs) = mpsc::channel();
        let stderr = child.stderr.take().unwrap();
        std::thread::spawn(move || {
            for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                let _ = sender.send(line);
            }
        });
        let stdout = child.stdout.take().unwrap();
        let ready = BufReader::new(stdout)
            .lines()
            .map_while(Result::ok)
            .map(|line| serde_json::from_str::<Value>(&line).unwrap())
            .find(|message| message["type"] == "ready")
            .expect("ready");
        let url = ready["url"].as_str().unwrap().to_owned();
        Host {
            child,
            lifecycle: Lifecycle::connect(&url),
            url,
            logs,
        }
    }

    fn shutdown(mut self) {
        self.lifecycle.shutdown();
        self.child.wait().unwrap();
    }
}

#[test]
fn packaged_composition_reads_the_keyring_through_the_helper() {
    if !has_node() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let host = Host::start(dir.path(), &[]);
    // 代理密码映射到旧版正式版的条目；get 不带值
    let request = wait_for_password_request(dir.path());
    assert_eq!(request["op"], "get");
    assert_eq!(request["service"], "ftai-desktop-fetch-proxy");
    assert!(request.get("value").is_none(), "{request}");
    host.shutdown();
}

/// 页面连上宿主时插件可能还没登记完方法：出网插件在等代理密码（小助手还没答），它的 `ftaiNetwork.config` 还没登记。
/// 这时发来的调用要等到插件都启动完再查，拿到结果而不是 `unknown_method`；已经登记的方法照常立即答，
/// 启动完之后真没有的方法照旧立即答 `unknown_method`。
#[test]
fn calls_that_arrive_before_the_plugins_register_their_methods_wait_for_startup() {
    if !has_node() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("hold"), "").unwrap();
    let host = Host::start(dir.path(), &[]);
    wait_for_password_request(dir.path());
    let (mut socket, _) = tungstenite::connect(&host.url).unwrap();
    call(&mut socket, 1, "ftaiNetwork.config");
    call(&mut socket, 2, "models.catalog");
    // 先到的是已经登记的 models.catalog，出网插件的调用还在等；这时才放行代理密码
    let first = receive(&mut socket);
    assert_eq!(first["id"], 2, "{first}");
    assert!(first.get("result").is_some(), "{first}");
    std::fs::write(dir.path().join("release"), "").unwrap();
    let second = receive(&mut socket);
    assert_eq!(second["id"], 1, "{second}");
    assert_eq!(second["result"]["mode"], "manual", "{second}");
    // 宿主启动完了
    call(&mut socket, 3, "nope.missing");
    let third = receive(&mut socket);
    assert_eq!(third["id"], 3, "{third}");
    assert_eq!(third["error"]["code"], "unknown_method", "{third}");
    host.shutdown();
}

fn call(socket: &mut Socket, id: u64, method: &str) {
    let request = json!({"id": id, "method": method}).to_string();
    socket.send(tungstenite::Message::text(request)).unwrap();
}

fn receive(socket: &mut Socket) -> Value {
    loop {
        if let tungstenite::Message::Text(text) = socket.read().unwrap() {
            return serde_json::from_str(&text).unwrap();
        }
    }
}

#[test]
fn development_composition_uses_file_credentials_without_the_helper() {
    let dir = tempfile::tempdir().unwrap();
    let host = Host::start(dir.path(), &[("FTAI_DEV_FILE_CREDENTIALS", "1")]);
    // 给插件时间启动：其间若起了小助手，它会记下请求
    std::thread::sleep(Duration::from_secs(1));
    host.shutdown();
    assert!(requests(dir.path()).is_empty());
}

#[test]
fn the_importer_runs_a_round_asking_the_main_process_for_the_legacy_token() {
    let dir = tempfile::tempdir().unwrap();
    let mut host = Host::start(
        dir.path(),
        &[("FTAI_DEV_FILE_CREDENTIALS", "1"), ("FTAI_IMPORTER", "1")],
    );
    let mut asked_for_token = false;
    let deadline = Instant::now() + Duration::from_secs(30);
    // 逐项的失败是 warn，一轮结束（跑完、停下或中止）是 info 或 error
    let ended = loop {
        assert!(Instant::now() < deadline, "the import round never ended");
        if let Some(request) = host.lifecycle.next(Duration::from_millis(50)) {
            assert_eq!(request["type"], "legacy-user-token-request", "{request}");
            asked_for_token = true;
            host.lifecycle
                .send(json!({"type": "legacy-user-token", "id": request["id"], "token": null}));
        }
        if let Some(line) = host
            .logs
            .try_iter()
            .find(|line| line.contains("ftai-import:") && !line.contains("[WARN]"))
        {
            break line;
        }
    };
    assert!(ended.contains("[INFO]"), "{ended}");
    assert!(ended.contains("ftai-import: finished"), "{ended}");
    assert!(asked_for_token);
    host.shutdown();
}
