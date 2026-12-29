//! 远程控制：开启、配对、已配对的设备，以及开启时顺带的开机自动运行与命令沙箱建议。

use std::collections::HashSet;
use std::process::ExitCode;
use std::time::Duration;

use serde_json::{Value, json};

use super::{
    Answer, Autostart, Device, Flow, INTERRUPTED, Note, PAIRING_NONE, PAIRING_REQUIRED,
    PairingRequest, Prompt, Ui, UiEvent, entries, signed_in_name,
};
use crate::host::{CallError, Client};
use ftai_linux_setup::{autostart, bubblewrap};

// 测试里不碰这台机器的 systemd：流程照常走，开机自动运行按用不了算
#[cfg(not(test))]
use autostart::{enable as enable_autostart, state as autostart_state};

#[cfg(test)]
fn autostart_state() -> autostart::State {
    autostart::State::Unsupported
}

#[cfg(test)]
fn enable_autostart() -> anyhow::Result<autostart::Linger> {
    unreachable!("autostart is unsupported in tests")
}

/// 开启后最多等连接有结论多久：通常一两秒就连上；等不到时照实说此刻的状态，用户之后用 `ftai status` 看。
const CONNECT_WAIT: Duration = Duration::from_secs(10);

/// 远程控制此刻的状态。
pub async fn state(client: &Client) -> Result<Value, CallError> {
    client
        .subscribe("ftaiRemoteControl.watch", Value::Null)
        .next()
        .await
        .ok_or(CallError::Disconnected)?
}

/// 开启远程控制。没用 `--pairing` 指定时，在终端里问要不要配对确认（默认是上次的选择）；不在终端里按要。之后在 Linux 上
/// 经用户同意设置开机自动运行（[`offer_autostart`]），再看要不要建议装命令沙箱。
pub async fn turn_on<U: Ui>(
    ui: &mut U,
    client: &Client,
    pairing: Option<&'static str>,
    autostart: bool,
) -> anyhow::Result<ExitCode> {
    let pairing = match pairing {
        Some(pairing) => pairing,
        None if ui.interactive() => {
            let last = state(client).await?["pairing"].as_str() != Some(PAIRING_NONE);
            ui.prompt(Some(Prompt::Pairing { required: last }));
            let answer = ui.next().await;
            ui.prompt(None);
            match answer {
                UiEvent::Answer(Answer::Choice(1)) => PAIRING_NONE,
                UiEvent::Answer(_) => PAIRING_REQUIRED,
                UiEvent::Ended if last => PAIRING_REQUIRED,
                UiEvent::Ended => PAIRING_NONE,
                UiEvent::Interrupted => return Ok(ExitCode::from(INTERRUPTED)),
            }
        }
        None => PAIRING_REQUIRED,
    };
    client
        .call("ftaiRemoteControl.turnOn", json!({ "pairing": pairing }))
        .await?;
    ui.note(Note::TurnedOn {
        pairing_required: pairing == PAIRING_REQUIRED,
    });
    // 开关开上不等于连上了：没连上时把此刻的状态说出来，免得用户在手机上找不到这台机器却不知道为什么
    let connection = settled_connection(client).await;
    if connection != "connected" {
        ui.note(Note::NotConnectedYet(connection));
    }
    match offer_autostart(ui, autostart).await {
        Ok(outcome) => ui.note(Note::Autostart(outcome)),
        Err(code) => return Ok(code),
    }
    if let Some((state, install)) = sandbox(client).await {
        ui.note(Note::Sandbox(state, install));
    }
    Ok(ExitCode::SUCCESS)
}

