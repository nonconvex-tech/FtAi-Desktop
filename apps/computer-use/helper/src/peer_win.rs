//! Windows 调用方核对：Named Pipe 客户端进程号、同用户 SID 与安装位置。
//! 只在 Windows 编译。

use std::ffi::OsString;
use std::os::windows::ffi::OsStringExt;
use std::path::{Path, PathBuf};
use windows::Win32::Foundation::{CloseHandle, HANDLE, HLOCAL, LocalFree};
use windows::Win32::Security::Authorization::ConvertSidToStringSidW;
use windows::Win32::Security::{
    EqualSid, GetTokenInformation, PSID, TOKEN_QUERY, TOKEN_USER, TokenUser,
};
use windows::Win32::System::Pipes::GetNamedPipeClientProcessId;
use windows::Win32::System::Threading::{
    GetCurrentProcess, OpenProcess, OpenProcessToken, PROCESS_NAME_FORMAT,
    PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW,
};
use windows::core::PWSTR;

/// 调用方没通过核对的原因（只进日志；回给对端的一律是 `peer_rejected`）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PeerRejection {
    /// 不是同一用户。
    DifferentUser,
    /// 不是同一安装目录里的 FtAi 宿主。
    NotInstalledHost,
    /// 取不到对端身份（进程已退出或权限不足等）。
    Unknown,
}

/// 从已连接的 Named Pipe 句柄取出对端进程号。
pub fn peer_pid(pipe: HANDLE) -> Option<u32> {
    let mut pid: u32 = 0;
    // SAFETY: pipe 为有效的已连接命名管道句柄，pid 指向本地变量。
    unsafe { GetNamedPipeClientProcessId(pipe, &mut pid) }.ok()?;
    (pid > 0).then_some(pid)
}

/// 校验对端进程与当前进程属于同一个 Windows 用户 SID。
pub fn verify_same_user(pid: u32) -> Result<(), PeerRejection> {
    let self_buf =
        process_user_sid_buffer(unsafe { GetCurrentProcess() }).ok_or(PeerRejection::Unknown)?;
    // SAFETY: 以受限只读查询打开目标进程句柄。
    let proc_handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }
        .map_err(|_| PeerRejection::Unknown)?;
    let peer_buf = process_user_sid_buffer(proc_handle);
    // SAFETY: proc_handle 刚由 OpenProcess 打开。
    let _ = unsafe { CloseHandle(proc_handle) };
    let peer_buf = peer_buf.ok_or(PeerRejection::Unknown)?;

    let self_sid = sid_from_token_user(&self_buf);
    let peer_sid = sid_from_token_user(&peer_buf);
    // SAFETY: 两个 PSID 分别指向对应缓冲区内的有效 SID。
    if unsafe { EqualSid(self_sid, peer_sid) }.is_ok() {
        Ok(())
    } else {
        Err(PeerRejection::DifferentUser)
    }
}

/// 正式核对：对端必须是同一用户、且与本程序位于同一安装目录的 `ftai-rust-host.exe`，其余一律拒绝。
/// Windows 安装包里的程序没有单独签名，所以按安装位置认，不看签名。
pub fn verify_peer(pipe: HANDLE) -> Result<u32, PeerRejection> {
    let pid = peer_pid(pipe).ok_or(PeerRejection::Unknown)?;
    verify_same_user(pid)?;
    let peer_exe = process_image_path(pid).ok_or(PeerRejection::Unknown)?;
    let self_exe = std::env::current_exe().map_err(|_| PeerRejection::Unknown)?;
    if is_allowed_sibling_host(&self_exe, &peer_exe) {
        Ok(pid)
    } else {
        Err(PeerRejection::NotInstalledHost)
    }
}

/// 构造只允许当前用户访问的 SDDL 字符串：`D:P(A;;GA;;;<USER_SID>)`。
/// 用于创建 Named Pipe，防止同机其他用户打开管道。
pub fn current_user_sddl() -> Option<String> {
    let buf = process_user_sid_buffer(unsafe { GetCurrentProcess() })?;
    let sid = sid_from_token_user(&buf);
    let mut sid_pwstr = PWSTR::null();
    // SAFETY: sid 指向 buf 内有效 SID，sid_pwstr 为本地出参。
    unsafe { ConvertSidToStringSidW(sid, &mut sid_pwstr) }.ok()?;
    let sid_str = unsafe { sid_pwstr.to_string() }.ok();
    // SAFETY: ConvertSidToStringSidW 分配的字符串由 LocalFree 释放。
    let _ = unsafe { LocalFree(Some(HLOCAL(sid_pwstr.0.cast()))) };
    sid_str.map(|s| format!("D:P(A;;GA;;;{s})"))
}

