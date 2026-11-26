//! 调用方核对的签名部分。只在 macOS 编译。
//!
//! 正式核对只认团队 `TEAM_ID` 签名、签名有效的程序：ad-hoc 签名、没签名、
//! 系统自带程序（Apple 签名但不是这个团队）、别的团队都拒。
//!
//! 要求串固定为 `anchor apple generic and certificate leaf[subject.OU] = "<TEAM_ID>"`：
//! `anchor apple generic` 把证书链限定到苹果签发的锚点，`certificate leaf[subject.OU]`
//! 再把叶证书的团队钉死。连接时核对对端进程（`SecCode`），磁盘上的程序核对静态代码
//! （`SecStaticCode`），两边用同一个要求串。写法参考 `apps/browser-host` 的 `system_signature.rs`。

use core_foundation::base::{CFType, CFTypeRef, TCFType};
use core_foundation::data::CFData;
use core_foundation::dictionary::CFDictionary;
use core_foundation::string::CFString;
use core_foundation::url::CFURL;
use security_framework_sys::base::errSecSuccess;
use security_framework_sys::code_signing::{
    SecCodeCheckValidity, SecCodeCopyGuestWithAttributes, SecCodeRef,
    SecRequirementCreateWithString, SecRequirementRef, SecStaticCodeCheckValidity,
    SecStaticCodeCreateWithPath, SecStaticCodeRef, kSecGuestAttributeAudit,
};
use std::os::unix::io::AsRawFd;
use std::os::unix::net::UnixStream;
use std::path::Path;

/// 开发者团队 ID：由编译期环境变量 `FTAI_APPLE_TEAM_ID` 或 `APPLE_TEAM_ID` 注入；未配置时正式核对一律拒绝（fail-closed）。
pub const TEAM_ID: Option<&str> = match option_env!("FTAI_APPLE_TEAM_ID") {
    Some(id) if !id.is_empty() => Some(id),
    _ => match option_env!("APPLE_TEAM_ID") {
        Some(id) if !id.is_empty() => Some(id),
        _ => None,
    },
};

/// 调用方没通过核对的原因（只进日志；回给对端的一律是 `peer_rejected`）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PeerRejection {
    /// 不是同一用户。
    DifferentUser,
    /// 签名不满足团队要求。
    NotTeamSigned,
    /// 取不到对端身份（进程已退出等）。
    Unknown,
}

/// `SOL_LOCAL`：unix 域套接字的 getsockopt 层号（XNU `<sys/un.h>`）。
const SOL_LOCAL: libc::c_int = 0;
/// `LOCAL_PEERPID`：对端进程号。
const LOCAL_PEERPID: libc::c_int = 0x002;
/// `LOCAL_PEERTOKEN`：对端的审计令牌（`audit_token_t`，8 个 u32）。
const LOCAL_PEERTOKEN: libc::c_int = 0x006;
const AUDIT_TOKEN_WORDS: usize = 8;

/// 按正式核对规则检查一个可执行文件的签名。
/// 连接时核对的是对端进程（审计令牌），规则与这里相同；这个函数让规则能脱离连接单测。
pub fn verify_executable(path: &Path) -> Result<(), PeerRejection> {
    let url = CFURL::from_path(path, false).ok_or(PeerRejection::Unknown)?;
    let mut code: SecStaticCodeRef = std::ptr::null_mut();
    // SAFETY: url 是有效的 CFURL；出参指向本地变量，成功时按创建规则拿到一个引用。
    let status = unsafe { SecStaticCodeCreateWithPath(url.as_concrete_TypeRef(), 0, &mut code) };
    if status != errSecSuccess || code.is_null() {
        return Err(PeerRejection::Unknown);
    }
    // SAFETY: 上面按创建规则拿到了非空对象，交给包装在离开作用域时释放。
    let code = unsafe { CFType::wrap_under_create_rule(code as CFTypeRef) };
    let requirement = team_requirement()?;
    // SAFETY: code 与 requirement 都是本函数持有的有效对象。flags 为 0 即完整校验（含资源）。
    let status = unsafe {
        SecStaticCodeCheckValidity(
            code.as_CFTypeRef() as SecStaticCodeRef,
            0,
            requirement.as_CFTypeRef() as SecRequirementRef,
        )
    };
    if status == errSecSuccess {
        Ok(())
    } else {
        Err(PeerRejection::NotTeamSigned)
    }
}

