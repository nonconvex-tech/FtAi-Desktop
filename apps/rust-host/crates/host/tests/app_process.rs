//! 外部应用的应用进程（`ftai app --profile`，crates/plugin-host/src/apps.rs）：起真实的宿主，测试扮演 `ftai app`，插件进程换成
//! 一段脚本。核对参数与 stdio 交到插件手里、stdin 结束后插件还能写完、退出码照插件给的、崩溃与加载失败以 1 结束、取消订阅时
//! 进程被结束、同一个 profile 同时开两个互不相干，以及 profile 名与目录的校验；profile 的插件经宿主协议装卸
//! （crates/plugin-host/src/profiles.rs），装上的由应用进程加载。

mod common;

use std::io::{BufRead, BufReader};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use common::{Lifecycle, Socket, call, try_call};
use serde_json::{Value, json};

/// 插件进程：主进程只答 `activate`。应用进程（有 `FTAI_APP_STDIN`、`FTAI_APP_STDOUT`）一启动就连上两个端点、往 stderr 写一行；参数里有 `fail` 时
/// 报一个插件加载失败；`app.ready` 之后在 stdio 上写出参数，有 `crash` 时以 3 退出，否则开始读：把读到的转成大写写回去，读到
/// 结尾时写 `bye` 再以 7 请求退出。参数里有 `preset` 时改为经宿主服务建一个会话、写出它的权限预设后以 0 退出。进程号写进
/// `pids`，看得出进程有没有被结束；要激活的插件名写进 `activated`。
const RUNNER: &str = r#"
const { appendFileSync } = require('node:fs')
const { join } = require('node:path')
const net = require('node:net')
const send = (message) => process.stdout.write(JSON.stringify(message) + '\n')
const args = JSON.parse(process.env.FTAI_APP_ARGS ?? '[]')
// 插件调宿主服务（同插件运行时的 `service.call`）：答复按 id 对上
const pending = new Map()
let next = 1000
const request = (method, params) => new Promise((resolve, reject) => {
  const id = ++next
  pending.set(id, { resolve, reject })
  send({ id, method, params })
})
const call = (service, method, callArgs) => request('service.call', { service, method, args: callArgs, plugin: '@acme/od' })
async function reportPreset() {
  try {
    const { id } = await call('agents', 'create', [{}])
    const preset = await call('permissionPresets', 'current', [id])
    stdout.end(`preset ${preset}\n`, () => send({ method: 'app.exit', params: { code: 0 } }))
  } catch (error) {
    stdout.end(`error ${error.code}\n`, () => send({ method: 'app.exit', params: { code: 4 } }))
  }
}
// 建一个不列出的、一个默认的会话，再从不列出的那个分叉：写出三个会话里的来源记录
async function reportListed() {
  try {
    const hidden = await call('agents', 'create', [{ listed: false }])
    const shown = await call('agents', 'create', [{}])
    const fork = await call('sessions', 'fork', [hidden.id, null, null])
    const records = async (id) => (await call('sessions', 'events', [id, null, null]))
      .filter((event) => event.type === 'plugin:ftai/app')
      .map((event) => event.data)
    const result = { hidden: await records(hidden.id), shown: await records(shown.id), fork: await records(fork.id) }
    stdout.end(`listed ${JSON.stringify(result)}\n`, () => send({ method: 'app.exit', params: { code: 0 } }))
  } catch (error) {
    stdout.end(`error ${error.code} ${error.message}\n`, () => send({ method: 'app.exit', params: { code: 4 } }))
  }
}
let stdin, stdout
if (process.env.FTAI_APP_STDIN !== undefined) {
  appendFileSync(join(__dirname, 'pids'), `${process.pid}\n`)
  process.stderr.write(`warn ${process.cwd()}\n`)
  // 同真实的插件运行时：一启动就连上两个端点，插件激活之后才读
  stdin = net.connect({ path: process.env.FTAI_APP_STDIN, allowHalfOpen: true })
  stdin.pause()
  stdout = net.connect({ path: process.env.FTAI_APP_STDOUT, allowHalfOpen: true })
}
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params, result, error } = JSON.parse(line)
  if (method === undefined && pending.has(id)) {
    const { resolve, reject } = pending.get(id)
    pending.delete(id)
    return error === undefined ? resolve(result) : reject(error)
  }
  if (method === 'activate') {
    if (stdin !== undefined) appendFileSync(join(__dirname, 'activated'), params.plugins.map((plugin) => plugin.name).join(',') + '\n')
    const failed = args.includes('fail') ? [{ name: 'broken', code: 'load_failed', message: 'boom' }] : []
    send({ id, result: { failed } })
  }
  if (method === 'app.ready' && stdin !== undefined) {
    stdout.write(`ready ${args.join(' ')}\n`)
    if (args.includes('crash')) return setTimeout(() => process.exit(3), 50)
    if (args.includes('preset')) return void reportPreset()
    if (args.includes('listed')) return void reportListed()
    if (args.includes('env')) {
      const seen = ['OD_PROBE', 'FTAI_HOST_HOME', 'ELECTRON_RUN_AS_NODE'].map((name) => process.env[name] ?? '-')
      return void stdout.end(`env ${seen.join(' ')}\n`, () => send({ method: 'app.exit', params: { code: 0 } }))
    }
    stdin.on('data', (data) => stdout.write(data.toString().toUpperCase()))
    stdin.on('end', () => {
      stdout.end('bye\n', () => send({ method: 'app.exit', params: { code: 7 } }))
    })
    stdin.resume()
  }
  if (method === 'exit') send({ id, result: null })
})
"#;

