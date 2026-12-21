//! Windows 真实系统签名查询（WinVerifyTrust + CryptQueryObject + 同用户 SID）。
//!
//! 与 macOS 的 `system_signature.rs` 对应：
//! - ①拉起方（Chrome）：经 Toolhelp 进程快照查父进程 PID，取完整可执行路径，先经 `WinVerifyTrust`
//!   验证系统信任链 Authenticode 签名，再从嵌入式 PKCS#7 签名者证书提取 X.500 Subject RDN 值，
//!   返回 `(签名主体, 小写可执行文件名)` 交由 `identity` 核对是否为正版 Google Chrome。
//! - ②Named Pipe 对端（FtAi）：经 `GetNamedPipeServerProcessId` 从**已连接的这条管道**取服务端 PID，
//!   先核对与当前进程属于同一 Windows 用户 SID，再核对 Authenticode 签名与主体；
//!   考虑到当前 Windows 安装包仅对外层 NSIS 安装器签名、内层 `FtAi Desktop.exe` 可能尚未单独签名，
//!   除非编译期显式设置 `FTAI_WINDOWS_REQUIRE_PEER_SIGNATURE=1`，否则仅当文件确实无签名
//!   （`TRUST_E_NOSIGNATURE`）、对端规范路径严格等于 `<install_dir>\FtAi Desktop.exe`，且当前宿主要么
//!   位于 `<install_dir>\resources\binaries\ftai-browser-host.exe`，要么是与该文件逐字节一致的
//!   FtAi Native Messaging 部署副本时，视为已验证的本机 FtAi 安装副本。

use crate::identity::{
    self, CHROME_TEAM_IDS, FTAI_BUNDLE_ID, FTAI_TEAM_ID, Signature, SignatureQuery,
};
use crate::pipe_win::PipeStream;
use std::collections::HashMap;
use std::ffi::OsString;
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::path::{Path, PathBuf};
use windows::Win32::Foundation::{CloseHandle, FILETIME, HANDLE, HWND, TRUST_E_NOSIGNATURE};
use windows::Win32::Security::Cryptography::{
    CERT_FIND_SUBJECT_CERT, CERT_INFO, CERT_QUERY_CONTENT_FLAG_PKCS7_SIGNED_EMBED,
    CERT_QUERY_FORMAT_FLAG_BINARY, CERT_QUERY_OBJECT_FILE, CERT_X500_NAME_STR, CMSG_SIGNER_INFO,
    CMSG_SIGNER_INFO_PARAM, CertCloseStore, CertFindCertificateInStore, CertFreeCertificateContext,
    CertNameToStrW, CryptMsgClose, CryptMsgGetParam, CryptQueryObject, HCERTSTORE,
    PKCS_7_ASN_ENCODING, X509_ASN_ENCODING,
};
use windows::Win32::Security::WinTrust::{
    WINTRUST_ACTION_GENERIC_VERIFY_V2, WINTRUST_DATA, WINTRUST_DATA_0, WINTRUST_FILE_INFO,
    WTD_CACHE_ONLY_URL_RETRIEVAL, WTD_CHOICE_FILE, WTD_REVOCATION_CHECK_NONE, WTD_REVOKE_NONE,
    WTD_STATEACTION_CLOSE, WTD_STATEACTION_VERIFY, WTD_UI_NONE, WinVerifyTrust,
};
use windows::Win32::Security::{
    EqualSid, GetTokenInformation, PSID, TOKEN_QUERY, TOKEN_USER, TokenUser,
};
use windows::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW, TH32CS_SNAPPROCESS,
};
use windows::Win32::System::SystemInformation::GetSystemWindowsDirectoryW;
use windows::Win32::System::Threading::{
    GetCurrentProcess, GetCurrentProcessId, GetProcessTimes, OpenProcess, OpenProcessToken,
    PROCESS_NAME_FORMAT, PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW,
};
use windows::core::{PCWSTR, PWSTR};

/// 正式包使用的 Windows 签名查询实现。
pub struct SystemSignatureQuery;