/// 开启之后的连接：等到连上、出错或被另一个实例占着，最多 [`CONNECT_WAIT`]；等不到时是最后一次看到的（还在连，或没登录时
/// 没连）。出错时宿主会自己重试，这里不再等。
async fn settled_connection(client: &Client) -> String {
    let mut watch = client.subscribe("ftaiRemoteControl.watch", Value::Null);
    let deadline = tokio::time::sleep(CONNECT_WAIT);
    tokio::pin!(deadline);
    let mut last = String::new();
    loop {
        tokio::select! {
            () = &mut deadline => return last,
            state = watch.next() => {
                let Some(Ok(state)) = state else {
                    return last;
                };
                last = state["connection"].as_str().unwrap_or_default().to_owned();
                if matches!(last.as_str(), "connected" | "errored" | "replaced" | "paused") {
                    return last;
                }
            }
        }
    }
}

/// 开机自动运行（`ftai_linux_setup::autostart`）：远程控制要后台服务一直在，重启后没人拉起它就断了。已经设置过的不再设置；没设置的要用户同意
/// 才设置：`flag`（用了 `--autostart`，或 `ftai setup`），或问了、答了要。不在终端里又没 `flag` 时不设置。Ctrl-C 时结束流程。
pub async fn offer_autostart<U: Ui>(ui: &mut U, flag: bool) -> Flow<Autostart> {
    let consent = match tokio::task::spawn_blocking(autostart_state).await {
        Ok(autostart::State::Unsupported) | Err(_) => return Ok(Autostart::Unsupported),
        Ok(autostart::State::On { .. }) => return Ok(Autostart::AlreadyOn),
        Ok(autostart::State::Off) if flag => true,
        Ok(autostart::State::Off) if ui.interactive() => {
            ui.prompt(Some(Prompt::Autostart));
            let answer = ui.next().await;
            ui.prompt(None);
            match answer {
                UiEvent::Answer(Answer::Choice(choice)) => choice == 0,
                UiEvent::Answer(Answer::Text(_)) | UiEvent::Ended => false,
                UiEvent::Interrupted => return Err(ExitCode::from(INTERRUPTED)),
            }
        }
        Ok(autostart::State::Off) => return Ok(Autostart::NotAsked),
    };
    if !consent {
        return Ok(Autostart::Declined);
    }
    Ok(match tokio::task::spawn_blocking(enable_autostart).await {
        Ok(Ok(linger)) => Autostart::Enabled {
            linger: match linger {
                autostart::Linger::NeedsSudo(command) => Some(command),
                _ => None,
            },
        },
        Ok(Err(error)) => Autostart::Failed(format!("{error:#}")),
        Err(error) => Autostart::Failed(error.to_string()),
    })
}

/// Linux 上命令沙箱用不了时（`host.status` 的 `commandSandbox`）给出 (状态, 装 bubblewrap 的命令)：其他设备上发起的对话里每条
/// 命令都要批准。能用、别的平台（Windows 本来就逐条批准）或读不到状态时为 None：这只是建议，不该让本来的命令失败。
pub async fn sandbox(client: &Client) -> Option<(String, String)> {
    let host = client.call("host.status", Value::Null).await.ok()?;
    let state = host["commandSandbox"].as_str().unwrap_or_default();
    if !matches!(state, "missing" | "unusable") {
        return None;
    }
    Some((state.to_owned(), bubblewrap::install_command()))
}

// ── 配对 ──────────────────────────────────────────────────────────────────

/// 看着状态时要界面做的事。
#[derive(Debug, PartialEq, Eq)]
pub enum Out {
    Note(Note),
    /// 问这台设备的验证码。
    Ask(String),
}

/// 已经告诉过用户的状态：只在变化时再说。
#[derive(Default)]
pub struct Shown {
    /// 外层 None 是还没说过；里层是登录者的名字。
    account: Option<Option<String>>,
    /// 开关与配对方式。
    switch: Option<(bool, bool)>,
    connection: Option<String>,
    /// 正等用户输入验证码的配对请求。
    pub asking: Option<String>,
    /// 用户答过的配对请求：答复在路上时到的旧状态里还有它，不再问一遍。
    pub answered: HashSet<String>,
    /// 已配对的设备；None 是还没收到第一份状态。
    devices: Option<HashSet<String>>,
    /// 起来之后新配对上的设备名。
    pub newly_paired: Vec<String>,
}

