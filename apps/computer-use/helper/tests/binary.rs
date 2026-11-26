//! 拉起 `dev-peer` 构建的小程序二进制，用临时 socket 与很短的闲置时长：
//! 场景 1（开发版 hello）、2（真实二进制上连接不断）、5（单实例）、6（闲置退出）、7（权限），
//! 以及日志位置。拉起时 `HOME` 指向测试自己的临时目录，日志不落进开发者的 `~/Library/Logs`。
//!
//! 二进制里是真实的 macOS 系统实现，这里只调不需要系统权限的方法（hello、协议错误），
//! 结果不随机器的权限变化。不带 `dev-peer` 构建时二进制不认 `--socket`，整个文件跳过。
#![cfg(all(target_os = "macos", feature = "dev-peer"))]

mod common;

use common::socket::*;
use common::*;
use cu_helper::config::screenshot_dir_for;
use serde_json::json;
use std::time::Duration;

const EXIT_WAIT: Duration = Duration::from_secs(10);

#[test]
fn 开发版_hello_回报协议版本_1_与同一用户核对() {
    let dir = TempDir::new();
    let socket = dir.socket();
    let mut helper = HelperProcess::spawn(&dir, 30);
    let mut client = helper.connect_when_ready(&socket);
    let reply = client.call(json!(1), "hello", None);
    assert_eq!(reply["result"]["protocol_version"], 1, "{reply}");
    assert_eq!(reply["result"]["peer_check"], "same_user", "{reply}");
}

#[test]
fn 开发版坏请求之后连接不断() {
    let dir = TempDir::new();
    let socket = dir.socket();
    let mut helper = HelperProcess::spawn(&dir, 30);
    let mut client = helper.connect_when_ready(&socket);

    client.send_raw("{这不是 JSON\n");
    assert_eq!(rpc_code(&client.read_reply()), -32700);
    let reply = client.call(json!(2), "no.such", None);
    assert_eq!(rpc_code(&reply), -32601);
    let reply = client.call(json!(3), "app.windows", Some(json!({})));
    assert_eq!(rpc_code(&reply), -32602);
    let reply = client.call(json!(4), "hello", None);
    assert_eq!(reply["result"]["protocol_version"], 1);
}

#[test]
fn 开发版_socket_只有本用户能访问() {
    let dir = TempDir::new();
    let socket = dir.socket();
    let mut helper = HelperProcess::spawn(&dir, 30);
    let _client = helper.connect_when_ready(&socket);
    let mode = socket_mode(&socket);
    assert_eq!(mode & 0o077, 0, "组与其他人不能有任何权限：{mode:o}");
}

// ---------- 场景 5：单实例 ----------

#[test]
fn 已有实例在跑时新起的退出_旧的照常服务() {
    let dir = TempDir::new();
    let socket = dir.socket();
    let mut old = HelperProcess::spawn(&dir, 30);
    drop(old.connect_when_ready(&socket));

    let mut new = HelperProcess::spawn(&dir, 30);
    assert!(
        new.wait_exit(EXIT_WAIT).is_some(),
        "已有实例时新起的要自己退出"
    );

    assert!(old.running(), "旧实例不受影响");
    assert!(socket.exists(), "新的退出时不能删掉旧实例的 socket");
    let mut client = Client::connect(&socket).expect("旧实例照常可连");
    assert_eq!(
        client.call(json!(1), "hello", None)["result"]["protocol_version"],
        1
    );
}

#[test]
fn 两个几乎同时启动只留一个() {
    // 抢同一个 socket 有时序成分，多跑几轮，每轮都必须只留一个。
    for round in 1..=3 {
        let dir = TempDir::new();
        let socket = dir.socket();
        let mut a = HelperProcess::spawn(&dir, 30);
        let mut b = HelperProcess::spawn(&dir, 30);

        assert!(
            wait_until(EXIT_WAIT, || !a.running() || !b.running()),
            "第 {round} 轮：两个都没退出"
        );
        // 给后退出的那个一点时间：若两个都会退出，这里能看出来。
        std::thread::sleep(Duration::from_millis(500));
        let alive = [a.running(), b.running()];
        assert_eq!(
            alive.iter().filter(|&&running| running).count(),
            1,
            "第 {round} 轮：应恰好留下一个，实际 {alive:?}"
        );

        let mut client = Client::connect(&socket).expect("留下的那个照常可连");
        assert_eq!(
            client.call(json!(1), "hello", None)["result"]["protocol_version"],
            1,
            "第 {round} 轮"
        );
    }
}

// ---------- 场景 6：闲置退出 ----------