impl SignatureQuery for SystemSignatureQuery {
    fn launcher_signature(&self) -> Signature {
        let self_pid = unsafe { GetCurrentProcessId() };
        let parents = snapshot_parent_map();
        let Some(&ppid) = parents.get(&self_pid).filter(|&&pid| pid > 0) else {
            return Signature::Unavailable;
        };
        if !parent_predates_child(ppid, self_pid) || !is_same_user(ppid) {
            return Signature::Unavailable;
        }
        // Windows 上默认未开启 NativeHostsExecutablesLaunchDirectly 策略时，Chrome 会经系统
        // `%SystemRoot%\System32\cmd.exe`（或 SysWOW64）中转拉起原生消息宿主。
        // 仅当直接父进程严格是系统 cmd.exe 时允许向上追溯唯一一层祖父进程，避免任意目录伪造或绕过。
        if let Some(parent_path) = process_image_path(ppid) {
            if is_system_cmd_exe(&parent_path) {
                let Some(&gppid) = parents.get(&ppid).filter(|&&pid| pid > 0) else {
                    return Signature::Unavailable;
                };
                if !parent_predates_child(gppid, ppid) || !is_same_user(gppid) {
                    return Signature::Unavailable;
                }
                return signature_of_pid(gppid, false);
            }
        }
        signature_of_pid(ppid, false)
    }

    fn peer_signature(&self, pipe: &PipeStream) -> Signature {
        let Some(pid) = pipe.server_pid() else {
            return Signature::Unavailable;
        };
        if !is_same_user(pid) {
            return Signature::Unavailable;
        }
        signature_of_pid(pid, true)
    }
}

/// 采集一次系统进程快照的 `pid -> parent_pid` 映射，避免多次扫描导致父子视图不一致。
fn snapshot_parent_map() -> HashMap<u32, u32> {
    let mut map = HashMap::new();
    let Ok(snapshot) = (unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) }) else {
        return map;
    };
    let mut entry = PROCESSENTRY32W {
        dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
        ..Default::default()
    };
    if unsafe { Process32FirstW(snapshot, &mut entry) }.is_ok() {
        loop {
            map.insert(entry.th32ProcessID, entry.th32ParentProcessID);
            if unsafe { Process32NextW(snapshot, &mut entry) }.is_err() {
                break;
            }
        }
    }
    let _ = unsafe { CloseHandle(snapshot) };
    map
}

/// 校验 `parent_pid` 的创建时间不晚于 `child_pid`，防止父进程退出后 PID 被其他进程复用造成误认。
fn parent_predates_child(parent_pid: u32, child_pid: u32) -> bool {
    let Some(parent_ct) = process_creation_time(parent_pid) else {
        return false;
    };
    let Some(child_ct) = process_creation_time(child_pid) else {
        return false;
    };
    parent_ct <= child_ct
}

fn process_creation_time(pid: u32) -> Option<u64> {
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }.ok()?;
    let mut created = FILETIME::default();
    let mut exited = FILETIME::default();
    let mut kernel = FILETIME::default();
    let mut user = FILETIME::default();
    let ok = unsafe { GetProcessTimes(handle, &mut created, &mut exited, &mut kernel, &mut user) }
        .is_ok();
    let _ = unsafe { CloseHandle(handle) };
    ok.then_some((u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime))
}

/// 判断给定路径是否严格指向 Windows 系统目录内的 `cmd.exe`（`System32\cmd.exe` 或 `SysWOW64\cmd.exe`）。
pub fn is_system_cmd_exe(path: &Path) -> bool {
    let Some(win_dir) = system_windows_directory() else {
        return false;
    };
    let actual = normalize_win_path(path);
    let sys32 = normalize_win_path(&win_dir.join("System32").join("cmd.exe"));
    let syswow64 = normalize_win_path(&win_dir.join("SysWOW64").join("cmd.exe"));
    actual == sys32 || actual == syswow64
}

fn system_windows_directory() -> Option<PathBuf> {
    let mut buf = vec![0u16; 260];
    let len = unsafe { GetSystemWindowsDirectoryW(Some(&mut buf)) } as usize;
    if len == 0 {
        return None;
    }
    if len > buf.len() {
        buf.resize(len, 0);
        let len2 = unsafe { GetSystemWindowsDirectoryW(Some(&mut buf)) } as usize;
        if len2 == 0 || len2 > buf.len() {
            return None;
        }
        return Some(PathBuf::from(OsString::from_wide(&buf[..len2])));
    }
    Some(PathBuf::from(OsString::from_wide(&buf[..len])))
}