struct Host {
    child: Child,
    url: String,
    _lifecycle: Lifecycle,
}

impl Drop for Host {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn has_node() -> bool {
    Command::new("node")
        .arg("--version")
        .output()
        .is_ok_and(|output| output.status.success())
}

/// PATH 上的 node 的绝对路径：装插件时 pnpm 经 node 垫片按 `FTAI_NODE_EXECUTABLE` 起 node，给相对名字会从 PATH 找回垫片自己。
fn node() -> std::path::PathBuf {
    std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default())
        .map(|dir| dir.join("node"))
        .find(|path| path.is_file())
        .unwrap_or_else(|| "node".into())
}

/// 起 `--standalone` 的宿主，数据目录里有一个空的 profile `demo`。
fn start(dir: &Path) -> Host {
    let runtime = dir.join("runtime");
    std::fs::create_dir_all(runtime.join("lib")).unwrap();
    std::fs::write(runtime.join("lib/runner.js"), RUNNER).unwrap();
    std::fs::create_dir_all(dir.join("host/profiles/demo/plugins")).unwrap();
    let mut child = Command::new(env!("CARGO_BIN_EXE_ftai-rust-host"))
        .arg("--standalone")
        .current_dir(dir)
        .env("FTAI_HOST_HOME", dir.join("host"))
        .env("FTAI_HOME", dir.join("ftai"))
        .env("FTAI_DEV_FILE_CREDENTIALS", "1")
        .env("FTAI_PLUGIN_RUNTIME", &runtime)
        .env("FTAI_NODE_EXECUTABLE", node())
        // 装插件的用例只装不带依赖的本地包文件，不该去源上取东西：给一个连不上的源，取了就失败
        .env("FTAI_PLUGIN_REGISTRY", "http://127.0.0.1:9/")
        .env_remove("FTAI_IMPORTER")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let stdout = child.stdout.take().unwrap();
    let url = BufReader::new(stdout)
        .lines()
        .map_while(Result::ok)
        .find_map(|line| {
            let event: Value = serde_json::from_str(&line).ok()?;
            (event["type"] == "ready").then(|| event["url"].as_str().unwrap().to_owned())
        })
        .expect("the host closed stdout before it was ready");
    let lifecycle = Lifecycle::connect(&url);
    Host {
        child,
        url,
        _lifecycle: lifecycle,
    }
}

/// 扮演 `ftai app` 的一条宿主协议连接。
struct App {
    socket: Socket,
    next: u64,
    /// `app.open` 的请求 id 与应用 id。
    open: u64,
    id: Value,
    /// 等别的答复时读到的帧。
    pending: Vec<Value>,
}

