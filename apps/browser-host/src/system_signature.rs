//! 真实系统调用的签名查询（macOS Security 框架）。
//!
//! 单元测试覆盖不到这一层（要真实的代码签名与真实的连接），由实机验收覆盖。
//! 规则本身在 `crate::identity` 里：这里只负责「问到某一头的团队 ID 与应用标识」，问不到、签名
//! 校验不过，就如实返回 `Unavailable` / `Unsigned`，让规则去拒绝。
//!
//! 取身份的次序：
//!
//! - **先校验签名，再读身份**：不管代码对象是①拉起方还是②socket 对方查出来的，都先用
//!   `SecCodeCheckValidity` 按 `anchor apple generic and certificate leaf[subject.OU] = "<团队 ID>"`
//!   校验一遍，团队 ID 现从签名信息里读出、现拼进要求串——「团队 ID 是我们读到的那个」于是和
//!   「签名由苹果签发的证书签出」绑成一件事，读出的团队 ID 与应用标识才可信。校验不过、或读不出
//!   团队 ID（系统自带程序、ad-hoc 签名、未签名）一律不返回 [`Signature::Signed`]。
//! - **②socket 另一端先把整份审计令牌交给系统**：`LOCAL_PEERTOKEN` 取回的审计令牌（32 字节）原样
//!   包成 `CFData` 传 `kSecGuestAttributeAudit`，不先转成进程号——令牌自带「进程号版本」，对端退出后
//!   进程号被别的程序复用也换不到同一条代码对象；转成进程号再查等于把这一层防护丢掉。只有拿不到
//!   令牌（老内核、非 unix 域套接字）才退回 `LOCAL_PEERPID` 按进程号查，理由见实现报告。
//!
//! 为什么自己声明 `SecCodeCopySigningInformation` 与签名信息字典的两个键：它们没有出现在
//! `security-framework-sys` 的绑定里，而只用 `security-framework` 的安全封装只能校验、读不出团队 ID
//! 与应用标识（`identity` 里那套比较就落空了）。这个函数的 ABI 稳定，自 macOS 10.6 起存在。

use crate::identity::{Signature, SignatureQuery};
// CFTypeRef / OSStatus 等类型走 core-foundation 的重导出，不为它们多引一个 sys crate。
use core_foundation::base::{CFType, CFTypeRef, OSStatus, TCFType};
use core_foundation::data::CFData;
use core_foundation::dictionary::{CFDictionary, CFDictionaryRef};
use core_foundation::number::CFNumber;
use core_foundation::string::{CFString, CFStringRef};
use security_framework_sys::base::errSecSuccess;
use security_framework_sys::code_signing::{
    SecCSFlags, SecCodeCheckValidity, SecCodeCopyGuestWithAttributes, SecCodeRef,
    SecRequirementCreateWithString, SecRequirementRef, kSecGuestAttributeAudit,
    kSecGuestAttributePid,
};
use std::os::unix::io::AsRawFd;
use std::os::unix::net::UnixStream;

/// `LOCAL_PEERTOKEN` 的 socket 选项号（XNU `<sys/un.h>`，`SOL_LOCAL` 为 0）。
const LOCAL_PEERTOKEN: libc::c_int = 0x006;
/// `LOCAL_PEERPID` 的 socket 选项号；审计令牌拿不到时的退路。
const LOCAL_PEERPID: libc::c_int = 0x002;
/// `SOL_LOCAL`：本地（unix 域）套接字的 getsockopt 层号。
const SOL_LOCAL: libc::c_int = 0;
/// `struct audit_token_t` 是 8 个 u32（32 字节）；整块包成 `CFData` 交给 `kSecGuestAttributeAudit`。
const AUDIT_TOKEN_WORDS: usize = 8;
/// `errSecCSUnsigned`：对方确实没有代码签名（ErrSecCS 错误族里的一个，绑定里没有这个常量）。
const ERR_SEC_CS_UNSIGNED: OSStatus = -67062;
/// `kSecCSSigningInformation`（`SecCode.h` 的「信息请求」枚举，值为 `1 << 1`）。
///
/// 团队 ID 属于签名信息（头文件里 `kSecCodeInfoTeamIdentifier` 标着 `/* Signing */`），只有在
/// `SecCodeCopySigningInformation` 传了这个标志时才会出现在返回的字典里；传 0 读到的只有
/// 「generic」类别的键（应用标识等）。`security-framework-sys` 只绑定了校验用的一组同名位
/// （那里 `1 << 1` 是 `kSecCSDoNotValidateExecutable`），所以这个常量在本模块里自己声明。
const SEC_CS_SIGNING_INFORMATION: SecCSFlags = 1 << 1;