fn normalize_win_path(path: &Path) -> String {
    let raw = path.to_string_lossy().replace('/', "\\");
    let stripped = raw.strip_prefix(r"\\?\").unwrap_or(&raw);
    stripped.to_ascii_lowercase()
}

/// 核对目标进程与当前进程属于同一个 Windows 用户 SID。
fn is_same_user(pid: u32) -> bool {
    let Some(self_buf) = process_user_sid_buffer(unsafe { GetCurrentProcess() }) else {
        return false;
    };
    let Ok(proc_handle) = (unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) })
    else {
        return false;
    };
    let peer_buf = process_user_sid_buffer(proc_handle);
    let _ = unsafe { CloseHandle(proc_handle) };
    let Some(peer_buf) = peer_buf else {
        return false;
    };
    let self_sid = sid_from_token_user(&self_buf);
    let peer_sid = sid_from_token_user(&peer_buf);
    unsafe { EqualSid(self_sid, peer_sid) }.is_ok()
}

fn process_user_sid_buffer(process: HANDLE) -> Option<Vec<u8>> {
    let mut token = HANDLE::default();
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

/// 读取进程主模块完整路径。
fn process_image_path(pid: u32) -> Option<PathBuf> {
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }.ok()?;
    let mut buf = vec![0u16; 1024];
    let mut len = buf.len() as u32;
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
    Some(PathBuf::from(OsString::from_wide(&buf[..len as usize])))
}

/// 查询指定进程的代码签名与可执行文件名身份。
pub fn signature_of_pid(pid: u32, allow_installed_ftai_fallback: bool) -> Signature {
    let Some(exe_path) = process_image_path(pid) else {
        return Signature::Unavailable;
    };
    verify_executable_signature_inner(&exe_path, allow_installed_ftai_fallback)
}

/// 直接校验指定可执行文件的真实 Authenticode 签名与主体（不启用未签名安装副本兜底，供测试与核验使用）。
pub fn verify_executable_signature(exe_path: &Path) -> Signature {
    verify_executable_signature_inner(exe_path, false)
}

fn verify_executable_signature_inner(
    exe_path: &Path,
    allow_installed_ftai_fallback: bool,
) -> Signature {
    let Some(bundle_id) = exe_path
        .file_name()
        .and_then(|name| name.to_str())
        .map(|name| name.to_ascii_lowercase())
    else {
        return Signature::Unavailable;
    };

    match verify_authenticode(exe_path) {
        Ok(()) => {
            if let Some(subject) = extract_signer_subject(exe_path) {
                let team_id = pick_subject_identity(&subject);
                return Signature::Signed { team_id, bundle_id };
            }
            Signature::Unavailable
        }
        Err(status) => {
            let require_sig = option_env!("FTAI_WINDOWS_REQUIRE_PEER_SIGNATURE") == Some("1");
            classify_unverified_signature(
                status,
                &bundle_id,
                exe_path,
                allow_installed_ftai_fallback,
                require_sig,
                matches_installed_ftai_host,
            )
        }
    }
}

/// 仅在 `status == TRUST_E_NOSIGNATURE`（文件确实无签名）时才考虑未签名同安装目录兜底；
/// 任何签名篡改、吊销、不受信任或其他 WinVerifyTrust 错误一律返回 `Signature::Unavailable`。
fn classify_unverified_signature(
    status: i32,
    bundle_id: &str,
    exe_path: &Path,
    allow_installed_ftai_fallback: bool,
    require_sig: bool,
    is_installed_ftai: impl FnOnce(&Path) -> bool,
) -> Signature {
    if status != TRUST_E_NOSIGNATURE.0 {
        return Signature::Unavailable;
    }
    if allow_installed_ftai_fallback
        && !require_sig
        && bundle_id == FTAI_BUNDLE_ID
        && is_installed_ftai(exe_path)
    {
        if let Some(team_id) = FTAI_TEAM_ID {
            return Signature::Signed {
                team_id: team_id.to_owned(),
                bundle_id: bundle_id.to_owned(),
            };
        }
    }
    Signature::Unsigned
}

