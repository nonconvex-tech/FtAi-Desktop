//! Windows 调用方核对：Named Pipe 客户端进程号、同用户 SID 校验与 Authenticode 签名主体校验。
//! 只在 Windows 编译。

use std::ffi::OsString;
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::path::{Path, PathBuf};
use windows::Win32::Foundation::{
    CloseHandle, HANDLE, HLOCAL, HWND, LocalFree, TRUST_E_NOSIGNATURE,
};
use windows::Win32::Security::Authorization::ConvertSidToStringSidW;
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
use windows::Win32::System::Pipes::GetNamedPipeClientProcessId;
use windows::Win32::System::Threading::{
    GetCurrentProcess, OpenProcess, OpenProcessToken, PROCESS_NAME_FORMAT,
    PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW,
};
use windows::core::{PCWSTR, PWSTR};

/// Windows Authenticode 签名主体：由编译期环境变量 `FTAI_WINDOWS_SIGNING_SUBJECT` 注入；
/// 未配置时正式核对一律拒绝（fail-closed，与 macOS `peer.rs` 的 `TEAM_ID` 语义一致）。
pub const TEAM_SUBJECT: Option<&str> = match option_env!("FTAI_WINDOWS_SIGNING_SUBJECT") {
    Some(subject) if !subject.is_empty() => Some(subject),
    _ => None,
};

/// 调用方没通过核对的原因（只进日志；回给对端的一律是 `peer_rejected`）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PeerRejection {
    /// 不是同一用户。
    DifferentUser,
    /// 可执行文件未通过签名校验。
    NotTeamSigned,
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

/// 正式核对：先确认同用户，再按编译期配置的签名主体核对对端可执行文件的 Authenticode 签名
/// （未配置主体时一律拒绝，防止任意已签名系统/第三方程序接入操控桌面）。
///
/// 注：当前 Windows 安装包仅对外层 NSIS 安装器签名、内层 `ftai-rust-host.exe` 可能尚未单独签名；
/// 在配置了签名主体且未设 `FTAI_WINDOWS_REQUIRE_PEER_SIGNATURE=1` 时，仅当对端文件确实无签名
/// （`TRUST_E_NOSIGNATURE`）且与本程序位于同一规范安装目录且文件名为 `ftai-rust-host.exe` 时，
/// 允许作为本机安装副本兜底。签名被篡改/吊销/不匹配时绝不兜底。
pub fn verify_peer(pipe: HANDLE) -> Result<u32, PeerRejection> {
    let pid = peer_pid(pipe).ok_or(PeerRejection::Unknown)?;
    verify_same_user(pid)?;
    let exe_path = process_image_path(pid).ok_or(PeerRejection::Unknown)?;
    verify_peer_executable(&exe_path, TEAM_SUBJECT)?;
    Ok(pid)
}

/// 按指定的期望签名主体核对对端可执行文件；`expected_subject` 为 `None` 或空串时一律 fail-closed 拒绝。
pub fn verify_peer_executable(
    exe_path: &Path,
    expected_subject: Option<&str>,
) -> Result<(), PeerRejection> {
    let require_sig = option_env!("FTAI_WINDOWS_REQUIRE_PEER_SIGNATURE") == Some("1");
    verify_peer_executable_with_policy(
        exe_path,
        expected_subject,
        require_sig,
        is_sibling_host_binary,
    )
}

fn verify_peer_executable_with_policy(
    exe_path: &Path,
    expected_subject: Option<&str>,
    require_sig: bool,
    is_sibling: impl FnOnce(&Path) -> bool,
) -> Result<(), PeerRejection> {
    let expected = expected_subject
        .filter(|subject| !subject.is_empty())
        .ok_or(PeerRejection::NotTeamSigned)?;

    match verify_authenticode(exe_path) {
        // 1. 签名链通过：必须提取出签名者证书 CN/O 且精确匹配期望主体（绝不回退到未签名兜底）。
        Ok(()) => {
            let subject = extract_signer_subject(exe_path).ok_or(PeerRejection::NotTeamSigned)?;
            if subject_matches_expected(&subject, expected) {
                Ok(())
            } else {
                Err(PeerRejection::NotTeamSigned)
            }
        }
        // 2. 仅当文件确实无签名（TRUST_E_NOSIGNATURE）且未强制要求内层签名时，
        //    才允许同规范安装目录下的 `ftai-rust-host.exe` 兜底。
        Err(AuthenticodeError::NoSignature) => {
            if !require_sig && is_sibling(exe_path) {
                Ok(())
            } else {
                Err(PeerRejection::NotTeamSigned)
            }
        }
        // 3. 签名篡改、吊销、不受信任等错误一律拒绝，绝不降级兜底。
        Err(AuthenticodeError::Invalid(_)) => Err(PeerRejection::NotTeamSigned),
    }
}