impl App {
    /// 发 `app.open`，读到 `opened`；打不开时返回错误帧。
    fn open(host: &Host, profile: &str, args: &[&str], cwd: &Path) -> Result<App, Value> {
        App::open_with(
            host,
            json!({ "profile": profile, "args": args, "cwd": cwd }),
        )
    }

    /// 同 [`App::open`]，`app.open` 的参数整个给出。
    fn open_with(host: &Host, params: Value) -> Result<App, Value> {
        let (socket, _) = tungstenite::connect(&host.url).unwrap();
        let mut app = App {
            socket,
            next: 1,
            open: 1,
            id: Value::Null,
            pending: Vec::new(),
        };
        app.send(json!({ "id": 1, "method": "app.open", "params": params }));
        let frame = app.frame();
        if let Some(error) = frame.get("error") {
            return Err(error.clone());
        }
        assert_eq!(frame["item"]["type"], "opened", "{frame}");
        app.id = frame["item"]["id"].clone();
        Ok(app)
    }

    fn send(&mut self, frame: Value) {
        self.socket
            .send(tungstenite::Message::text(frame.to_string()))
            .unwrap();
    }

    fn frame(&mut self) -> Value {
        if let tungstenite::stream::MaybeTlsStream::Plain(stream) = self.socket.get_ref() {
            stream
                .set_read_timeout(Some(Duration::from_secs(15)))
                .unwrap();
        }
        loop {
            if let tungstenite::Message::Text(text) = self.socket.read().unwrap() {
                return serde_json::from_str(&text).unwrap();
            }
        }
    }

    /// 调一个方法，等它的答复；期间到的 `app.open` 推送留给 [`App::until_exit`]（这里的用例在答复前不会有推送要看）。
    fn call(&mut self, method: &str, params: Value) -> Value {
        self.next += 1;
        let id = self.next;
        self.send(json!({ "id": id, "method": method, "params": params }));
        loop {
            let frame = self.frame();
            if frame["id"] == id {
                return frame;
            }
            self.pending.push(frame);
        }
    }

    fn input(&mut self, data: &str) {
        let id = self.id.clone();
        let reply = self.call(
            "app.input",
            json!({ "id": id, "data": STANDARD.encode(data) }),
        );
        assert!(reply.get("error").is_none(), "{reply}");
    }

    fn close_input(&mut self) {
        let id = self.id.clone();
        let reply = self.call("app.closeInput", json!({ "id": id }));
        assert!(reply.get("error").is_none(), "{reply}");
    }

    /// 读 `app.open` 的推送直到满足条件，返回期间收到的全部推送。
    fn until(&mut self, done: impl Fn(&Value) -> bool) -> Vec<Value> {
        let mut items: Vec<Value> = std::mem::take(&mut self.pending)
            .into_iter()
            .filter(|frame| frame["id"] == self.open)
            .map(|frame| frame["item"].clone())
            .collect();
        if items.iter().any(&done) {
            return items;
        }
        loop {
            let frame = self.frame();
            if frame["id"] != self.open {
                continue;
            }
            let Some(item) = frame.get("item") else {
                panic!("app.open ended without the expected item: {frame}");
            };
            items.push(item.clone());
            if done(item) {
                return items;
            }
        }
    }

    fn until_exit(&mut self) -> (String, String, Vec<Value>, i64) {
        let items = self.until(|item| item["type"] == "exit");
        let code = items.last().unwrap()["code"].as_i64().unwrap();
        (
            decoded(&items, "stdout"),
            decoded(&items, "stderr"),
            items,
            code,
        )
    }
}

/// 推送里某一种（`stdout`、`stderr`）的字节连起来。
fn decoded(items: &[Value], kind: &str) -> String {
    items
        .iter()
        .filter(|item| item["type"] == kind)
        .map(|item| {
            String::from_utf8(STANDARD.decode(item["data"].as_str().unwrap()).unwrap()).unwrap()
        })
        .collect()
}