/// 判断宿主是否是 FtAi 安装包中的程序，或是主进程为 Chrome Native Messaging 部署的同字节副本。
/// 对端规范路径必须严格等于同一 `<install_dir>\FtAi Desktop.exe`；部署副本还必须逐字节等于
/// `<install_dir>\resources\binaries\ftai-browser-host.exe`，避免任意目录中的伪造宿主借未签名兜底接入。
fn matches_installed_ftai_host(peer_exe: &Path) -> bool {
    let Ok(self_exe) = std::env::current_exe() else {
        return false;
    };
    is_installed_ftai_peer_for_self(&self_exe, peer_exe)
}

/// Windows 主进程会把宿主复制到 `%LOCALAPPDATA%\FtAi\NativeMessagingHosts\<host>` 后再注册给 Chrome。
/// 这里限定为这一级目录与两个固定文件名，不能把任意临时目录里的同名文件当作部署副本。
fn is_native_host_deployment_copy(path: &Path) -> bool {
    let Some(local_app_data) = std::env::var_os("LOCALAPPDATA") else {
        return false;
    };
    let root = PathBuf::from(local_app_data)
        .join("FtAi")
        .join("NativeMessagingHosts");
    let Some(parent) = path.parent() else {
        return false;
    };
    let Some(host_root) = parent.parent() else {
        return false;
    };
    let normalized_parent = normalize_win_path(parent);
    let normalized_root = normalize_win_path(&root);
    let root_prefix = format!("{}\\", normalized_root);
    let relative_parent = normalized_parent.strip_prefix(&root_prefix);
    let Some(host_name) = relative_parent else {
        return false;
    };
    if host_name.is_empty() || host_name.contains('\\') {
        return false;
    }
    path.file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| {
            name.eq_ignore_ascii_case("FtAi for Chrome.exe")
                || name.eq_ignore_ascii_case("FtAi for Chrome Dev.exe")
        })
        && normalize_win_path(host_root) == normalize_win_path(&root)
}

/// 以规范化绝对路径和宿主内容校验 `self_exe` 与 `peer_exe` 属于同一 FtAi 安装。
pub fn is_installed_ftai_peer_for_self(self_exe: &Path, peer_exe: &Path) -> bool {
    let (Ok(canonical_self), Ok(canonical_peer)) = (
        std::fs::canonicalize(self_exe),
        std::fs::canonicalize(peer_exe),
    ) else {
        return false;
    };
    if !canonical_self.is_file() || !canonical_peer.is_file() {
        return false;
    }
    let Some(peer_name) = canonical_peer.file_name().and_then(|n| n.to_str()) else {
        return false;
    };
    if !peer_name.eq_ignore_ascii_case("FtAi Desktop.exe") {
        return false;
    }
    let Some(install_dir) = canonical_peer.parent() else {
        return false;
    };
    let expected_peer = install_dir.join("FtAi Desktop.exe");
    if normalize_win_path(&canonical_peer) != normalize_win_path(&expected_peer) {
        return false;
    }
    let expected_host = install_dir
        .join("resources")
        .join("binaries")
        .join("ftai-browser-host.exe");
    let Ok(canonical_expected_host) = std::fs::canonicalize(expected_host) else {
        return false;
    };
    if !canonical_expected_host.is_file() {
        return false;
    }

    let Some(self_name) = canonical_self.file_name().and_then(|n| n.to_str()) else {
        return false;
    };
    if self_name.eq_ignore_ascii_case("ftai-browser-host.exe") {
        // 直接从安装目录启动时，宿主必须就是与 FtAi 同包的那个文件，而不是任意目录里的同名副本。
        return normalize_win_path(&canonical_self) == normalize_win_path(&canonical_expected_host);
    }
    if !is_native_host_deployment_copy(&canonical_self) {
        return false;
    }

    // 主进程会把宿主复制到 AppData 后再交给 Chrome；复制副本没有安装目录路径，只能用内容绑定到同包宿主。
    let Ok(deployed_bytes) = std::fs::read(&canonical_self) else {
        return false;
    };
    let Ok(installed_bytes) = std::fs::read(&canonical_expected_host) else {
        return false;
    };
    deployed_bytes == installed_bytes
}

