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

#[cfg(target_os = "windows")]
fn run() -> Result<(), String> {
    use ftai_browser_host::host_run::run_host;
    use ftai_browser_host::pipe_win::PipeStream;
    use ftai_browser_host::system_signature_win::SystemSignatureQuery;
    use std::io;

    let socket_path = ftai_home()?.join("browser-host.sock");
    let pipe_name = ftai_browser_host::windows_pipe_name(&socket_path);
    // Chrome 在 Windows 上同样把调用方来源作为第一个参数传入（--parent-window=... 排在其后），
    // 只读第 1 个参数，避免额外参数把正式档降级成开发档。
    let caller = std::env::args_os()
        .nth(1)
        .and_then(|arg| arg.into_string().ok());
    let connector = move || PipeStream::connect(&pipe_name);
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
#[cfg(any(target_os = "macos", target_os = "windows"))]
fn ftai_home() -> Result<std::path::PathBuf, String> {
    if let Some(home) = std::env::var_os("FTAI_HOME").filter(|value| !value.is_empty()) {
        return Ok(home.into());
    }
    #[cfg(target_os = "windows")]
    if let Some(profile) = std::env::var_os("USERPROFILE").filter(|value| !value.is_empty()) {
        return Ok(std::path::PathBuf::from(profile).join(".ftai"));
    }
    #[allow(deprecated)]
    std::env::home_dir()
        .map(|home| home.join(".ftai"))
        .ok_or_else(|| "ftai_home_unavailable: home directory not found".to_string())
}

fn main() {
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    if let Err(error) = run() {
        // stdout 专用于 Native Messaging，诊断只能写 stderr。
        eprintln!("ftai-browser-host: {error}");
        std::process::exit(1);
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        eprintln!("ftai-browser-host: unsupported_platform");
        std::process::exit(1);
    }
}