/// 读取进程主模块完整路径。
pub fn process_image_path(pid: u32) -> Option<PathBuf> {
    // SAFETY: 只读查询进程路径。
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }.ok()?;
    let mut buf = vec![0u16; 1024];
    let mut len = buf.len() as u32;
    // SAFETY: buf 与 len 匹配。
    let result = unsafe {
        QueryFullProcessImageNameW(
            handle,
            PROCESS_NAME_FORMAT(0),
            PWSTR(buf.as_mut_ptr()),
            &mut len,
        )
    };
    let _ = unsafe { CloseHandle(handle) };
    result.ok()?;
    let os = OsString::from_wide(&buf[..len as usize]);
    Some(PathBuf::from(os))
}

fn normalize_win_path(path: &Path) -> String {
    let raw = path.to_string_lossy().replace('/', "\\");
    let stripped = raw.strip_prefix(r"\\?\").unwrap_or(&raw);
    stripped.to_ascii_lowercase()
}

/// 规范化当前进程与对端进程路径后比对父目录，正式放行列表仅允许同目录的 `ftai-rust-host.exe`
/// （生产环境不再放行开发工具 `cu-cli.exe`）。
fn is_allowed_sibling_host(self_exe: &Path, peer_exe: &Path) -> bool {
    let (Ok(canonical_self), Ok(canonical_peer)) = (
        std::fs::canonicalize(self_exe),
        std::fs::canonicalize(peer_exe),
    ) else {
        return false;
    };
    if !canonical_self.is_file() || !canonical_peer.is_file() {
        return false;
    }
    let Some(self_dir) = canonical_self.parent() else {
        return false;
    };
    let Some(peer_dir) = canonical_peer.parent() else {
        return false;
    };
    if normalize_win_path(self_dir) != normalize_win_path(peer_dir) {
        return false;
    }
    canonical_peer
        .file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|name| name.eq_ignore_ascii_case("ftai-rust-host.exe"))
}

fn process_user_sid_buffer(process: HANDLE) -> Option<Vec<u8>> {
    let mut token = HANDLE::default();
    // SAFETY: 打开进程访问令牌用于只读查询。
    unsafe { OpenProcessToken(process, TOKEN_QUERY, &mut token) }.ok()?;
    let mut needed: u32 = 0;
    let _ = unsafe { GetTokenInformation(token, TokenUser, None, 0, &mut needed) };
    if needed == 0 {
        let _ = unsafe { CloseHandle(token) };
        return None;
    }
    let mut buf = vec![0u8; needed as usize];
    let ok = unsafe {
        GetTokenInformation(
            token,
            TokenUser,
            Some(buf.as_mut_ptr().cast()),
            needed,
            &mut needed,
        )
    }
    .is_ok();
    let _ = unsafe { CloseHandle(token) };
    ok.then_some(buf)
}

fn sid_from_token_user(buf: &[u8]) -> PSID {
    // SAFETY: buf 由 GetTokenInformation(TokenUser) 填充，开头即 TOKEN_USER 结构体。
    let user = unsafe { &*(buf.as_ptr().cast::<TOKEN_USER>()) };
    user.User.Sid
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn sibling_allowlist_accepts_only_canonical_same_dir_host_and_rejects_cu_cli() {
        let root = std::env::temp_dir().join(format!("ftai-peer-win-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let install_dir = root.join("binaries");
        let other_dir = root.join("evil");
        fs::create_dir_all(&install_dir).expect("create install_dir");
        fs::create_dir_all(&other_dir).expect("create other_dir");

        let helper = install_dir.join("ftai-computer-use.exe");
        let host = install_dir.join("ftai-rust-host.exe");
        let cli = install_dir.join("cu-cli.exe");
        let evil_host = other_dir.join("ftai-rust-host.exe");

        fs::write(&helper, b"helper").expect("write helper");
        fs::write(&host, b"host").expect("write host");
        fs::write(&cli, b"cli").expect("write cli");
        fs::write(&evil_host, b"evil").expect("write evil_host");

        assert!(is_allowed_sibling_host(&helper, &host));
        assert!(
            !is_allowed_sibling_host(&helper, &cli),
            "cu-cli.exe 不得进入正式同目录放行名单"
        );
        assert!(
            !is_allowed_sibling_host(&helper, &evil_host),
            "其他目录的 ftai-rust-host.exe 必须拒绝"
        );

        let _ = fs::remove_dir_all(&root);
    }
}