/// 调用 `WinVerifyTrust` 校验文件 Authenticode 签名链。
fn verify_authenticode(path: &Path) -> Result<(), i32> {
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    let mut file_info = WINTRUST_FILE_INFO {
        cbStruct: std::mem::size_of::<WINTRUST_FILE_INFO>() as u32,
        pcwszFilePath: PCWSTR(wide.as_ptr()),
        ..Default::default()
    };
    let mut data = WINTRUST_DATA {
        cbStruct: std::mem::size_of::<WINTRUST_DATA>() as u32,
        dwUIChoice: WTD_UI_NONE,
        fdwRevocationChecks: WTD_REVOKE_NONE,
        dwUnionChoice: WTD_CHOICE_FILE,
        Anonymous: WINTRUST_DATA_0 {
            pFile: &mut file_info,
        },
        dwStateAction: WTD_STATEACTION_VERIFY,
        // 仅使用本地缓存校验信任链，避免离线/内网 Windows 环境因 CRL/OCSP 网络拉取阻塞 Chrome 握手。
        dwProvFlags: WTD_REVOCATION_CHECK_NONE | WTD_CACHE_ONLY_URL_RETRIEVAL,
        ..Default::default()
    };
    let mut action = WINTRUST_ACTION_GENERIC_VERIFY_V2;
    let status = unsafe {
        WinVerifyTrust(
            HWND::default(),
            &mut action,
            std::ptr::addr_of_mut!(data).cast(),
        )
    };
    data.dwStateAction = WTD_STATEACTION_CLOSE;
    let _ = unsafe {
        WinVerifyTrust(
            HWND::default(),
            &mut action,
            std::ptr::addr_of_mut!(data).cast(),
        )
    };
    if status == 0 { Ok(()) } else { Err(status) }
}

/// 从已通过 `WinVerifyTrust` 的 PE 文件嵌入式签名中提取签名者证书 X.500 Subject 字符串。
fn extract_signer_subject(path: &Path) -> Option<String> {
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    let mut store = HCERTSTORE::default();
    let mut msg: *mut core::ffi::c_void = std::ptr::null_mut();
    // SAFETY: wide 为以 NUL 结尾的 UTF-16 路径；仅请求嵌入式 PKCS#7 签名消息与证书库。
    unsafe {
        CryptQueryObject(
            CERT_QUERY_OBJECT_FILE,
            wide.as_ptr().cast(),
            CERT_QUERY_CONTENT_FLAG_PKCS7_SIGNED_EMBED,
            CERT_QUERY_FORMAT_FLAG_BINARY,
            0,
            None,
            None,
            None,
            Some(&mut store),
            Some(&mut msg),
            None,
        )
    }
    .ok()?;

    let result = (|| -> Option<String> {
        let mut signer_size: u32 = 0;
        unsafe { CryptMsgGetParam(msg, CMSG_SIGNER_INFO_PARAM, 0, None, &mut signer_size) }.ok()?;
        if signer_size == 0 {
            return None;
        }
        let mut signer_buf = vec![0u8; signer_size as usize];
        unsafe {
            CryptMsgGetParam(
                msg,
                CMSG_SIGNER_INFO_PARAM,
                0,
                Some(signer_buf.as_mut_ptr().cast()),
                &mut signer_size,
            )
        }
        .ok()?;
        // SAFETY: signer_buf 开头即 CMSG_SIGNER_INFO 结构，包含签名者证书 Issuer 与 SerialNumber。
        let signer_info = unsafe { &*(signer_buf.as_ptr().cast::<CMSG_SIGNER_INFO>()) };
        let cert_lookup = CERT_INFO {
            Issuer: signer_info.Issuer,
            SerialNumber: signer_info.SerialNumber,
            ..Default::default()
        };
        let cert_ctx = unsafe {
            CertFindCertificateInStore(
                store,
                X509_ASN_ENCODING | PKCS_7_ASN_ENCODING,
                0,
                CERT_FIND_SUBJECT_CERT,
                Some(std::ptr::addr_of!(cert_lookup).cast()),
                None,
            )
        };
        if cert_ctx.is_null() {
            return None;
        }
        let subject_str = (|| -> Option<String> {
            let subject_blob = unsafe { &(*(*cert_ctx).pCertInfo).Subject };
            let chars = unsafe {
                CertNameToStrW(X509_ASN_ENCODING, subject_blob, CERT_X500_NAME_STR, None)
            };
            if chars <= 1 {
                return None;
            }
            let mut buf = vec![0u16; chars as usize];
            let written = unsafe {
                CertNameToStrW(
                    X509_ASN_ENCODING,
                    subject_blob,
                    CERT_X500_NAME_STR,
                    Some(&mut buf),
                )
            };
            if written <= 1 {
                return None;
            }
            Some(String::from_utf16_lossy(&buf[..(written as usize - 1)]))
        })();
        let _ = unsafe { CertFreeCertificateContext(Some(cert_ctx)) };
        subject_str
    })();

    if !msg.is_null() {
        let _ = unsafe { CryptMsgClose(Some(msg)) };
    }
    if !store.is_invalid() {
        let _ = unsafe { CertCloseStore(Some(store), 0) };
    }
    result
}