// 见模块文档：这个函数与两个键不在 security-framework-sys 的绑定里。
// 校验用的 SecCodeCheckValidity / SecRequirementCreateWithString 有绑定，直接用。
#[link(name = "Security", kind = "framework")]
unsafe extern "C" {
    static kSecCodeInfoIdentifier: CFStringRef;
    static kSecCodeInfoTeamIdentifier: CFStringRef;

    fn SecCodeCopySigningInformation(
        code: SecCodeRef,
        flags: SecCSFlags,
        information: *mut CFDictionaryRef,
    ) -> OSStatus;
}

/// 上架包使用的查询实现：用进程号或审计令牌问内核「这个进程的签名是谁」。
pub struct SystemSignatureQuery;

impl SignatureQuery for SystemSignatureQuery {
    /// ①拉起宿主的一方：按**父进程的进程号**核对。
    ///
    /// 为什么不用审计令牌：审计令牌要从一条连接上取（`LOCAL_PEERTOKEN`），而宿主这里只知道是
    /// 「谁 fork/exec 了我」，拿不到父进程的令牌（`getppid()` 只给进程号）。这个窗口很小：核对发生在
    /// 宿主启动的第一时间，父进程还活着，pid 要等到父进程退出才可能被复用。查到的代码对象同样要
    /// 先过签名校验，见模块文档。
    fn launcher_signature(&self) -> Signature {
        // SAFETY: getppid 无参数、无副作用，任何进程都能调用。
        let parent = unsafe { libc::getppid() };
        signature_of_pid(parent)
    }

    /// ②socket 另一端：先把 **`LOCAL_PEERTOKEN` 取回的整份审计令牌**交给系统去查代码对象。
    ///
    /// 令牌由内核在连接建立时生成，自带进程号与「进程号版本」；整份交给 `kSecGuestAttributeAudit`
    /// 由系统解析，才能挡住「对端退出、进程号被复用给另一个进程」这一手。只有拿不到令牌（老内核、
    /// 非 unix 域套接字）才退回 `LOCAL_PEERPID` 按进程号查（理由见实现报告）；两者都拿不到就是
    /// `Unavailable`，核对不通过。
    fn peer_signature(&self, socket: &UnixStream) -> Signature {
        match peer_audit_token(socket) {
            Some(token) => signature_of_audit_token(&token),
            None => match peer_pid(socket) {
                Some(pid) => signature_of_pid(pid),
                None => Signature::Unavailable,
            },
        }
    }
}