#[test]
fn 闲置时长内重连照常_超过闲置时长退出并删掉_socket() {
    let dir = TempDir::new();
    let socket = dir.socket();
    let mut helper = HelperProcess::spawn(&dir, 1);

    let mut first = helper.connect_when_ready(&socket);
    assert_eq!(
        first.call(json!(1), "hello", None)["result"]["protocol_version"],
        1
    );
    drop(first);

    // 闲置时长（1 秒）内马上重连。
    let mut second = Client::connect(&socket).expect("闲置时长内还在");
    assert_eq!(
        second.call(json!(2), "hello", None)["result"]["protocol_version"],
        1
    );
    // 连着超过闲置时长：不能退出。
    std::thread::sleep(Duration::from_millis(2_500));
    assert!(helper.running(), "还有客户端连着，不能闲置退出");
    assert_eq!(
        second.call(json!(3), "hello", None)["result"]["protocol_version"],
        1
    );
    drop(second);

    let status = helper
        .wait_exit(EXIT_WAIT)
        .expect("最后一个客户端断开后要闲置退出");
    assert!(status.success(), "闲置退出是正常退出：{status}");
    assert!(!socket.exists(), "退出时删掉 socket 文件");
}

#[test]
fn 从没有客户端连上也会闲置退出() {
    let dir = TempDir::new();
    let socket = dir.socket();
    let mut helper = HelperProcess::spawn(&dir, 1);
    // 只等 socket 文件出现，不连接：连接本身会重置闲置计时。
    assert!(
        wait_until(EXIT_WAIT, || socket.exists() || !helper.running()),
        "socket 一直没出现"
    );
    assert!(socket.exists(), "小程序还没建 socket 就退出了");
    let status = helper.wait_exit(EXIT_WAIT).expect("没有客户端也要闲置退出");
    assert!(status.success(), "闲置退出是正常退出：{status}");
    assert!(!socket.exists(), "退出时删掉 socket 文件");
}

// ---------- 截图目录：真实二进制的接线，目录跟着 `--socket` 走 ----------

#[test]
fn 开发版启动时清空残留的截图() {
    let dir = TempDir::new();
    let socket = dir.socket();
    let shots = screenshot_dir_for(&socket);
    let leftover = plant_screenshot(&shots);

    let mut helper = HelperProcess::spawn(&dir, 30);
    let _client = helper.connect_when_ready(&socket);

    assert!(!leftover.exists(), "连得上时残留就该清完了");
}

#[test]
fn 开发版已有实例在跑时新起的不碰截图目录() {
    let dir = TempDir::new();
    let socket = dir.socket();
    let shots = screenshot_dir_for(&socket);
    let mut old = HelperProcess::spawn(&dir, 30);
    let _client = old.connect_when_ready(&socket);
    let in_use = plant_screenshot(&shots);

    let mut new = HelperProcess::spawn(&dir, 30);
    assert!(new.wait_exit(EXIT_WAIT).is_some(), "已有实例时新起的要退出");

    assert!(in_use.exists(), "旧实例的截图不能被新实例清掉");
}

#[test]
fn 开发版闲置退出时清空截图目录() {
    let dir = TempDir::new();
    let socket = dir.socket();
    let shots = screenshot_dir_for(&socket);
    let mut helper = HelperProcess::spawn(&dir, 1);
    drop(helper.connect_when_ready(&socket));
    let shot = plant_screenshot(&shots);

    let status = helper.wait_exit(EXIT_WAIT).expect("要闲置退出");
    assert!(status.success(), "闲置退出是正常退出：{status}");
    assert!(!shot.exists());
    assert_eq!(files_in(&shots), Vec::<String>::new());
}

#[test]
fn 开发版收到终止信号时清空截图目录() {
    let dir = TempDir::new();
    let socket = dir.socket();
    let shots = screenshot_dir_for(&socket);
    let mut helper = HelperProcess::spawn(&dir, 30);
    // 还连着客户端：终止信号不等连接断开。
    let _client = helper.connect_when_ready(&socket);
    let shot = plant_screenshot(&shots);

    helper.terminate();

    let status = helper.wait_exit(EXIT_WAIT).expect("收到信号要退出");
    assert!(status.success(), "收到信号走的是正常退出：{status}");
    assert!(!socket.exists(), "正常退出时删掉 socket 文件");
    assert!(!shot.exists());
    assert_eq!(files_in(&shots), Vec::<String>::new());
}

// ---------- 日志位置 ----------

#[test]
fn 日志落在_home_下的日志目录且文件名带_computer_use() {
    let dir = TempDir::new();
    let socket = dir.socket();
    let mut helper = HelperProcess::spawn(&dir, 1);
    let mut client = helper.connect_when_ready(&socket);
    assert_eq!(
        client.call(json!(1), "hello", None)["result"]["protocol_version"],
        1
    );
    drop(client);
    // 等它闲置退出，日志一定已落盘。
    helper.wait_exit(EXIT_WAIT).expect("闲置退出");

    let log_dir = dir.home().join("Library/Logs/FtAi Desktop");
    let names: Vec<String> = std::fs::read_dir(&log_dir)
        .unwrap_or_else(|e| panic!("日志目录 {} 读不到：{e}", log_dir.display()))
        .map(|entry| {
            entry
                .expect("读目录项")
                .file_name()
                .to_string_lossy()
                .into_owned()
        })
        .collect();
    let log = names
        .iter()
        .find(|name| name.contains("computer-use"))
        .unwrap_or_else(|| panic!("日志目录里没有文件名带 computer-use 的文件：{names:?}"));
    let size = std::fs::metadata(log_dir.join(log))
        .expect("读日志文件")
        .len();
    assert!(size > 0, "调用过 hello，日志不该是空的");
}