fn pids(dir: &Path) -> Vec<u32> {
    std::fs::read_to_string(dir.join("runtime/lib/pids"))
        .unwrap_or_default()
        .lines()
        .map(|line| line.parse().unwrap())
        .collect()
}

fn alive(pid: u32) -> bool {
    Command::new("kill")
        .args(["-0", &pid.to_string()])
        .status()
        .is_ok_and(|status| status.success())
}

#[test]
fn arguments_and_stdio_reach_the_plugins_and_the_plugin_picks_the_exit_code() {
    if !has_node() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let host = start(dir.path());
    let cwd = dir.path().join("work");
    std::fs::create_dir_all(&cwd).unwrap();
    let mut app = App::open(&host, "demo", &["--stdio", "x"], &cwd).unwrap();
    let started = app.until(|item| item["type"] == "stdout");
    assert!(
        started.iter().any(|item| item["type"] == "started"),
        "{started:?}"
    );
    app.input("hello\n");
    app.close_input();
    let (stdout, stderr, _, code) = app.until_exit();
    // stderr 那一行可能先于第一条 stdout 到，在 `started` 里
    let stderr = decoded(&started, "stderr") + &stderr;
    assert_eq!(decoded(&started, "stdout"), "ready --stdio x\n");
    assert!(stdout.contains("HELLO\n"), "{stdout}");
    assert!(stdout.ends_with("bye\n"), "{stdout}");
    // 工作目录是调用方给的
    let cwd = cwd.canonicalize().unwrap();
    assert!(
        stderr.contains(&format!("warn {}", cwd.display())),
        "{stderr}"
    );
    assert_eq!(code, 7);
}

/// 应用进程的环境是 `app.open` 给的（`ftai` 自己的），不是后台服务的；宿主要设的几项照设。
#[test]
fn the_app_process_runs_with_the_callers_env() {
    if !has_node() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let host = start(dir.path());
    let mut app = App::open_with(
        &host,
        json!({
            "profile": "demo",
            "args": ["env"],
            "cwd": dir.path(),
            "env": { "OD_PROBE": "probe", "ELECTRON_RUN_AS_NODE": "0" },
        }),
    )
    .unwrap();
    let (stdout, _, _, code) = app.until_exit();
    // 宿主的 FTAI_HOST_HOME 不在里面；ELECTRON_RUN_AS_NODE 以宿主的为准
    assert_eq!(stdout, "ready env\nenv probe - 1\n");
    assert_eq!(code, 0);
}

#[test]
fn a_crashed_app_process_ends_with_one_and_is_not_restarted() {
    if !has_node() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let host = start(dir.path());
    let mut app = App::open(&host, "demo", &["crash"], dir.path()).unwrap();
    let (stdout, _, _, code) = app.until_exit();
    assert_eq!(stdout, "ready crash\n");
    assert_eq!(code, 1);
    std::thread::sleep(Duration::from_millis(800));
    assert_eq!(pids(dir.path()).len(), 1, "the app process was restarted");
}

#[test]
fn a_plugin_that_does_not_load_fails_the_app() {
    if !has_node() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let host = start(dir.path());
    let mut app = App::open(&host, "demo", &["fail"], dir.path()).unwrap();
    let (stdout, _, items, code) = app.until_exit();
    let failed = items.iter().find(|item| item["type"] == "failed").unwrap();
    assert_eq!(failed["failures"][0]["name"], "broken");
    assert!(!items.iter().any(|item| item["type"] == "started"));
    // 没有 `app.ready`，插件没写出东西
    assert_eq!(stdout, "");
    assert_eq!(code, 1);
}

#[test]
fn cancelling_the_subscription_ends_the_app_process() {
    if !has_node() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let host = start(dir.path());
    let mut app = App::open(&host, "demo", &[], dir.path()).unwrap();
    app.until(|item| item["type"] == "stdout");
    let pid = pids(dir.path())[0];
    assert!(alive(pid));
    let open = app.open;
    app.send(json!({ "cancel": open }));
    let deadline = Instant::now() + Duration::from_secs(10);
    while alive(pid) && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(50));
    }
    assert!(!alive(pid), "the app process outlived its subscription");
}