/// 连接对端的进程号与用户号（`LOCAL_PEERPID`、`getpeereid`）。取不到返回 `None`。
pub fn peer_process(stream: &UnixStream) -> Option<(i32, u32)> {
    let fd = stream.as_raw_fd();
    let mut pid: libc::pid_t = 0;
    let mut length = std::mem::size_of_val(&pid) as libc::socklen_t;
    // SAFETY: fd 来自活动的连接；缓冲区与长度都按 pid_t 的大小给出，内核只会写入这么多。
    let status = unsafe {
        libc::getsockopt(
            fd,
            SOL_LOCAL,
            LOCAL_PEERPID,
            std::ptr::addr_of_mut!(pid).cast(),
            &mut length,
        )
    };
    if status != 0 || pid <= 0 {
        return None;
    }
    let mut uid: libc::uid_t = 0;
    let mut gid: libc::gid_t = 0;
    // SAFETY: fd 来自活动的连接；两个出参指向本地变量。
    if unsafe { libc::getpeereid(fd, &mut uid, &mut gid) } != 0 {
        return None;
    }
    Some((pid, uid))
}

/// 正式核对：对端进程的签名满足团队要求。
///
/// 用 `LOCAL_PEERTOKEN` 取回的整份审计令牌查对端代码，而不是先转成进程号再查：
/// 令牌自带「进程号版本」，对端退出、进程号被别的程序复用时查不到同一份代码。
/// 拿不到令牌就当取不到身份，不退回按进程号查。
pub fn verify_peer(stream: &UnixStream) -> Result<(), PeerRejection> {
    let token = peer_audit_token(stream).ok_or(PeerRejection::Unknown)?;
    // 内核给回来的是本机字序的内存镜像，逐字按本机字序拼回 32 字节。
    let bytes: Vec<u8> = token.iter().flat_map(|word| word.to_ne_bytes()).collect();
    let attributes = CFDictionary::from_CFType_pairs(&[(
        // SAFETY: 框架里的全局 CFString 常量，进程生命周期内一直有效；get 规则会自己 retain。
        unsafe { CFString::wrap_under_get_rule(kSecGuestAttributeAudit) },
        CFData::from_buffer(&bytes).as_CFType(),
    )]);
    let mut guest: SecCodeRef = std::ptr::null_mut();
    // SAFETY: host 传 null 表示「本机上的进程」；属性字典与出参都是本地变量。
    let status = unsafe {
        SecCodeCopyGuestWithAttributes(
            std::ptr::null_mut(),
            attributes.as_concrete_TypeRef(),
            0,
            &mut guest,
        )
    };
    if status != errSecSuccess || guest.is_null() {
        return Err(PeerRejection::Unknown);
    }
    // SAFETY: 上面按创建规则拿到了非空对象。
    let guest = unsafe { CFType::wrap_under_create_rule(guest as CFTypeRef) };
    let requirement = team_requirement()?;
    // SAFETY: guest 与 requirement 都是本函数持有的有效对象。
    let status = unsafe {
        SecCodeCheckValidity(
            guest.as_CFTypeRef() as SecCodeRef,
            0,
            requirement.as_CFTypeRef() as SecRequirementRef,
        )
    };
    if status == errSecSuccess {
        Ok(())
    } else {
        Err(PeerRejection::NotTeamSigned)
    }
}

/// 团队签名的要求对象；未在编译期配置团队 ID 时直接拒绝（fail-closed）。
fn team_requirement() -> Result<CFType, PeerRejection> {
    let team_id = TEAM_ID.ok_or(PeerRejection::NotTeamSigned)?;
    let text = CFString::new(&format!(
        "anchor apple generic and certificate leaf[subject.OU] = \"{team_id}\""
    ));
    let mut requirement: SecRequirementRef = std::ptr::null_mut();
    // SAFETY: text 是本函数刚建的字符串对象；出参指向本地变量。
    let status =
        unsafe { SecRequirementCreateWithString(text.as_concrete_TypeRef(), 0, &mut requirement) };
    if status != errSecSuccess || requirement.is_null() {
        return Err(PeerRejection::Unknown);
    }
    // SAFETY: 上面按创建规则拿到了非空对象。
    Ok(unsafe { CFType::wrap_under_create_rule(requirement as CFTypeRef) })
}

/// 对端的整份审计令牌。只要 32 字节原样，不从里面解析进程号。
fn peer_audit_token(stream: &UnixStream) -> Option<[u32; AUDIT_TOKEN_WORDS]> {
    let mut token = [0u32; AUDIT_TOKEN_WORDS];
    let mut length = std::mem::size_of_val(&token) as libc::socklen_t;
    // SAFETY: fd 来自活动的连接；缓冲区与长度都按 audit_token_t 的大小给出，内核只会写入这么多，
    // 返回的长度不足时下面复核。
    let status = unsafe {
        libc::getsockopt(
            stream.as_raw_fd(),
            SOL_LOCAL,
            LOCAL_PEERTOKEN,
            token.as_mut_ptr().cast(),
            &mut length,
        )
    };
    if status == 0 && length as usize >= std::mem::size_of_val(&token) {
        Some(token)
    } else {
        None
    }
}