impl Shown {
    /// 登录者已经说过了。
    pub fn signed_in(name: Option<String>) -> Shown {
        Shown {
            account: Some(name),
            ..Shown::default()
        }
    }

    /// 账号状态变了：登录者换了才说。
    pub fn account(&mut self, state: &Value) -> Vec<Out> {
        let name = signed_in_name(state);
        if self.account.as_ref() == Some(&name) {
            return Vec::new();
        }
        self.account = Some(name.clone());
        vec![Out::Note(Note::Account(name))]
    }

    /// 远程控制的状态变了。
    pub fn remote(&mut self, state: &Value) -> Vec<Out> {
        let mut out = Vec::new();
        let switch = (
            state["enabled"].as_bool().unwrap_or_default(),
            state["pairing"].as_str() != Some(PAIRING_NONE),
        );
        if self.switch != Some(switch) {
            out.push(Out::Note(Note::Switch {
                enabled: switch.0,
                pairing_required: switch.1,
            }));
            self.switch = Some(switch);
        }
        let connection = state["connection"].as_str().unwrap_or_default();
        // 出错之后的重连不说：连不上时宿主隔一会儿重试一次，说了就是两行来回刷屏；连上了会说
        let retrying = connection == "connecting" && self.connection.as_deref() == Some("errored");
        if self.connection.as_deref() != Some(connection) && !retrying {
            out.push(Out::Note(Note::Connection(connection.to_owned())));
            self.connection = Some(connection.to_owned());
        }

        let devices = entries(&state["trustedDevices"], "deviceId");
        let known = self.devices.get_or_insert_with(|| {
            devices
                .iter()
                .map(|(id, _)| (*id).to_owned())
                .collect::<HashSet<_>>()
        });
        for (id, name) in &devices {
            if known.insert((*id).to_owned()) {
                out.push(Out::Note(Note::Paired((*name).to_owned())));
                self.newly_paired.push((*name).to_owned());
            }
        }

        let requests = entries(&state["pairingRequests"], "requestId");
        if let Some(asking) = &self.asking
            && !requests.iter().any(|(id, _)| id == asking)
        {
            // 在别处答了、过期了，或那台设备断开了
            out.push(Out::Note(Note::PairingEnded));
            self.asking = None;
        }
        if self.asking.is_none()
            && let Some((id, name)) = requests.iter().find(|(id, _)| !self.answered.contains(*id))
        {
            out.push(Out::Ask((*name).to_owned()));
            self.asking = Some((*id).to_owned());
        }
        out
    }
}

fn apply<U: Ui>(ui: &mut U, out: Vec<Out>) {
    for out in out {
        match out {
            // 正在问的请求结束了：先收起输入
            Out::Note(Note::PairingEnded) => {
                ui.prompt(None);
                ui.note(Note::PairingEnded);
            }
            Out::Note(note) => ui.note(note),
            Out::Ask(device) => ui.prompt(Some(Prompt::PairingCode { device })),
        }
    }
}

/// 等配对要等到什么时候。
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Until {
    /// 一直等到用户结束（`ftai pair --watch`）。
    Stopped,
    /// 在这里允许了一台，或在别处配对上一台（`ftai pair`）。
    Approved,
    /// 第一台新设备配对上（`ftai setup`）。
    FirstPaired,
    /// 带添加码的 `ftai setup`：先等桌面端自动配对（状态里的 `join`），没成就改为手动输入，等第一台新设备。
    Join,
}

pub enum Pairing {
    /// 配对上了；带添加码自动配对成功时，`credential` 是桌面端共享附加凭据的结论（`none`、`stored`、`rejected`）。
    Paired {
        credential: Option<String>,
    },
    Interrupted,
    /// 后台服务不在了。
    Lost,
}