/// 严格校验指定可执行文件的 Authenticode 签名链及签名者证书主体（不含未签名同目录兜底）。
pub fn verify_executable_for_subject(
    exe_path: &Path,
    expected_subject: Option<&str>,
) -> Result<(), PeerRejection> {
    let expected = expected_subject
        .filter(|subject| !subject.is_empty())
        .ok_or(PeerRejection::NotTeamSigned)?;
    verify_authenticode(exe_path).map_err(|_| PeerRejection::NotTeamSigned)?;
    let subject = extract_signer_subject(exe_path).ok_or(PeerRejection::NotTeamSigned)?;
    if subject_matches_expected(&subject, expected) {
        Ok(())
    } else {
        Err(PeerRejection::NotTeamSigned)
    }
}

fn subject_matches_expected(subject: &str, expected: &str) -> bool {
    let values = split_subject_rdn_values(subject);
    values.iter().any(|value| value == expected)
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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AuthenticodeError {
    /// 文件无嵌入式签名（`TRUST_E_NOSIGNATURE`）。
    NoSignature,
    /// 签名被篡改、吊销、不受信任或其他校验失败。
    Invalid(i32),
}

fn normalize_win_path(path: &Path) -> String {
    let raw = path.to_string_lossy().replace('/', "\\");
    let stripped = raw.strip_prefix(r"\\?\").unwrap_or(&raw);
    stripped.to_ascii_lowercase()
}

fn is_sibling_host_binary(peer_exe: &Path) -> bool {
    let Ok(self_exe) = std::env::current_exe() else {
        return false;
    };
    is_allowed_sibling_host(&self_exe, peer_exe)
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

fn verify_authenticode(path: &Path) -> Result<(), AuthenticodeError> {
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
        // 仅使用本地缓存校验信任链，避免离线/内网 Windows 环境因 CRL/OCSP 网络拉取阻塞 Named Pipe 握手。
        dwProvFlags: WTD_REVOCATION_CHECK_NONE | WTD_CACHE_ONLY_URL_RETRIEVAL,
        ..Default::default()
    };
    let mut action = WINTRUST_ACTION_GENERIC_VERIFY_V2;
    // SAFETY: action 与 data 指向有效本地结构体，WTD_UI_NONE 不弹任何界面。
    let status = unsafe {
        WinVerifyTrust(
            HWND::default(),
            &mut action,
            std::ptr::addr_of_mut!(data).cast(),
        )
    };
    // 释放 WinVerifyTrust 内部状态句柄。
    data.dwStateAction = WTD_STATEACTION_CLOSE;
    let _ = unsafe {
        WinVerifyTrust(
            HWND::default(),
            &mut action,
            std::ptr::addr_of_mut!(data).cast(),
        )
    };
    if status == 0 {
        Ok(())
    } else if status == TRUST_E_NOSIGNATURE.0 {
        Err(AuthenticodeError::NoSignature)
    } else {
        Err(AuthenticodeError::Invalid(status))
    }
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

/// 仅提取 `CN=` / `O=` 主体属性，忽略 `OU=`、`L=`、`C=` 等非身份字段，防止通过其他 RDN 字段伪造主体。
fn push_rdn_value(values: &mut Vec<String>, part: &str) {
    let trimmed = part.trim();
    if let Some(eq) = trimmed.find('=')
        && eq > 0
    {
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

    #[test]
    fn team_subject_defaults_to_none_when_env_unset() {
        assert_eq!(
            TEAM_SUBJECT,
            option_env!("FTAI_WINDOWS_SIGNING_SUBJECT").filter(|subject| !subject.is_empty())
        );
    }

    #[test]
    fn split_subject_rdn_values_only_keeps_cn_and_o() {
        assert_eq!(
            split_subject_rdn_values(
                r#"CN="Example, Inc.", O="Foo ""Bar"" Corp", OU=Fake Subject, L=Shanghai, C=US"#
            ),
            vec!["Example, Inc.", r#"Foo "Bar" Corp"#]
        );
        assert_eq!(
            split_subject_rdn_values("CN=示例科技有限公司, O=示例科技有限公司, C=CN"),
            vec!["示例科技有限公司", "示例科技有限公司"]
        );
        assert_eq!(
            split_subject_rdn_values("OU=示例科技有限公司, C=CN"),
            Vec::<String>::new()
        );
    }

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

    #[test]
    fn verify_peer_rejects_unconfigured_subject_other_signed_and_tampered_binaries() {
        let candidates = [
            Path::new(r"C:\Program Files\nodejs\node.exe"),
            Path::new(r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"),
            Path::new(r"C:\Program Files\Google\Chrome\Application\chrome.exe"),
        ];
        let signed_exe = candidates
            .into_iter()
            .find(|path| path.is_file() && verify_authenticode(path).is_ok())
            .expect("测试机上至少应存在一个带嵌入式 Authenticode 签名的可执行文件");

        // 1. 未配置期望主体时一律 fail-closed 拒绝，即便对端具备有效系统签名。
        assert_eq!(
            verify_peer_executable(signed_exe, None),
            Err(PeerRejection::NotTeamSigned)
        );
        assert_eq!(
            verify_executable_for_subject(signed_exe, Some("")),
            Err(PeerRejection::NotTeamSigned)
        );

        // 2. 其他合法签名程序（如 node.exe / msedge.exe / chrome.exe）与期望主体不匹配时必须拒绝，
        //    即使 is_sibling 返回 true 也不得降级放行。
        assert_eq!(
            verify_peer_executable_with_policy(
                signed_exe,
                Some("Unrelated Example Corp"),
                false,
                |_| true
            ),
            Err(PeerRejection::NotTeamSigned)
        );

        // 3. 期望主体与真实签名者 CN/O 精确匹配时通过校验。
        let subject = extract_signer_subject(signed_exe).expect("提取真实签名者主体");
        let rdns = split_subject_rdn_values(&subject);
        let first_rdn = rdns.first().expect("签名者主体至少包含 CN 或 O");
        assert_eq!(
            verify_executable_for_subject(signed_exe, Some(first_rdn)),
            Ok(())
        );

        // 4. 篡改过签名的二进制（非 TRUST_E_NOSIGNATURE）：即使未开启 require_sig 且位于同目录，也必须拒绝。
        let tampered_dir =
            std::env::temp_dir().join(format!("ftai-peer-tampered-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tampered_dir);
        fs::create_dir_all(&tampered_dir).expect("create tampered_dir");
        let tampered_exe = tampered_dir.join("ftai-rust-host.exe");
        let mut bytes = fs::read(signed_exe).expect("read signed exe");
        // 翻转文件末尾前的若干字节破坏签名摘要，使 WinVerifyTrust 返回 TRUST_E_BAD_DIGEST 而非 TRUST_E_NOSIGNATURE。
        if bytes.len() > 256 {
            let idx = bytes.len() / 2;
            bytes[idx] ^= 0xFF;
        }
        fs::write(&tampered_exe, &bytes).expect("write tampered exe");
        assert!(
            matches!(
                verify_authenticode(&tampered_exe),
                Err(AuthenticodeError::Invalid(_))
            ),
            "篡改已签名文件后 WinVerifyTrust 应返回 Invalid 而非 NoSignature"
        );
        assert_eq!(
            verify_peer_executable_with_policy(&tampered_exe, Some(first_rdn), false, |_| true),
            Err(PeerRejection::NotTeamSigned)
        );
        let _ = fs::remove_dir_all(&tampered_dir);

        // 5. 未签名的测试二进制自身即使配置了主体也不通过严格签名校验；
        //    但仅当 !require_sig 且 is_sibling 通过时允许兜底，开启 require_sig 后拒绝。
        let self_exe = std::env::current_exe().expect("current_exe");
        assert_eq!(
            verify_executable_for_subject(&self_exe, Some(first_rdn)),
            Err(PeerRejection::NotTeamSigned)
        );
        assert_eq!(
            verify_peer_executable_with_policy(&self_exe, Some(first_rdn), false, |_| true),
            Ok(())
        );
        assert_eq!(
            verify_peer_executable_with_policy(&self_exe, Some(first_rdn), true, |_| true),
            Err(PeerRejection::NotTeamSigned)
        );
    }
}