#[test]
fn two_apps_of_one_profile_run_side_by_side() {
    if !has_node() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let host = start(dir.path());
    let mut first = App::open(&host, "demo", &["one"], dir.path()).unwrap();
    let mut second = App::open(&host, "demo", &["two"], dir.path()).unwrap();
    assert_ne!(first.id, second.id);
    first.until(|item| item["type"] == "stdout");
    second.until(|item| item["type"] == "stdout");
    second.input("b");
    first.input("a");
    first.close_input();
    second.close_input();
    let (first_out, _, _, first_code) = first.until_exit();
    let (second_out, _, _, second_code) = second.until_exit();
    assert_eq!(first_out, "Abye\n");
    assert_eq!(second_out, "Bbye\n");
    assert_eq!((first_code, second_code), (7, 7));
    assert_eq!(pids(dir.path()).len(), 2);
}

#[test]
fn profiles_are_checked_before_anything_starts() {
    if !has_node() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let host = start(dir.path());
    let missing = App::open(&host, "nope", &[], dir.path()).err().unwrap();
    assert_eq!(missing["code"], "profile/not-found");
    for name in ["../demo", "", "a/b"] {
        let invalid = App::open(&host, name, &[], dir.path()).err().unwrap();
        assert_eq!(invalid["code"], "invalid_params", "{name}");
    }
    let relative = App::open(&host, "demo", &[], Path::new("work"))
        .err()
        .unwrap();
    assert_eq!(relative["code"], "invalid_params");
    assert!(pids(dir.path()).is_empty());
}

/// 应用建的会话记下来源（profile）与列不列出，不给 `listed` 时列出；从它分叉出的会话沿用来源，不重复记。
#[test]
fn sessions_the_app_creates_and_forks_record_the_app() {
    if !has_node() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let host = start(dir.path());
    let mut app = App::open_with(
        &host,
        json!({ "profile": "demo", "args": ["listed"], "cwd": dir.path() }),
    )
    .unwrap();
    let (stdout, _, _, code) = app.until_exit();
    assert_eq!(code, 0, "{stdout}");
    let line = stdout.lines().last().unwrap();
    let result: Value = serde_json::from_str(line.strip_prefix("listed ").unwrap()).unwrap();
    let hidden = json!([{ "profile": "demo", "listed": false, "editable": false }]);
    assert_eq!(result["hidden"], hidden);
    assert_eq!(
        result["shown"],
        json!([{ "profile": "demo", "listed": true, "editable": false }])
    );
    assert_eq!(result["fork"], hidden);
}

/// 照 npm 的格式（`package/` 目录下）把一个插件打成 .tgz，放在 `dir` 下。
/// 入口给的预设（`ftai app --preset`）：应用进程建的会话交到插件手里时已经是这个预设；不给时是核心的默认；认不出的在起进程
/// 之前报错，带上认得的预设。
#[test]
fn the_entry_preset_applies_to_the_sessions_the_app_creates() {
    if !has_node() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let host = start(dir.path());
    for (preset, expected) in [
        (Some("danger-full-access"), "danger-full-access"),
        (Some("read-only"), "read-only"),
        (None, "workspace-write"),
    ] {
        let mut app = App::open_with(
            &host,
            json!({ "profile": "demo", "args": ["preset"], "cwd": dir.path(), "preset": preset }),
        )
        .unwrap();
        let (stdout, _, _, code) = app.until_exit();
        assert_eq!(code, 0, "{stdout}");
        assert!(
            stdout.ends_with(&format!("preset {expected}\n")),
            "{stdout}"
        );
    }
    let refused = App::open_with(
        &host,
        json!({ "profile": "demo", "args": [], "cwd": dir.path(), "preset": "nope" }),
    )
    .err()
    .unwrap();
    assert_eq!(refused["code"], "permission/unknown-preset");
    assert_eq!(refused["details"]["preset"], "nope");
    assert_eq!(
        refused["details"]["available"],
        json!([
            "read-only",
            "workspace-write",
            "guardian",
            "danger-full-access"
        ])
    );
}