/// 看着登录与远程控制的状态，逐个问配对请求。`shown` 是已经告诉过用户的状态。
pub async fn answer_pairing<U: Ui>(
    ui: &mut U,
    client: &Client,
    shown: &mut Shown,
    until: Until,
) -> anyhow::Result<Pairing> {
    let mut account = client.subscribe("ftaiAccount.watch", Value::Null);
    let mut remote = client.subscribe("ftaiRemoteControl.watch", Value::Null);
    let mut joining = until == Until::Join;
    // 用户在这里答应过配对请求：等自动配对时，只有这样配对上的设备才算做完。自动配对时设备会先进已配对名单，`join` 却要等
    // 桌面端共享的 Key 有了去向（最多 30 秒）才变成 `paired`，提前结束会把 Key 当成没共享
    let mut approved = false;
    loop {
        tokio::select! {
            state = account.next() => match state {
                Some(state) => apply(ui, shown.account(&state?)),
                None => return Ok(Pairing::Lost),
            },
            state = remote.next() => {
                let Some(state) = state else {
                    return Ok(Pairing::Lost);
                };
                let state = state?;
                apply(ui, shown.remote(&state));
                if joining {
                    let join = &state["join"];
                    match join["status"].as_str() {
                        Some("waiting") => {}
                        Some("paired") => {
                            return Ok(Pairing::Paired {
                                credential: join["credential"].as_str().map(str::to_owned),
                            });
                        }
                        // 没成（或宿主不认添加码，`join` 是 null）：改为手动输入配对数字
                        status => {
                            ui.note(Note::JoinFailed(status.unwrap_or("unsupported").to_owned()));
                            ui.note(Note::SetupPairWaiting);
                            joining = false;
                        }
                    }
                }
                if until != Until::Stopped && !shown.newly_paired.is_empty() && (!joining || approved) {
                    return Ok(Pairing::Paired { credential: None });
                }
            },
            event = ui.next() => match event {
                UiEvent::Interrupted => {
                    ui.prompt(None);
                    return Ok(Pairing::Interrupted);
                }
                UiEvent::Answer(Answer::Text(code)) => {
                    // 没在问的时候的回答不算：免得早先多按的回车把后来的配对请求拒掉
                    let Some(request) = shown.asking.take() else {
                        continue;
                    };
                    ui.prompt(None);
                    let code = code.trim();
                    let code = if code.is_empty() { Value::Null } else { json!(code) };
                    let answer = client
                        .call(
                            "ftaiRemoteControl.respondPairing",
                            json!({ "requestId": request, "code": code }),
                        )
                        .await?;
                    let answer = answer.as_str().unwrap_or_default().to_owned();
                    approved |= answer == "approved";
                    ui.note(Note::PairingAnswer(answer));
                    shown.answered.insert(request);
                    // 允许了就做完，不等它出现在已配对名单里：换过密钥重新配对的设备本来就在名单里，等不到「新配对」
                    if approved && until == Until::Approved {
                        return Ok(Pairing::Paired { credential: None });
                    }
                }
                // 读到输入的结尾：之后的配对请求只能在别处答
                UiEvent::Answer(Answer::Choice(_)) | UiEvent::Ended => {}
            },
        }
    }
}

/// `ftai pair`：在终端里等新设备的配对请求并确认，配对完一台就结束；`watch` 时接着等下一台，直到 Ctrl-C。
pub async fn pair<U: Ui>(ui: &mut U, client: &Client, watch: bool) -> anyhow::Result<ExitCode> {
    if let Some((state, install)) = sandbox(client).await {
        ui.note(Note::Sandbox(state, install));
    }
    ui.note(Note::PairWaiting);
    let until = if watch {
        Until::Stopped
    } else {
        Until::Approved
    };
    match answer_pairing(ui, client, &mut Shown::default(), until).await? {
        Pairing::Paired { .. } => Ok(ExitCode::SUCCESS),
        // 一直等着的用 Ctrl-C 正常结束；只配一台的这时还没配上
        Pairing::Interrupted if watch => Ok(ExitCode::SUCCESS),
        Pairing::Interrupted => Ok(ExitCode::from(INTERRUPTED)),
        Pairing::Lost => Err(CallError::Disconnected.into()),
    }
}

