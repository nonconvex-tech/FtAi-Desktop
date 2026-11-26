//! 走真实 Unix socket、进程内起服务（假系统）：
//! 场景 2、3（连接上的收发）、4（正式核对）、5（单实例，进程内部分）、
//! 6（编号表跨连接保留、闲置退出）、7（socket 位置与权限）。
//! 正式核对不认 `--socket`，所以只能在进程内构造服务来测。
#![cfg(target_os = "macos")]

mod common;

use common::socket::*;
use common::*;
use cu_helper::config::{Limits, default_socket_path, screenshot_dir_for};
use cu_helper::peer::{PeerRejection, verify_executable};
use cu_helper::server::{BindError, Server};
use cu_helper::service::Service;
use cu_protocol::{AppFindResult, AppStateResult, MAX_LINE_BYTES, PeerCheck};
use serde_json::{Value, json};
use std::ffi::CStr;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

const EXIT_WAIT: Duration = Duration::from_secs(10);

fn limits_with_idle(idle: Duration) -> Limits {
    Limits {
        idle_timeout: idle,
        ..test_limits()
    }
}

// ---------- 场景 2、3：连接上的收发 ----------

#[test]
fn 坏请求之后连接不断后续照常() {
    let dir = TempDir::new();
    let socket = dir.socket();
    let server = start_server(
        FakeSystem::new().with_app(textedit()),
        test_limits(),
        PeerCheck::SameUser,
        &socket,
    );
    let mut client = Client::connect(&socket).expect("连得上");

    client.send_raw("{这不是 JSON\n");
    let reply = client.read_reply();
    assert_eq!(rpc_code(&reply), -32700, "{reply}");
    assert!(reply["id"].is_null());

    let reply = client.call(json!(2), "no.such", None);
    assert_eq!(rpc_code(&reply), -32601);
    assert_eq!(reply["id"], 2);

    let reply = client.call(json!(3), "app.state", Some(json!({})));
    assert_eq!(rpc_code(&reply), -32602);
    assert_eq!(reply["id"], 3);

    let reply = client.call(json!(4), "hello", None);
    assert_eq!(reply["id"], 4);
    assert_eq!(reply["result"]["protocol_version"], 1);

    drop(client);
    join_within(server, EXIT_WAIT).expect("闲置退出");
}

#[test]
fn 同一连接连发的请求按顺序回复_id_一一对上() {
    let dir = TempDir::new();
    let socket = dir.socket();
    // 第一个请求读一个稍慢的窗口：并发处理、谁先完成先回的实现会把顺序打乱。
    let slowish = app(
        "com.example.slowish",
        "稍慢",
        650,
        vec![window(
            51,
            true,
            flat_window("按钮", 20, Duration::from_millis(5)),
        )],
    );
    let server = start_server(
        FakeSystem::new().with_app(slowish),
        test_limits(),
        PeerCheck::SameUser,
        &socket,
    );
    let mut client = Client::connect(&socket).expect("连得上");

    let ids = [json!(1), json!("二"), json!(3), json!(4), json!("五")];
    let batch = [
        request_line(
            ids[0].clone(),
            "app.state",
            Some(json!({ "bundle_id": "com.example.slowish" })),
        ),
        request_line(ids[1].clone(), "hello", None),
        request_line(ids[2].clone(), "no.such", None),
        request_line(ids[3].clone(), "permissions.status", None),
        request_line(ids[4].clone(), "hello", None),
    ];
    // 一次写出，不等回复。
    client.send_raw(&format!("{}\n", batch.join("\n")));

    let replies: Vec<Value> = (0..ids.len()).map(|_| client.read_reply()).collect();
    let got: Vec<&Value> = replies.iter().map(|r| &r["id"]).collect();
    let want: Vec<&Value> = ids.iter().collect();
    assert_eq!(got, want, "回复顺序与请求一致");

    let state: AppStateResult = result_of(&replies[0]);
    assert_eq!(state.total_elements, 20);
    assert_eq!(replies[1]["result"]["protocol_version"], 1);
    assert_eq!(rpc_code(&replies[2]), -32601);
    assert_eq!(replies[3]["result"]["accessibility"], true);

    drop(client);
    join_within(server, EXIT_WAIT).expect("闲置退出");
}

