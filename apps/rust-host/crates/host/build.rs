//! Windows 上推迟加载图形界面的系统库，用到时才载入。
//!
//! 宿主只有个别接口间接用到它们，但静态链接时进程一启动就要初始化 `user32.dll`，而它要连当前会话的窗口站。脚本子进程
//! （`--code-worker`）在 AppContainer 里运行，并禁掉了图形子系统的系统调用（code-mode 的 `worker/confine.rs`），这一步过不去，
//! 进程起不来。下游发行版的可执行文件要照样设置。

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    if std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc") {
        println!("cargo:rustc-link-arg-bins=/DELAYLOAD:user32.dll");
        println!("cargo:rustc-link-arg-bins=delayimp.lib");
    }
}