/// `ftai pair <验证码>`：核对这个验证码并授权对应的设备，不等待。`requests` 是此刻等确认的请求。
///
/// 只有一条请求时直接核对。不止一条时不逐条去试：每试错一次都会结束那台设备的配对、计入输错次数，还可能放行用户没打算
/// 确认的设备。所以先请用户选出是哪一台；不在终端里、问不了时什么都不做。
pub async fn pair_with_code<U: Ui>(
    ui: &mut U,
    client: &Client,
    requests: &[PairingRequest],
    code: &str,
) -> anyhow::Result<ExitCode> {
    let request = match requests {
        [] => {
            ui.note(Note::NoPairingRequest);
            return Ok(ExitCode::FAILURE);
        }
        [only] => only,
        several if !ui.interactive() => {
            ui.note(Note::PairingAmbiguous(several.len()));
            return Ok(ExitCode::FAILURE);
        }
        several => {
            ui.prompt(Some(Prompt::PairingDevice {
                devices: several.iter().map(|item| item.device.clone()).collect(),
            }));
            let picked = ui.next().await;
            ui.prompt(None);
            match picked {
                UiEvent::Interrupted => return Ok(ExitCode::from(INTERRUPTED)),
                UiEvent::Answer(Answer::Choice(index)) if index < several.len() => &several[index],
                // 没选：哪一台都不答复
                _ => return Ok(ExitCode::FAILURE),
            }
        }
    };
    ui.note(Note::PairingRequested(request.device.name.clone()));
    let answer = client
        .call(
            "ftaiRemoteControl.respondPairing",
            json!({ "requestId": request.id, "code": code }),
        )
        .await?;
    let answer = answer.as_str().unwrap_or_default();
    if answer == "approved" {
        ui.note(Note::Authorized(request.device.name.clone()));
        return Ok(ExitCode::SUCCESS);
    }
    ui.note(Note::PairingAnswer(answer.to_owned()));
    Ok(ExitCode::FAILURE)
}

/// 已配对的设备，从列表里选一台、确认后移除，直到用户结束；`once` 时移除一台就结束（`revoke` 不带编号）。只在行内界面里用。
pub async fn manage_devices<U: Ui>(ui: &mut U, client: &Client, once: bool) -> anyhow::Result<()> {
    loop {
        let state = state(client).await?;
        let devices: Vec<Device> = entries(&state["trustedDevices"], "deviceId")
            .into_iter()
            .map(|(id, name)| Device {
                id: id.to_owned(),
                name: name.to_owned(),
            })
            .collect();
        if devices.is_empty() {
            ui.note(Note::NoDevices);
            return Ok(());
        }
        ui.prompt(Some(Prompt::Device {
            devices: devices.clone(),
        }));
        let picked = match ui.next().await {
            UiEvent::Answer(Answer::Choice(index)) => devices.get(index).cloned(),
            _ => None,
        };
        let Some(device) = picked else {
            ui.prompt(None);
            return Ok(());
        };
        ui.prompt(Some(Prompt::Revoke {
            name: device.name.clone(),
        }));
        let confirmed = ui.next().await;
        ui.prompt(None);
        match confirmed {
            UiEvent::Answer(Answer::Choice(0)) => {
                client
                    .call(
                        "ftaiRemoteControl.revokeDevice",
                        json!({ "deviceId": device.id }),
                    )
                    .await?;
                ui.note(Note::Revoked { name: device.name });
                if once {
                    return Ok(());
                }
            }
            UiEvent::Interrupted => return Ok(()),
            _ => {}
        }
    }
}
