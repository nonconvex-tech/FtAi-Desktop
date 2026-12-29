//! 交互命令的流程（`setup`、`login`、`pair`、`remote on | devices | revoke`）：调用宿主、看宿主推来的状态、向用户要
//! 输入，决定下一步做什么。流程不写终端，只经 [`Ui`] 报告发生了什么（[`Note`]）、要什么输入（[`Prompt`]），再等用户的回答
//! （[`UiEvent`]）。界面有两种：行内界面（tui.rs）与纯文本（plain.rs），同一个流程两边都能跑，测试里换成脚本化的界面与假宿主
//! （tests.rs）。

pub mod account;
pub mod remote;
pub mod setup;

#[cfg(test)]
mod tests;

use serde_json::Value;

use crate::host::{CallError, Subscription};
use crate::messages::Lang;

/// 流程走到一半就结束（已经告诉了用户）时的退出码；走完时是 `Ok`。
pub type Flow<T> = Result<T, std::process::ExitCode>;

pub const INTERRUPTED: u8 = 130;

/// 配对方式在宿主协议上的取值（plugins/remote-control 的 `PairingMode`）。
pub const PAIRING_REQUIRED: &str = "required";
pub const PAIRING_NONE: &str = "none";

/// 向导里的一步，行内界面画成步骤清单。
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Step {
    SignIn,
    Key,
    Remote,
    Pairing,
}

#[derive(Clone, PartialEq, Eq, Debug)]
pub enum StepState {
    Pending,
    Active,
    /// 做完了，可带一句结果（登录者、配对上的设备）。
    Done(Option<String>),
    /// 这个账号不需要（不是内部账号时的模型 Key）。
    Skipped,
    /// 用户跳过了，之后再做（按 Esc 没填模型 Key）。
    Later,
    Failed,
}

/// 开机自动运行的结果（`ftai_linux_setup::autostart`）。
#[derive(Clone, PartialEq, Eq, Debug)]
pub enum Autostart {
    /// 这台机器用不了用户级 systemd。
    Unsupported,
    AlreadyOn,
    /// 用户答了不要。
    Declined,
    /// 不在终端里又没用 `--autostart`。
    NotAsked,
    /// 设置好了；`linger` 是还要用户用 sudo 运行的命令。
    Enabled {
        linger: Option<String>,
    },
    Failed(String),
}

/// 一键设置做完时的总结。
#[derive(Clone, PartialEq, Eq, Debug)]
pub struct Summary {
    /// 本机名：其他设备上看到的这台服务器。
    pub device: String,
    /// 已配对的设备名。
    pub paired: Vec<String>,
    pub autostart: Autostart,
    /// 命令沙箱用不了时：(`commandSandbox` 的状态, 装 bubblewrap 的命令)。
    pub sandbox: Option<(String, String)>,
}