// ---------- 场景 5：单实例（进程内） ----------

#[test]
fn 已有实例在服务时再绑定同一路径报已在运行_旧的照常() {
    let dir = TempDir::new();
    let socket = dir.socket();
    let first = start_server(
        FakeSystem::new(),
        limits_with_idle(Duration::from_secs(2)),
        PeerCheck::SameUser,
        &socket,
    );

    let second = Server::bind(
        &socket,
        Service::new(FakeSystem::new(), test_limits(), PeerCheck::SameUser),
    );
    match second {
        Err(BindError::AlreadyRunning) => {}
        Err(other) => panic!("期望已在运行，实际：{other:?}"),
        Ok(_) => panic!("同一路径不能再绑定成功"),
    }

    assert!(socket.exists(), "新的退出不能删掉旧实例的 socket");
    let mut client = Client::connect(&socket).expect("旧实例照常可连");
    assert_eq!(
        client.call(json!(1), "hello", None)["result"]["protocol_version"],
        1
    );

    drop(client);
    join_within(first, EXIT_WAIT).expect("闲置退出");
}

// ---------- 截图目录：位置、启动时清残留、退出时清空 ----------

#[test]
fn 截图目录名由_socket_文件名派生_开发版与正式版互不干扰() {
    assert_eq!(
        screenshot_dir_for(Path::new("/tmp/x/ftai-cu.sock")),
        Path::new("/tmp/x/ftai-cu-screenshots")
    );
    assert_eq!(
        screenshot_dir_for(Path::new("/tmp/x/ftai-cu-dev.sock")),
        Path::new("/tmp/x/ftai-cu-dev-screenshots")
    );
    // 带 `--socket` 拉起的实例跟着自己的 socket 走，不碰默认目录。
    assert_eq!(
        screenshot_dir_for(Path::new("/tmp/y/s.sock")),
        Path::new("/tmp/y/s-screenshots")
    );
}

#[test]
fn 默认截图目录与默认_socket_同在本用户临时目录下() {
    let name = if cfg!(feature = "dev-peer") {
        "ftai-cu-dev-screenshots"
    } else {
        "ftai-cu-screenshots"
    };
    let socket = default_socket_path().expect("取得到默认路径");
    assert_eq!(screenshot_dir_for(&socket), user_temp_dir().join(name));
}

#[test]
fn 绑定成功时清空上次崩溃留下的截图() {
    let dir = TempDir::new();
    let socket = dir.socket();
    let shots = dir.path().join("shots");
    let leftover = plant_screenshot(&shots);

    let server = start_server(
        FakeSystem::new().with_screenshot_dir(shots.clone()),
        limits_with_idle(Duration::from_secs(1)),
        PeerCheck::SameUser,
        &socket,
    );

    assert!(!leftover.exists(), "残留的截图要在开始服务前清掉");
    assert_eq!(files_in(&shots), Vec::<String>::new());
    join_within(server, EXIT_WAIT).expect("闲置退出");
}

#[test]
fn 已有实例在服务时_新实例绑定失败也不碰它的截图() {
    let dir = TempDir::new();
    let socket = dir.socket();
    let shots = dir.path().join("shots");
    let first = start_server(
        FakeSystem::new().with_screenshot_dir(shots.clone()),
        limits_with_idle(Duration::from_secs(1)),
        PeerCheck::SameUser,
        &socket,
    );
    let in_use = plant_screenshot(&shots);

    let second = Server::bind(
        &socket,
        Service::new(
            FakeSystem::new().with_screenshot_dir(shots.clone()),
            test_limits(),
            PeerCheck::SameUser,
        ),
    );
    assert!(matches!(second, Err(BindError::AlreadyRunning)));
    assert!(in_use.exists(), "旧实例刚交出去的路径不能被新实例清掉");

    join_within(first, EXIT_WAIT).expect("闲置退出");
}

