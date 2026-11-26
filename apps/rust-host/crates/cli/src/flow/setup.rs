//! 一键设置 `ftai setup`：安装脚本装完后接着运行（`exec ftai setup </dev/tty`），把服务器设置到桌面端能直接用。
//!
//! 不带添加码：
//! 1. 没登录时设备登录，主提示是把登录码填进桌面端「添加新的 Linux 服务器」，由桌面端代为确认；网址是备用。
//! 2. 如宿主扩展要求附加凭据，引导补充凭据。
//! 3. 开启远程控制，配对方式固定为要确认，直接设置开机自动运行，都不再问：用户在桌面端点了添加，就是要这台机器一直能连。
//! 4. 等配对：桌面端按主机名找到这台机器、发起配对，用户在这里输入桌面端显示的 6 位数字。第一台新设备配对上就做完。
//!
//! 带添加码（`--join`，桌面端给的命令里带着）：用户粘贴命令、在浏览器里点一次确认就够了，终端里什么都不用输入。
//! 1. 即使已登录也重新设备登录：`ftaiRemoteControl.join` 发起，宿主据此准备好与桌面端自动配对。不显示登录码，桌面端替用户
//!    打开确认页；确认页的网址以次要样式给出，桌面端的窗口被关掉、浏览器没打开时用户自己打开它。
//! 2. 开启远程控制，同不带添加码时；宿主随后与桌面端自动配对，桌面端可顺带共享附加凭据。
//! 3. 等状态里的 `join`：配对上了就做完；没成（失败、过期）时改为手动输入配对数字。等着的时候来了人工配对请求（如手机），
//!    照常请用户输入验证码，配对上了同样做完。
//! 4. 如宿主扩展要求附加凭据且桌面端未共享成功，照不带添加码时请用户粘贴。
//!
//! 任何一步按 Ctrl-C（或 SIGTERM）以 130 结束，已经做完的步骤留着，重新运行时跳过已登录（不带添加码时）与已设置的部分。

use std::process::ExitCode;

use serde_json::json;

use super::account::{Entry, ensure_account_credential, signed_in};
use super::remote::{Pairing, Shown, Until, answer_pairing, offer_autostart, sandbox, state};
use super::{
    INTERRUPTED, Note, PAIRING_REQUIRED, Step, StepState, Summary, Ui, entries, host_name,
    signed_in_name,
};
use crate::host::{CallError, Client};

pub async fn setup<U: Ui>(
    ui: &mut U,
    client: &Client,
    join: Option<&str>,
) -> anyhow::Result<ExitCode> {
    // 带添加码时附加凭据可由桌面端在配对时共享，排在最后
    ui.note(Note::Steps(match join {
        Some(_) => vec![Step::SignIn, Step::Remote, Step::Pairing, Step::Key],
        None => vec![Step::SignIn, Step::Key, Step::Remote, Step::Pairing],
    }));
    let account = match signed_in(ui, client, Entry::Setup, join).await? {
        Ok(account) => account,
        Err(code) => return Ok(code),
    };
    if join.is_none()
        && let Err(code) = ensure_account_credential(ui, client, Entry::Setup).await?
    {
        return Ok(code);
    }

    ui.note(Note::Step(Step::Remote, StepState::Active));
    client
        .call(
            "ftaiRemoteControl.turnOn",
            json!({ "pairing": PAIRING_REQUIRED }),
        )
        .await?;
    let autostart = match offer_autostart(ui, true).await {
        Ok(autostart) => autostart,
        Err(code) => return Ok(code),
    };
    ui.note(Note::Step(Step::Remote, StepState::Done(None)));
    let sandbox = sandbox(client).await;

    ui.note(Note::Step(Step::Pairing, StepState::Active));
    let (until, waiting) = match join {
        Some(_) => (
            Until::Join,
            Note::JoinWaiting {
                device: host_name(),
            },
        ),
        None => (Until::FirstPaired, Note::SetupPairWaiting),
    };
    ui.note(waiting);
    // 登录者刚说过，等配对时不再说一遍
    let mut shown = Shown::signed_in(signed_in_name(&account));
    let shared_credential = match answer_pairing(ui, client, &mut shown, until).await? {
        Pairing::Paired { credential } => credential,
        Pairing::Interrupted => {
            ui.note(Note::Step(Step::Pairing, StepState::Failed));
            return Ok(ExitCode::from(INTERRUPTED));
        }
        Pairing::Lost => {
            ui.note(Note::Step(Step::Pairing, StepState::Failed));
            return Err(CallError::Disconnected.into());
        }
    };
    ui.note(Note::Step(
        Step::Pairing,
        StepState::Done(shown.newly_paired.first().cloned()),
    ));

    if join.is_some() {
        if shared_credential.as_deref() == Some("stored") {
            ui.note(Note::Step(Step::Key, StepState::Done(None)));
        } else if let Err(code) = ensure_account_credential(ui, client, Entry::Setup).await? {
            return Ok(code);
        }
    }

    let paired = match state(client).await {
        Ok(state) => entries(&state["trustedDevices"], "deviceId")
            .into_iter()
            .map(|(_, name)| name.to_owned())
            .collect(),
        Err(_) => shown.newly_paired.clone(),
    };
    ui.note(Note::SetupDone(Summary {
        device: host_name(),
        paired,
        autostart,
        sandbox,
    }));
    Ok(ExitCode::SUCCESS)
}