/// 流程里发生的事。界面各按各的方式呈现：纯文本照旧逐行写出，行内界面更新步骤清单与面板，结论插到界面上方留在滚动记录里。
#[derive(Clone, PartialEq, Eq, Debug)]
pub enum Note {
    /// 向导的步骤，按顺序；之后的 `Step` 只改其中的。
    Steps(Vec<Step>),
    Step(Step, StepState),
    SignedIn(String),
    /// 用户没同意改用这一份安装（[`Prompt::Takeover`]）：什么都没动。
    TakeoverDeclined,
    /// 设备登录的码与网址：用户在任意设备的浏览器里打开网址、输入码并确认。
    SignInCode {
        uri: String,
        code: String,
        complete: String,
    },
    /// 带添加码登录：桌面端替用户打开确认页，这里只请用户在浏览器里确认。`device` 是本机名；`complete` 是确认页，浏览器没打开
    /// 时用户自己打开它。
    SignInBrowser {
        device: String,
        complete: String,
    },
    /// `ftai login` 时已经登录着：换账号要先退出登录。
    SwitchAccount,
    SignInRetrying,
    /// 登录码过期，已原地换了新的（只在行内界面里换）。
    SignInRenewed,
    /// 用户按 Ctrl-C 取消了登录。
    SignInCancelled,
    /// 登录在浏览器里被拒绝，或在别处被取消；带着请用户重新运行的命令。
    SignInDenied(&'static str),
    /// 登录码过期、登录没通过校验；带着请用户重新运行的命令。
    SignInExpired(&'static str),
    SignInFailed(&'static str),
    /// 添加码无效、过期或已用过。
    JoinCodeInvalid,
    /// 宿主扩展要求补充凭据（提示文案由宿主按语言下发）。
    CredentialNeeded(String),
    CredentialSaved(String),
    /// 粘贴的凭据未通过校验（错误说明由宿主按语言下发）。
    CredentialRejected(String),
    /// 未填写凭据就结束了。
    CredentialSkipped(String),
    /// 已登录，但宿主核对或保存凭据时服务不可达。
    CredentialUnchecked(String),
    TurnedOn {
        pairing_required: bool,
    },
    /// 开启后等了一会儿连接还没连上：此刻的连接状态（还在连、出错、被另一个实例占着、没登录时没连）。
    NotConnectedYet(String),
    /// 流程因出错结束：进行中的步骤画成失败，原因随后由命令说明（main.rs）。
    Aborted,
    Autostart(Autostart),
    /// 命令沙箱用不了时的建议：(状态, 装 bubblewrap 的命令)。
    Sandbox(String, String),
    /// 看着远程控制时登录者变了：None 是没登录。
    Account(Option<String>),
    Switch {
        enabled: bool,
        pairing_required: bool,
    },
    Connection(String),
    Paired(String),
    /// 正在问的配对请求在别处结束了。
    PairingEnded,
    /// `respondPairing` 的结论。
    PairingAnswer(String),
    /// `ftai pair` 开始等配对请求。
    PairWaiting,
    /// `ftai pair <验证码>`：要核对的是这台设备的请求。
    PairingRequested(String),
    /// `ftai pair <验证码>`：核对通过，这台设备已授权。
    Authorized(String),
    /// `ftai pair <验证码>`：此刻没有等待确认的配对请求。
    NoPairingRequest,
    /// `ftai pair <验证码>`：有几台设备同时在等待，又不在终端里，没法问是哪一台。
    PairingAmbiguous(usize),
    /// `ftai setup` 开始等桌面端或手机发起配对，要用户输入数字。
    SetupPairWaiting,
    /// 带添加码时等桌面端自动配对。
    JoinWaiting {
        device: String,
    },
    /// 自动配对没成：`failed`、`expired`，或宿主不认添加码（`unsupported`）；随后改为手动输入配对数字。
    JoinFailed(String),
    NoDevices,
    Revoked {
        name: String,
    },
    SetupDone(Summary),
    LanguageSaved(Lang),
}

/// 已配对的一台设备。
#[derive(Clone, PartialEq, Eq, Debug)]
pub struct Device {
    pub id: String,
    pub name: String,
}

/// 向用户要的输入。同一时刻至多一个；`None` 收起。
#[derive(Clone, PartialEq, Eq, Debug)]
pub enum Prompt {
    /// 粘贴不回显的密钥/凭据（标签、行内提示与底部操作提示由宿主扩展按语言提供）。
    Secret {
        label: String,
        prompt: String,
        hint: String,
    },
    /// 输入新设备上显示的验证码；空回答是拒绝。
    PairingCode { device: String },
    /// 要不要配对确认：选项 0 是要，1 是不要；`required` 是默认选中的。
    Pairing { required: bool },
    /// 要不要开机自动运行：0 是要，1 是不要。
    Autostart,
    /// 界面语言：0 是简体中文，1 是英文。
    Language { default: Lang },
    /// 从已配对的设备里选一台。
    Device { devices: Vec<Device> },
    /// `ftai pair <验证码>` 时不止一台设备在请求配对：选出验证码属于哪一台。
    PairingDevice { devices: Vec<Device> },
    /// 确认移除：0 是移除，1 是取消。
    Revoke { name: String },
    /// 这台机器上另一份安装的后台服务在用这里的数据（宿主的 daemon.rs）：要不要改用现在这一份。0 是改用，1 是取消。
    /// `executable` 是那一份的宿主可执行文件。
    Takeover {
        executable: String,
        version: Option<String>,
    },
}

impl Prompt {
    /// 选项是设备时的那些设备：界面在名字旁边另画编号。
    pub fn devices(&self) -> Option<&[Device]> {
        match self {
            Prompt::Device { devices } | Prompt::PairingDevice { devices } => Some(devices),
            _ => None,
        }
    }
}

#[derive(Clone, PartialEq, Eq, Debug)]
pub enum Answer {
    Text(String),
    Choice(usize),
}

#[derive(Clone, PartialEq, Eq, Debug)]
pub enum UiEvent {
    Answer(Answer),
    /// Ctrl-C，或被要求结束（SIGTERM）。之后再等还是它。
    Interrupted,
    /// 正在问的时候用户不答了（读到输入的结尾、按 Esc）。只在有 [`Prompt`] 时给出，同一次输入至多一次。
    Ended,
}

/// 流程看到的界面。
pub trait Ui {
    /// 当前界面语言（默认英文，供向宿主请求本地化提示）。
    fn lang(&self) -> Lang {
        Lang::En
    }
    /// 报告一件事。
    fn note(&mut self, note: Note);
    /// 换成要这个输入，或收起（None）。
    fn prompt(&mut self, prompt: Option<Prompt>);
    /// 能不能向用户要输入：标准输入是终端。
    fn interactive(&self) -> bool;
    /// 是不是一直开着的行内界面：过期的登录码原地换新、能从列表里选设备。
    fn live(&self) -> bool;
    /// 等下一个回答，或用户要结束。没在问的时候用户敲的内容不算，只等结束；可以随时取消（与宿主的推送一起等）。
    async fn next(&mut self) -> UiEvent;
}

/// 流的下一条推送；流结束、连接断开或出错都是失败。
pub async fn pushed(subscription: &mut Subscription) -> anyhow::Result<Value> {
    Ok(subscription.next().await.ok_or(CallError::Disconnected)??)
}

/// 账号状态里登录者的名字（没有名字时用邮箱、再用 id）；未登录时为 None。
pub fn signed_in_name(account: &Value) -> Option<String> {
    let user = account["session"]["user"].as_object()?;
    ["name", "email", "id"]
        .into_iter()
        .find_map(|key| user.get(key)?.as_str().filter(|value| !value.is_empty()))
        .map(str::to_owned)
}

/// 登录者是照上次核对到的显示的：这次还没能和账号服务核对。
pub fn sign_in_is_stale(account: &Value) -> bool {
    account["stale"] == true
}

/// 状态里一组条目的 (id, 设备名)。
pub fn entries<'a>(list: &'a Value, id: &str) -> Vec<(&'a str, &'a str)> {
    list.as_array()
        .into_iter()
        .flatten()
        .filter_map(|entry| {
            Some((
                entry[id].as_str()?,
                entry["deviceName"].as_str().unwrap_or_default(),
            ))
        })
        .collect()
}

/// 一条等本机确认的配对请求。
#[derive(Clone, PartialEq, Eq, Debug)]
pub struct PairingRequest {
    pub id: String,
    pub device: Device,
    /// 过期时刻（毫秒时间戳）。
    pub expires_at: u64,
}

impl PairingRequest {
    /// `now`（毫秒时间戳）时还剩几秒；过期了是 0。
    pub fn seconds_left(&self, now: u64) -> u64 {
        self.expires_at.saturating_sub(now).div_ceil(1000)
    }
}

/// 远程控制状态里等本机确认的配对请求，按到达顺序；`now`（毫秒时间戳）时已过期、宿主还没来得及去掉的不算。没有名字的设备
/// 用编号称呼。
pub fn pairing_requests(remote: &Value, now: u64) -> Vec<PairingRequest> {
    remote["pairingRequests"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|entry| {
            let device_id = entry["deviceId"].as_str().unwrap_or_default();
            let name = entry["deviceName"].as_str().unwrap_or_default();
            Some(PairingRequest {
                id: entry["requestId"].as_str()?.to_owned(),
                device: Device {
                    id: device_id.to_owned(),
                    name: if name.is_empty() { device_id } else { name }.to_owned(),
                },
                expires_at: entry["expiresAt"].as_u64().unwrap_or_default(),
            })
        })
        .filter(|request| request.seconds_left(now) > 0)
        .collect()
}

/// 把用户给的验证码收成 6 位数字：去掉空白（设备上按 3 位一组显示），不是 6 位数字时为 None。
pub fn pairing_code(given: &str) -> Option<String> {
    let code: String = given.split_whitespace().collect();
    (code.len() == 6 && code.bytes().all(|byte| byte.is_ascii_digit())).then_some(code)
}

/// 本机名：宿主登记远程控制设备时用的就是它，桌面端按它找到这台服务器。取不到时为空。
pub fn host_name() -> String {
    #[cfg(unix)]
    {
        let mut buffer = [0u8; 256];
        // SAFETY: 传入的缓冲区与长度一致；成功时写入以 NUL 结尾（截断时可能没有，下面按长度兜底）
        if unsafe { libc::gethostname(buffer.as_mut_ptr().cast(), buffer.len()) } == 0 {
            let end = buffer
                .iter()
                .position(|byte| *byte == 0)
                .unwrap_or(buffer.len());
            return String::from_utf8_lossy(&buffer[..end]).into_owned();
        }
        String::new()
    }
    #[cfg(not(unix))]
    {
        std::env::var("COMPUTERNAME").unwrap_or_default()
    }
}