/// 从 X.500 DN 字符串拆出所有 RDN 值（与 `verify-windows-signature.ps1` 的解析规则一致），
/// 若命中已知 Google 或 FtAi 主体则返回对应值，否则返回第一个非空 RDN 值。
fn pick_subject_identity(subject: &str) -> String {
    let values = split_subject_rdn_values(subject);
    if let Some(expected) = identity::FTAI_TEAM_ID {
        if let Some(hit) = values.iter().find(|value| value.as_str() == expected) {
            return hit.clone();
        }
    }
    if let Some(hit) = values
        .iter()
        .find(|value| CHROME_TEAM_IDS.contains(&value.as_str()))
    {
        return hit.clone();
    }
    values.into_iter().next().unwrap_or_default()
}

/// 拆分 X.500 DN 中的 RDN 值（支持双引号、`""` 转义与反斜杠转义，避免「主体名+后缀」伪装）。
pub fn split_subject_rdn_values(subject: &str) -> Vec<String> {
    let mut values = Vec::new();
    let mut current = String::new();
    let mut in_quotes = false;
    let mut chars = subject.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\\' {
            if let Some(escaped) = chars.next() {
                current.push(escaped);
            }
            continue;
        }
        if ch == '"' {
            if in_quotes && chars.peek() == Some(&'"') {
                let _ = chars.next();
                current.push('"');
            } else {
                in_quotes = !in_quotes;
            }
            continue;
        }
        if ch == ',' && !in_quotes {
            push_rdn_value(&mut values, &current);
            current.clear();
            continue;
        }
        current.push(ch);
    }
    push_rdn_value(&mut values, &current);
    values
}