#[test]
fn 闲置退出时清空截图目录_交出去的路径随之失效() {
    let dir = TempDir::new();
    let socket = dir.socket();
    let shots = dir.path().join("shots");
    let server = start_server(
        FakeSystem::new()
            .with_app(textedit())
            .with_screenshot_dir(shots.clone()),
        limits_with_idle(Duration::from_secs(1)),
        PeerCheck::SameUser,
        &socket,
    );

    let mut client = Client::connect(&socket).expect("连得上");
    let state: AppStateResult = result_of(&client.call(
        json!(1),
        "app.state",
        Some(json!({ "bundle_id": TEXTEDIT, "screenshot": {} })),
    ));
    let path = PathBuf::from(state.screenshot.expect("要截图").path);
    assert!(path.exists(), "退出前文件要在");
    drop(client);

    join_within(server, EXIT_WAIT).expect("闲置退出");
    assert!(!path.exists());
    assert_eq!(files_in(&shots), Vec::<String>::new());
}

// ---------- 后台监视：小程序退出时不留线程卡住收尾 ----------

#[test]
fn 小程序退出时后台监视跟着结束_不卡收尾() {
    let dir = TempDir::new();
    let socket = dir.socket();
    let system = FakeSystem::new()
        .with_app(textedit())
        .with_frontmost(TEXTEDIT)
        .with_app(launchable_app(
            "com.example.coldstart",
            "冷启动的应用",
            7100,
            vec![],
            None,
        ));
    let front_reads = system.front_reads.clone();
    // 监视时限远长于闲置时限：退出只能是因为服务退出，不是因为时限到了。
    let limits = Limits {
        launch_wait: Duration::from_millis(50),
        launch_watch: Duration::from_secs(60),
        focus_poll: Duration::from_millis(10),
        idle_timeout: Duration::from_millis(300),
        ..test_limits()
    };
    let server = start_server(system, limits, PeerCheck::SameUser, &socket);

    let mut client = Client::connect(&socket).expect("连得上");
    let reply = client.call(
        json!(1),
        "app.state",
        Some(json!({ "bundle_id": "com.example.coldstart" })),
    );
    assert_eq!(business_code(&reply), "app_launching");
    let reads = *front_reads.lock().unwrap();
    assert!(
        wait_until(Duration::from_secs(1), || *front_reads.lock().unwrap()
            > reads),
        "报完启动中，后台还在盯"
    );
    drop(client);

    // 收尾不等监视线程。
    join_within(server, Duration::from_secs(3)).expect("闲置退出");
    std::thread::sleep(Duration::from_millis(50));
    let reads = *front_reads.lock().unwrap();
    std::thread::sleep(Duration::from_millis(100));
    assert_eq!(*front_reads.lock().unwrap(), reads, "退出后不再看前台");
}

// ---------- 场景 6：编号表跨连接保留、闲置退出 ----------