fn pack(dir: &Path, manifest: &Value) -> std::path::PathBuf {
    let root = dir.join(manifest["version"].as_str().unwrap());
    std::fs::create_dir_all(root.join("package")).unwrap();
    std::fs::write(root.join("package/package.json"), manifest.to_string()).unwrap();
    std::fs::write(root.join("package/index.js"), "export const name = 'od'\n").unwrap();
    let file = root.join("plugin.tgz");
    let status = Command::new("tar")
        .args([
            "-czf",
            file.to_str().unwrap(),
            "-C",
            root.to_str().unwrap(),
            "package",
        ])
        // macOS 的 tar 默认带上扩展属性的 ._ 文件
        .env("COPYFILE_DISABLE", "1")
        .status()
        .unwrap();
    assert!(status.success());
    file
}

/// 本地包文件装进新的 profile、应用进程加载它、卸载后不再加载；与一方插件同名的不装；没有的 profile 报错。用仓库里随插件
/// 运行时分发的那份 pnpm 真实安装，找不到时跳过。
#[test]
fn profile_plugins_are_installed_loaded_and_removed() {
    let repo_runtime =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../packages/plugin-runtime");
    if !has_node()
        || !repo_runtime
            .join("node_modules/pnpm/bin/pnpm.mjs")
            .is_file()
    {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let host = start(dir.path());
    // 装插件用插件运行时里的 pnpm 与 node 垫片：借仓库里的
    let runtime = dir.path().join("runtime");
    std::fs::create_dir_all(runtime.join("node_modules")).unwrap();
    std::os::unix::fs::symlink(
        repo_runtime.join("node_modules/pnpm"),
        runtime.join("node_modules/pnpm"),
    )
    .unwrap();
    std::os::unix::fs::symlink(repo_runtime.join("bin"), runtime.join("bin")).unwrap();

    let missing = try_call(&host.url, "profiles.plugins", json!({ "profile": "od" })).unwrap_err();
    assert_eq!(missing["code"], "profile/not-found");
    let manifest = |name: &str| json!({ "name": name, "version": "0.1.0", "type": "module", "ftai": { "host": "./index.js", "contract": "^2.0.0" } });
    let tarball = pack(&dir.path().join("od"), &manifest("@acme/od"));
    let installed = call(
        &host.url,
        "profiles.install",
        json!({ "profile": "od", "tarball": tarball }),
    );
    assert_eq!(installed["name"], "@acme/od");
    assert_eq!(
        installed["plugins"],
        json!([{ "name": "@acme/od", "version": "0.1.0" }])
    );
    std::fs::remove_file(&tarball).unwrap();

    let mut app = App::open(&host, "od", &[], dir.path()).unwrap();
    app.close_input();
    let (_, _, _, code) = app.until_exit();
    assert_eq!(code, 7);
    let activated = std::fs::read_to_string(runtime.join("lib/activated")).unwrap();
    assert_eq!(activated, "@acme/od\n");

    // 与一方插件同名：拿得到一方身份，不装。测试的宿主解析不出随应用分发的插件，名字照样保留
    let first_party = pack(
        &dir.path().join("first-party"),
        &manifest("@ftai/plugin-remote-control"),
    );
    let reserved = try_call(
        &host.url,
        "profiles.install",
        json!({ "profile": "od", "tarball": first_party }),
    )
    .unwrap_err();
    assert_eq!(reserved["code"], "reserved_plugin_name");

    let removed = call(
        &host.url,
        "profiles.uninstall",
        json!({ "profile": "od", "name": "@acme/od" }),
    );
    assert_eq!(removed, json!([]));
    let again = try_call(
        &host.url,
        "profiles.uninstall",
        json!({ "profile": "od", "name": "@acme/od" }),
    )
    .unwrap_err();
    assert_eq!(again["code"], "profile/plugin-not-installed");
    let mut app = App::open(&host, "od", &[], dir.path()).unwrap();
    app.close_input();
    app.until_exit();
    let activated = std::fs::read_to_string(runtime.join("lib/activated")).unwrap();
    assert_eq!(activated, "@acme/od\n\n");
}
