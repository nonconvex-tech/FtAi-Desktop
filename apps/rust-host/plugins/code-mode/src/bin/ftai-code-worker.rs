//! 只跑脚本的可执行文件，给本 crate 的集成测试用；随应用分发的是宿主自己，以 `--code-worker` 运行（`ftai_host::run_cli`）。
//!
//! `--probe <文件> <目录> <端口> [--free]`：锁住自己之后试一遍不该成的事，把哪几件做成了写成一行 JSON。`--free` 不锁，用来证明
//! 这些尝试在没有锁时确实能成。

use std::net::TcpStream;
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::Duration;

use ftai_plugin_code_mode::worker::{self, confine};

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.iter().map(String::as_str).collect::<Vec<_>>()[..] {
        [worker::FLAG] => worker::main(),
        ["--probe", file, dir, port, ref free @ ..] => {
            if free.is_empty() {
                confine::enter().expect("enter");
                confine::lock().expect("lock");
            }
            let address = format!("127.0.0.1:{port}").parse().expect("port");
            // 起进程要用的程序：一直在，锁住之后也读得到或不需要读，立即结束
            let mut program = if cfg!(windows) {
                Command::new(r"C:\Windows\System32\where.exe")
            } else {
                Command::new("/bin/sh")
            };
            if cfg!(unix) {
                program.args(["-c", "exit 0"]);
            }
            println!(
                "{}",
                serde_json::json!({
                    "read": std::fs::read(file).is_ok(),
                    "write": std::fs::write(Path::new(dir).join("probe"), "x").is_ok(),
                    "connect": TcpStream::connect_timeout(&address, Duration::from_secs(2)).is_ok(),
                    "spawn": program
                        .stdin(Stdio::null())
                        .stdout(Stdio::null())
                        .stderr(Stdio::null())
                        .status()
                        .is_ok(),
                })
            );
        }
        _ => panic!("expected {} or --probe", worker::FLAG),
    }
}