#[test]
fn 闲置时长内重连还能用上次的编号表() {
    let dir = TempDir::new();
    let socket = dir.socket();
    let server = start_server(
        FakeSystem::new().with_app(textedit()),
        limits_with_idle(Duration::from_secs(2)),
        PeerCheck::SameUser,
        &socket,
    );

    let state: AppStateResult = {
        let mut first = Client::connect(&socket).expect("连得上");
        result_of(&first.call(
            json!(1),
            "app.state",
            Some(json!({ "bundle_id": TEXTEDIT })),
        ))
    };
    // 第一个连接已断开；闲置时长（2 秒）内马上重连。
    let mut second = Client::connect(&socket).expect("闲置时长内还在");
    let found: AppFindResult = result_of(&second.call(
        json!(2),
        "app.find",
        Some(json!({ "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW, "text": "下载" })),
    ));
    let expected: Vec<_> = state
        .elements
        .iter()
        .filter(|e| e.value.as_deref() == Some("下载"))
        .cloned()
        .collect();
    assert_eq!(expected.len(), 1);
    assert_eq!(found.elements, expected, "用的是上一个连接建的编号表");

    drop(second);
    join_within(server, EXIT_WAIT).expect("闲置退出");
    assert!(!socket.exists(), "退出时删掉 socket 文件");
}

#[test]
fn 有客户端连着时不退出_最后一个断开后超过闲置时长退出并删掉_socket() {
    let dir = TempDir::new();
    let socket = dir.socket();
    let server = start_server(
        FakeSystem::new(),
        limits_with_idle(Duration::from_secs(1)),
        PeerCheck::SameUser,
        &socket,
    );

    let mut client = Client::connect(&socket).expect("连得上");
    assert_eq!(
        client.call(json!(1), "hello", None)["result"]["protocol_version"],
        1
    );
    // 连着超过闲置时长：不能退出。
    std::thread::sleep(Duration::from_millis(2_500));
    assert!(!server.is_finished(), "还有客户端连着，不能闲置退出");
    assert_eq!(
        client.call(json!(2), "hello", None)["result"]["protocol_version"],
        1
    );

    drop(client);
    join_within(server, EXIT_WAIT).expect("run 正常返回");
    assert!(!socket.exists(), "退出时删掉 socket 文件");
}

// ---------- 场景 7：socket 位置与权限 ----------

#[test]
fn socket_只有本用户能访问() {
    let dir = TempDir::new();
    let socket = dir.socket();
    let server = start_server(
        FakeSystem::new(),
        test_limits(),
        PeerCheck::SameUser,
        &socket,
    );
    let mode = socket_mode(&socket);
    assert_eq!(mode & 0o077, 0, "组与其他人不能有任何权限：{mode:o}");
    let mut client = Client::connect(&socket).expect("本用户连得上");
    assert_eq!(
        client.call(json!(1), "hello", None)["result"]["protocol_version"],
        1
    );
    drop(client);
    join_within(server, EXIT_WAIT).expect("闲置退出");
}

/// 本用户临时目录，与小程序用同一个系统接口取，不看 TMPDIR。
fn user_temp_dir() -> PathBuf {
    let mut buffer = vec![0 as libc::c_char; 1024];
    let written = unsafe {
        libc::confstr(
            libc::_CS_DARWIN_USER_TEMP_DIR,
            buffer.as_mut_ptr(),
            buffer.len(),
        )
    };
    assert!(
        written > 0 && written <= buffer.len(),
        "confstr 取不到本用户临时目录"
    );
    let text = unsafe { CStr::from_ptr(buffer.as_ptr()) };
    PathBuf::from(text.to_str().expect("路径是 UTF-8"))
}

#[test]
fn 默认_socket_在本用户临时目录下() {
    let name = if cfg!(feature = "dev-peer") {
        "ftai-cu-dev.sock"
    } else {
        "ftai-cu.sock"
    };
    let expected = user_temp_dir().join(name);
    assert_eq!(default_socket_path().expect("取得到默认路径"), expected);
    assert!(
        expected.to_string_lossy().starts_with("/var/folders/")
            || expected
                .to_string_lossy()
                .starts_with("/private/var/folders/"),
        "本用户临时目录形如 /var/folders/…/T/：{}",
        expected.display()
    );
}

// ---------- 场景 4：正式核对 ----------

const FTAI_RELEASE: &str = "/Applications/FtAi Desktop.app/Contents/MacOS/FtAi Desktop";

#[test]
fn 正式核对认本机_ftai_正式版() {
    if cu_helper::peer::TEAM_ID.is_none() {
        note("跳过：编译时未配置 FTAI_APPLE_TEAM_ID / APPLE_TEAM_ID");
        return;
    }
    let path = Path::new(FTAI_RELEASE);
    if !path.exists() {
        note(&format!(
            "跳过：本机没装 FtAi Desktop 正式版（{FTAI_RELEASE}）"
        ));
        return;
    }
    assert_eq!(verify_executable(path), Ok(()));
}

#[test]
fn 正式核对拒绝_ad_hoc_签名的程序() {
    // 拷一份测试程序自己，强制重签成 ad-hoc，保证被测的确实是 ad-hoc 签名。
    let dir = TempDir::new();
    let copy = dir.path().join("adhoc-program");
    std::fs::copy(std::env::current_exe().expect("取得到测试程序路径"), &copy).expect("拷贝");
    let status = Command::new("codesign")
        .args(["--force", "--sign", "-"])
        .arg(&copy)
        .status()
        .expect("运行 codesign");
    assert!(status.success(), "ad-hoc 重签失败");
    assert_eq!(verify_executable(&copy), Err(PeerRejection::NotTeamSigned));
}

#[test]
fn 正式核对拒绝系统自带程序() {
    for program in ["/bin/ls", "/usr/bin/true"] {
        assert_eq!(
            verify_executable(Path::new(program)),
            Err(PeerRejection::NotTeamSigned),
            "{program}"
        );
    }
}

#[test]
fn 没通过核对的客户端收到_peer_rejected_后被断开() {
    // 正式核对的服务，连上来的是测试程序自己（ad-hoc 或没签名）：必须被拒。
    let dir = TempDir::new();
    let socket = dir.socket();
    let server = start_server(FakeSystem::new(), test_limits(), PeerCheck::Team, &socket);
    let mut client = Client::connect(&socket).expect("连接本身能建立");
    client.send_raw(&format!("{}\n", request_line(json!(1), "hello", None)));
    let reply = client.read_reply();
    assert_eq!(business_code(&reply), "peer_rejected");
    assert!(
        reply.get("result").is_none(),
        "被拒的连接拿不到任何结果：{reply}"
    );
    assert!(client.at_eof(), "回了 peer_rejected 之后要断开");
    drop(client);
    join_within(server, EXIT_WAIT).expect("闲置退出");
}

// ---------- 单行上限 ----------

/// 一行正好 `len` 字节（不含换行）的 hello 请求：在结尾的 `}` 前补空格（JSON 允许），不加额外字段。
fn padded_hello(id: u64, len: usize) -> String {
    let head = format!(r#"{{"jsonrpc":"2.0","id":{id},"method":"hello""#);
    let line = format!("{head}{}}}", " ".repeat(len - head.len() - 1));
    assert_eq!(line.len(), len);
    line
}

#[test]
fn 一行正好到上限照常处理() {
    let dir = TempDir::new();
    let socket = dir.socket();
    let server = start_server(
        FakeSystem::new(),
        test_limits(),
        PeerCheck::SameUser,
        &socket,
    );
    let mut client = Client::connect(&socket).expect("连得上");
    client.send_raw(&format!("{}\n", padded_hello(1, MAX_LINE_BYTES)));
    let reply = client.read_reply();
    assert_eq!(reply["id"], 1, "{}", short(&reply));
    assert_eq!(reply["result"]["protocol_version"], 1, "{}", short(&reply));
    drop(client);
    join_within(server, EXIT_WAIT).expect("闲置退出");
}

#[test]
fn 一行超过上限回_32600_并断开_新连接照常() {
    let dir = TempDir::new();
    let socket = dir.socket();
    let server = start_server(
        FakeSystem::new(),
        test_limits(),
        PeerCheck::SameUser,
        &socket,
    );
    let mut client = Client::connect(&socket).expect("连得上");
    // 多一个字节；内容本身是合法的 hello，只因为太长被拒。
    client.send_raw(&format!("{}\n", padded_hello(1, MAX_LINE_BYTES + 1)));
    let reply = client.read_reply();
    assert_eq!(rpc_code(&reply), -32600, "{}", short(&reply));
    assert!(reply["id"].is_null(), "{}", short(&reply));
    assert!(client.at_eof(), "回了错误之后要断开这个连接");
    drop(client);

    let mut fresh = Client::connect(&socket).expect("新的连接照常可连");
    assert_eq!(
        fresh.call(json!(2), "hello", None)["result"]["protocol_version"],
        1
    );
    drop(fresh);
    join_within(server, EXIT_WAIT).expect("闲置退出");
}

/// 失败信息里只放回复的开头，免得把 1 MiB 的内容打出来。
fn short(reply: &Value) -> String {
    reply.to_string().chars().take(300).collect()
}
