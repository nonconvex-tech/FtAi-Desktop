#[cfg(target_os = "macos")]
fn run() -> Result<(), String> {
    use ftai_browser_host::host_run::run_host;
    use ftai_browser_host::system_signature::SystemSignatureQuery;
    use std::io;
    use std::os::unix::net::UnixStream;

    let socket_path = ftai_home()?.join("browser-host.sock");
    // Chrome 传进来的第一个参数是调用方的来源（`chrome-extension://<扩展 ID>/`），只用来判断档位；
    // 它**不是**开关：认不出的调用方一律按正式档强制核对，多传一个参数也不会关掉任何检查。
    let caller = std::env::args_os()
        .nth(1)
        .and_then(|arg| arg.into_string().ok());
    let connector = move || UnixStream::connect(&socket_path);
    run_host(
        io::stdin(),
        io::stdout().lock(),
        caller.as_deref(),
        connector,
        &SystemSignatureQuery,
    )
    .map_err(|failure| failure.stderr_message())
}

/// FtAi 的数据目录：设了非空的 `FTAI_HOME` 就用它，否则是 `~/.ftai`。
/// 必须与主进程放 socket 的目录（`apps/electron/main/index.ts` 的 `socketPath`）算法一致，两头才连得上；
/// 目录不存在时后面的连接失败，宿主照常报错退出。
#[cfg(target_os = "macos")]
fn ftai_home() -> Result<std::path::PathBuf, String> {
    if let Some(home) = std::env::var_os("FTAI_HOME").filter(|value| !value.is_empty()) {
        return Ok(home.into());
    }
    std::env::home_dir()
        .map(|home| home.join(".ftai"))
        .ok_or_else(|| "ftai_home_unavailable: home directory not found".to_string())
}

fn main() {
    #[cfg(target_os = "macos")]
    if let Err(error) = run() {
        // stdout 专用于 Native Messaging，诊断只能写 stderr。
        eprintln!("ftai-browser-host: {error}");
        std::process::exit(1);
    }
    #[cfg(not(target_os = "macos"))]
    {
        eprintln!("ftai-browser-host: unsupported_platform");
        std::process::exit(1);
    }
}