/// 仅提取 `CN=` / `O=` 主体属性，忽略 `OU=`、`L=`、`C=` 等非身份字段，防止通过组织单元/地区伪造主体。
fn push_rdn_value(values: &mut Vec<String>, part: &str) {
    let trimmed = part.trim();
    if let Some(eq) = trimmed.find('=') {
        let key = trimmed[..eq].trim();
        if key.eq_ignore_ascii_case("CN") || key.eq_ignore_ascii_case("O") {
            let value = trimmed[eq + 1..].trim();
            if !value.is_empty() {
                values.push(value.to_owned());
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use windows::Win32::Foundation::TRUST_E_BAD_DIGEST;

    #[test]
    fn split_subject_rdn_values_only_keeps_cn_and_o() {
        assert_eq!(
            split_subject_rdn_values(
                r#"CN="Google, Inc.", O="Foo ""Bar"" Corp", OU=Google LLC, L=Mountain View, C=US"#
            ),
            vec!["Google, Inc.", r#"Foo "Bar" Corp"#]
        );
        assert_eq!(
            split_subject_rdn_values("OU=Google LLC, L=Shanghai, C=CN"),
            Vec::<String>::new()
        );
    }

    #[test]
    fn tampered_signature_is_never_downgraded_to_unsigned_fallback() {
        let dummy = Path::new(r"C:\Program Files\FtAi Desktop\FtAi Desktop.exe");
        // 签名被篡改（TRUST_E_BAD_DIGEST）：即使允许未签名安装副本兜底且未开启强制签名，也必须拒绝。
        assert_eq!(
            classify_unverified_signature(
                TRUST_E_BAD_DIGEST.0,
                FTAI_BUNDLE_ID,
                dummy,
                true,
                false,
                |_| true,
            ),
            Signature::Unavailable
        );
        // 确实无签名（TRUST_E_NOSIGNATURE）且开启 require_sig：拒绝兜底，返回 Unsigned。
        assert_eq!(
            classify_unverified_signature(
                TRUST_E_NOSIGNATURE.0,
                FTAI_BUNDLE_ID,
                dummy,
                true,
                true,
                |_| true,
            ),
            Signature::Unsigned
        );
        // 确实无签名、未开启 require_sig、且安装路径校验不通过：返回 Unsigned。
        assert_eq!(
            classify_unverified_signature(
                TRUST_E_NOSIGNATURE.0,
                FTAI_BUNDLE_ID,
                dummy,
                true,
                false,
                |_| false,
            ),
            Signature::Unsigned
        );
    }

    #[test]
    fn installed_ftai_peer_rejects_temp_copy_spoof_and_accepts_same_install_dir() {
        let root = std::env::temp_dir().join(format!(
            "ftai-browser-host-install-check-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&root);
        let real_install = root.join("real-install");
        let real_bin_dir = real_install.join("resources").join("binaries");
        let real_host = real_bin_dir.join("ftai-browser-host.exe");
        let real_desktop = real_install.join("FtAi Desktop.exe");

        let evil_dir = root.join("evil-temp");
        let evil_bin_dir = evil_dir.join("resources").join("binaries");
        let evil_host = evil_bin_dir.join("ftai-browser-host.exe");
        let evil_desktop = evil_dir.join("FtAi Desktop.exe");

        fs::create_dir_all(&real_bin_dir).expect("create real dirs");
        fs::create_dir_all(&evil_bin_dir).expect("create evil dirs");
        fs::write(&real_host, b"host-binary-bytes").expect("write real host");
        fs::write(&real_desktop, b"desktop-binary").expect("write real desktop");
        // 即使攻击者在临时目录放了逐字节一致的 ftai-browser-host.exe 副本，也必须拒绝。
        fs::write(&evil_host, b"host-binary-bytes").expect("write evil host copy");
        fs::write(&evil_desktop, b"evil-desktop").expect("write evil desktop");

        assert!(is_installed_ftai_peer_for_self(&real_host, &real_desktop));
        assert!(!is_installed_ftai_peer_for_self(&real_host, &evil_desktop));
        assert!(!is_installed_ftai_peer_for_self(&evil_host, &real_desktop));
        assert!(!is_installed_ftai_peer_for_self(&real_host, &real_host));
        // 若宿主自身不在 resources\binaries\ftai-browser-host.exe 布局下，也不通过。
        let flat_host = real_install.join("ftai-browser-host.exe");
        fs::write(&flat_host, b"host-binary-bytes").expect("write flat host");
        assert!(!is_installed_ftai_peer_for_self(&flat_host, &real_desktop));

        // Windows 主进程实际把宿主复制到 LOCALAPPDATA 后交给 Chrome；同字节部署副本应通过，篡改后必须拒绝。
        if let Some(local_app_data) = std::env::var_os("LOCALAPPDATA") {
            let deployed_dir = PathBuf::from(local_app_data)
                .join("FtAi")
                .join("NativeMessagingHosts")
                .join(format!("test-{}", std::process::id()));
            fs::create_dir_all(&deployed_dir).expect("create deployed host dir");
            let deployed_host = deployed_dir.join("FtAi for Chrome.exe");
            fs::write(&deployed_host, b"host-binary-bytes").expect("write deployed host");
            assert!(is_installed_ftai_peer_for_self(
                &deployed_host,
                &real_desktop
            ));
            fs::write(&deployed_host, b"tampered-host").expect("tamper deployed host");
            assert!(!is_installed_ftai_peer_for_self(
                &deployed_host,
                &real_desktop
            ));
            let _ = fs::remove_dir_all(deployed_dir);
        }

        let _ = fs::remove_dir_all(&root);
    }
}