/// 取 socket 对端的**整份审计令牌**（`LOCAL_PEERTOKEN`，`struct audit_token_t`）。
///
/// 这里只要 32 字节原样，不解析其中的进程号：解析出来就落回「按进程号查」那条老路。
fn peer_audit_token(socket: &UnixStream) -> Option<[u32; AUDIT_TOKEN_WORDS]> {
    let mut token = [0u32; AUDIT_TOKEN_WORDS];
    let mut length = std::mem::size_of_val(&token) as libc::socklen_t;
    // SAFETY: fd 来自传入的活动连接；缓冲区与长度都按 audit_token_t 的大小给出，内核只会写入这么多，
    // 返回的长度不足时下面按字节数复核。
    let status = unsafe {
        libc::getsockopt(
            socket.as_raw_fd(),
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

/// 拿不到审计令牌时的退路：按 `LOCAL_PEERPID` 取对端进程号，再按进程号查签名。
fn peer_pid(socket: &UnixStream) -> Option<libc::pid_t> {
    let mut pid: libc::pid_t = 0;
    let mut length = std::mem::size_of_val(&pid) as libc::socklen_t;
    // SAFETY: 同上；缓冲区与长度都按 pid_t 的大小给出，内核只会写入这么多。
    let status = unsafe {
        libc::getsockopt(
            socket.as_raw_fd(),
            SOL_LOCAL,
            LOCAL_PEERPID,
            std::ptr::addr_of_mut!(pid).cast(),
            &mut length,
        )
    };
    if status == 0 && length as usize == std::mem::size_of_val(&pid) && pid > 0 {
        Some(pid)
    } else {
        None
    }
}

/// 按**整份审计令牌**查代码对象，再读出身份。
///
/// 属性值必须是 `CFData` 包住的 `audit_token_t`；令牌在这一步不许被降级成进程号。
fn signature_of_audit_token(token: &[u32; AUDIT_TOKEN_WORDS]) -> Signature {
    // 内核给回来的是本机字序的内存镜像，逐字按本机字序拼回 32 字节即可。
    let bytes: Vec<u8> = token.iter().flat_map(|word| word.to_ne_bytes()).collect();
    let attributes = CFDictionary::from_CFType_pairs(&[(
        // SAFETY: 框架里的全局 CFString 常量，进程生命周期内一直有效；get 规则会自己 retain。
        unsafe { CFString::wrap_under_get_rule(kSecGuestAttributeAudit) },
        CFData::from_buffer(&bytes).as_CFType(),
    )]);
    signature_of_attributes(attributes)
}

/// 用进程号取该进程的代码签名信息，读出团队 ID 与应用标识。
///
/// 公开出来是给实机验收用的：真实的「拉起方 / socket 对方」只能靠实机跑出来，验收时可以直接
/// 对着真实进程调它，看返回的团队 ID 与应用标识对不对（单元测试用假结果，见 `tests/identity.rs`）。
pub fn signature_of_pid(pid: libc::pid_t) -> Signature {
    if pid <= 0 {
        return Signature::Unavailable;
    }
    // 属性字典：kSecGuestAttributePid → 进程号。取到的是「这个进程的代码对象」。
    let attributes = CFDictionary::from_CFType_pairs(&[(
        // SAFETY: 框架里的全局 CFString 常量，进程生命周期内一直有效；get 规则会自己 retain。
        unsafe { CFString::wrap_under_get_rule(kSecGuestAttributePid) },
        CFNumber::from(pid).as_CFType(),
    )]);
    signature_of_attributes(attributes)
}

/// 按属性字典取代码对象，再读出身份；①、②两条路只在这里有区别。
fn signature_of_attributes(attributes: CFDictionary<CFString, CFType>) -> Signature {
    let mut guest: SecCodeRef = std::ptr::null_mut();
    // SAFETY: host 传 null 表示「本机上的进程」；属性字典与出参都指向本地栈变量。
    let status = unsafe {
        SecCodeCopyGuestWithAttributes(
            std::ptr::null_mut(),
            attributes.as_concrete_TypeRef(),
            0,
            &mut guest,
        )
    };
    if status != errSecSuccess || guest.is_null() {
        return classify_failure(status);
    }
    signature_of_guest(guest)
}

/// 从代码对象读出身份：**先校验签名有效，再读团队 ID 与应用标识**。
///
/// 顺序不能颠倒：校验用的要求串要按读出来的团队 ID 现拼（见 [`verify_signed_by_team`]）。
fn signature_of_guest(guest: SecCodeRef) -> Signature {
    // 创建规则：这层包装负责在离开作用域时 CFRelease。
    // SAFETY: 调用方按创建规则拿到了非空对象。
    let guest = unsafe { CFType::wrap_under_create_rule(guest as CFTypeRef) };
    let code = guest.as_concrete_TypeRef() as SecCodeRef;

    let mut information: CFDictionaryRef = std::ptr::null_mut();
    // SAFETY: code 是有效的代码对象；出参指向本地栈变量。
    let status = unsafe {
        SecCodeCopySigningInformation(code, SEC_CS_SIGNING_INFORMATION, &mut information)
    };
    if status != errSecSuccess || information.is_null() {
        return classify_failure(status);
    }
    // SAFETY: 上面按创建规则拿到了非空字典。
    let information =
        unsafe { CFDictionary::<CFString, CFType>::wrap_under_create_rule(information) };
    // SAFETY: 两个键是框架里的全局常量；只在字典里查值，不解引用别的东西。
    let (team_key, bundle_key) = unsafe { (kSecCodeInfoTeamIdentifier, kSecCodeInfoIdentifier) };
    let (Some(team_id), Some(bundle_id)) = (
        string_value(&information, team_key),
        string_value(&information, bundle_key),
    ) else {
        // 查得到代码对象却读不出团队 ID 或应用标识（系统自带程序、ad-hoc 签名）：当「取不到身份」，
        // 核对照旧不通过——这里不能因为「读不出来」就当成合格。
        return Signature::Unavailable;
    };
    // 签名本身没过校验（团队 ID 不是苹果签发证书里的那个、签名被改过）：一样不返回 `Signed`。
    if let Err(failure) = verify_signed_by_team(code, &team_id) {
        return failure;
    }
    Signature::Signed { team_id, bundle_id }
}

/// 按「苹果签发的证书 + 该团队 ID」校验代码对象的签名。
///
/// 要求串原样是：`anchor apple generic and certificate leaf[subject.OU] = "<团队 ID>"`。
/// `anchor apple generic` 把证书链限定到苹果签发的锚点，`certificate leaf[subject.OU]` 再把叶证书
/// 的团队 ID 钉死到刚读出的那个值上。失败时返回该按哪种结果交回（`Unsigned` / `Unavailable`）。
fn verify_signed_by_team(code: SecCodeRef, team_id: &str) -> Result<(), Signature> {
    // 团队 ID 直接拼进要求串：不是 ASCII 字母数字（正常团队 ID 是 10 位大写字母数字）就不拼，
    // 宁可当成「取不到身份」，也不让要求串被拼出别的意思。
    if team_id.is_empty()
        || !team_id
            .chars()
            .all(|character| character.is_ascii_alphanumeric())
    {
        return Err(Signature::Unavailable);
    }
    let text = CFString::new(&format!(
        "anchor apple generic and certificate leaf[subject.OU] = \"{team_id}\""
    ));
    let mut requirement: SecRequirementRef = std::ptr::null_mut();
    // SAFETY: 要求串是本函数刚拼出来的字符串对象；出参指向本地栈变量。
    let status =
        unsafe { SecRequirementCreateWithString(text.as_concrete_TypeRef(), 0, &mut requirement) };
    if status != errSecSuccess || requirement.is_null() {
        return Err(classify_failure(status));
    }
    // 创建规则：离开作用域时 CFRelease。
    // SAFETY: 上面按创建规则拿到了非空对象。
    let requirement = unsafe { CFType::wrap_under_create_rule(requirement as CFTypeRef) };
    // SAFETY: code 是有效的代码对象；requirement 是本函数刚创建的要求对象，此刻仍然有效。
    let status = unsafe {
        SecCodeCheckValidity(
            code,
            0,
            requirement.as_concrete_TypeRef() as SecRequirementRef,
        )
    };
    if status == errSecSuccess {
        Ok(())
    } else {
        Err(classify_failure(status))
    }
}

/// 从签名信息字典里按全局键取一个字符串值。
fn string_value(information: &CFDictionary<CFString, CFType>, key: CFStringRef) -> Option<String> {
    if key.is_null() {
        return None;
    }
    // SAFETY: key 是框架里的全局 CFString 常量。
    let key = unsafe { CFString::wrap_under_get_rule(key) };
    information
        .find(&key)
        .and_then(|value| value.downcast::<CFString>())
        .map(|text| text.to_string())
}

/// 把 Security 框架的错误码翻成「没签名」或「查不到」。
///
/// 两者在核对规则里同样不通过，区分只是让 [`Signature`] 如实描述原因：只有框架明确说没有签名
/// （`errSecCSUnsigned`）才算 [`Signature::Unsigned`]，其余失败（进程已退出、权限不足、参数不对、
/// 签名校验没过）都算 [`Signature::Unavailable`]。
fn classify_failure(status: OSStatus) -> Signature {
    if status == ERR_SEC_CS_UNSIGNED {
        Signature::Unsigned
    } else {
        Signature::Unavailable
    }
}
