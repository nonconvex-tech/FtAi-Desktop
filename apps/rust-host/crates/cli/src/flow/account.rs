//! 登录与宿主可选附加凭据：`ftai login` 与 `ftai setup` 共用。

use std::process::ExitCode;
use std::time::Duration;

use serde_json::{Value, json};

use super::{
    Answer, Flow, INTERRUPTED, Note, Prompt, Step, StepState, Ui, UiEvent, host_name, pushed,
    signed_in_name,
};
use crate::host::{CallError, Client, Subscription};
use crate::messages::Lang;

/// 设备登录过期后再等这么久：宿主的结论可能晚一点到。
const SIGN_IN_GRACE: Duration = Duration::from_secs(5);

/// 添加码格式不对、无效、过期或已用过时宿主给的错误码（plugins/remote-control 的 `join`）。
const JOIN_CODE_INVALID: &str = "ftai-remote-control/join-code-invalid";

pub fn lang_code(lang: Lang) -> &'static str {
    match lang {
        Lang::Zh => "zh",
        Lang::En => "en",
    }
}

/// 从哪条命令进来的：决定设备登录怎么提示，以及没成功时请用户重新运行哪条命令。
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Entry {
    /// `ftai login`：在任意设备的浏览器里确认。
    Login,
    /// `ftai setup`：登录码填进桌面端「添加新的 Linux 服务器」，浏览器是备用。
    Setup,
}

impl Entry {
    /// 没成功时请用户重新运行的命令。
    pub fn command(self) -> &'static str {
        match self {
            Entry::Login => "ftai login",
            Entry::Setup => "ftai setup",
        }
    }
}

/// 已登录时说一声，没登录时走设备登录。带添加码（`join`）时即使已登录也重新登录：由 `ftaiRemoteControl.join` 发起，宿主据此
/// 准备好与桌面端自动配对。成功时给出账号状态。
pub async fn signed_in<U: Ui>(
    ui: &mut U,
    client: &Client,
    entry: Entry,
    join: Option<&str>,
) -> anyhow::Result<Flow<Value>> {
    ui.note(Note::Step(Step::SignIn, StepState::Active));
    let mut account = client.subscribe("ftaiAccount.watch", Value::Null);
    let state = pushed(&mut account).await?;
    if join.is_none()
        && let Some(name) = signed_in_name(&state)
    {
        ui.note(Note::SignedIn(name.clone()));
        // `ftai login` 时已登录：用户可能是想换账号，告诉他怎么换
        if entry == Entry::Login {
            ui.note(Note::SwitchAccount);
        }
        ui.note(Note::Step(Step::SignIn, StepState::Done(Some(name))));
        return Ok(Ok(state));
    }
    device_sign_in(ui, client, &mut account, entry, join).await
}

/// 设备登录：显示登录码（带添加码时只请用户在浏览器里确认），等用户在别的设备上确认。行内界面里登录码过期时原地换新的，
/// 用户一直看着屏幕，不必退出重跑；纯文本照旧结束，免得没人看着时一直换下去。
async fn device_sign_in<U: Ui>(
    ui: &mut U,
    client: &Client,
    account: &mut Subscription,
    entry: Entry,
    join: Option<&str>,
) -> anyhow::Result<Flow<Value>> {
    // 带添加码时由远程控制发起登录（返回值同 `startDeviceSignIn`）。添加码只传这一次，不写进日志、不存盘，原样交给宿主
    let (method, params) = match join {
        Some(code) => ("ftaiRemoteControl.join", json!({ "joinCode": code })),
        None => ("ftaiAccount.startDeviceSignIn", Value::Null),
    };
    let renew = ui.live() && join.is_none();
    loop {
        let start = match client.call(method, params.clone()).await {
            Ok(start) => start,
            Err(CallError::Remote { code, .. }) if code == JOIN_CODE_INVALID => {
                ui.note(Note::JoinCodeInvalid);
                return Ok(Err(failed(ui, ExitCode::FAILURE)));
            }
            Err(error) => return Err(error.into()),
        };
        let id = start["id"].as_str().unwrap_or_default().to_owned();
        ui.note(match join {
            Some(_) => Note::SignInBrowser {
                device: host_name(),
                complete: string(&start["verificationUriComplete"]),
            },
            None => Note::SignInCode {
                uri: string(&start["verificationUri"]),
                code: string(&start["userCode"]),
                complete: string(&start["verificationUriComplete"]),
            },
        });
        let expiry = tokio::time::sleep(
            Duration::from_secs(start["expiresIn"].as_u64().unwrap_or_default()) + SIGN_IN_GRACE,
        );
        tokio::pin!(expiry);
        let mut retrying = false;
        let phase = loop {
            let state = tokio::select! {
                event = ui.next() => {
                    if event == UiEvent::Interrupted {
                        let _ = client.call("ftaiAccount.cancelSignIn", json!({ "id": id })).await;
                        ui.note(Note::SignInCancelled);
                        return Ok(Err(failed(ui, ExitCode::from(INTERRUPTED))));
                    }
                    continue;
                }
                () = &mut expiry => break "expired".to_owned(),
                state = pushed(account) => state?,
            };
            let sign_in = &state["signIn"];
            if sign_in["id"].as_str() != Some(&id) {
                continue;
            }
            match sign_in["phase"].as_str().unwrap_or_default() {
                "succeeded" => {
                    let name = signed_in_name(&state).unwrap_or_default();
                    ui.note(Note::SignedIn(name.clone()));
                    ui.note(Note::Step(Step::SignIn, StepState::Done(Some(name))));
                    return Ok(Ok(state));
                }
                // 用户已确认，校验令牌时连不上账号服务：宿主留着令牌重试到过期为止
                "unreachable" => {
                    if !retrying {
                        ui.note(Note::SignInRetrying);
                        retrying = true;
                    }
                }
                phase @ ("cancelled" | "expired" | "failed") => break phase.to_owned(),
                _ => {}
            }
        };
        match phase.as_str() {
            "expired" if renew => {
                // 宿主那边多半也已过期；没过期的也让它停下，免得旧码还能用
                client.send("ftaiAccount.cancelSignIn", json!({ "id": id }));
                ui.note(Note::SignInRenewed);
            }
            "expired" => {
                ui.note(Note::SignInExpired(entry.command()));
                return Ok(Err(failed(ui, ExitCode::FAILURE)));
            }
            // 在浏览器里被拒绝，或别处取消了这次登录（Ctrl-C 是上面的 SignInCancelled）
            "cancelled" => {
                ui.note(Note::SignInDenied(entry.command()));
                return Ok(Err(failed(ui, ExitCode::FAILURE)));
            }
            _ => {
                ui.note(Note::SignInFailed(entry.command()));
                return Ok(Err(failed(ui, ExitCode::FAILURE)));
            }
        }
    }
}

fn string(value: &Value) -> String {
    value.as_str().unwrap_or_default().to_owned()
}

fn failed<U: Ui>(ui: &mut U, code: ExitCode) -> ExitCode {
    ui.note(Note::Step(Step::SignIn, StepState::Failed));
    code
}

/// 按宿主扩展要求校验并引导填写附加凭据。未注册凭据扩展或当前账号不需要时直接跳过。
pub async fn ensure_account_credential<U: Ui>(
    ui: &mut U,
    client: &Client,
    entry: Entry,
) -> anyhow::Result<Flow<()>> {
    let lang = lang_code(ui.lang());
    let fallback_unchecked = match ui.lang() {
        Lang::Zh => format!(
            "账号已登录，但现在无法核对凭据（服务暂时连不上）。稍后重新运行 {}",
            entry.command()
        ),
        Lang::En => format!(
            "You are signed in, but the credential cannot be checked right now (the service is unreachable). Run {} again later",
            entry.command()
        ),
    };
    // 核对要等服务端回话（最长十几秒），先把这一步标成进行中；不需要附加凭据时扩展当场答复，随即改成跳过
    ui.note(Note::Step(Step::Key, StepState::Active));
    let check = match client
        .call("ftaiAccount.checkCredential", json!({ "lang": lang }))
        .await
    {
        Ok(check) => check,
        Err(CallError::Disconnected) => return Err(CallError::Disconnected.into()),
        Err(CallError::Remote { .. }) => return Ok(Err(unchecked(ui, fallback_unchecked))),
    };
    let status = check["status"].as_str().unwrap_or("not_required");
    if status == "not_required" {
        ui.note(Note::Step(Step::Key, StepState::Skipped));
        return Ok(Ok(()));
    }
    if status == "unchecked" {
        let message = check["message"]
            .as_str()
            .map_or(fallback_unchecked, |message| {
                message.replace("{command}", entry.command())
            });
        return Ok(Err(unchecked(ui, message)));
    }
    if status == "valid" {
        ui.note(Note::Step(Step::Key, StepState::Done(None)));
        return Ok(Ok(()));
    }
    let step_label = check["stepLabel"]
        .as_str()
        .unwrap_or("Credential")
        .to_owned();
    let needed = check["neededMessage"]
        .as_str()
        .unwrap_or_default()
        .to_owned();
    let prompt_text = check["prompt"].as_str().unwrap_or(&step_label).to_owned();
    let hint = check["hint"].as_str().unwrap_or_default().to_owned();
    let skipped_msg = check["skippedMessage"]
        .as_str()
        .unwrap_or_default()
        .replace("{command}", entry.command());
    let unchecked_msg = check["uncheckedMessage"]
        .as_str()
        .unwrap_or_default()
        .replace("{command}", entry.command());

    // 不在终端里没法粘贴：只说没填、怎么补，不说「粘贴到下面」
    if !ui.interactive() {
        return Ok(Err(skipped(ui, skipped_msg, ExitCode::FAILURE)));
    }
    ui.note(Note::CredentialNeeded(needed));
    loop {
        ui.prompt(Some(Prompt::Secret {
            label: step_label.clone(),
            prompt: prompt_text.clone(),
            hint: hint.clone(),
        }));
        let value = match ui.next().await {
            UiEvent::Answer(Answer::Text(value)) => value,
            UiEvent::Answer(Answer::Choice(_)) => continue,
            UiEvent::Interrupted => {
                ui.prompt(None);
                return Ok(Err(skipped(ui, skipped_msg, ExitCode::from(INTERRUPTED))));
            }
            UiEvent::Ended => {
                ui.prompt(None);
                ui.note(Note::CredentialSkipped(skipped_msg));
                ui.note(Note::Step(Step::Key, StepState::Later));
                return Ok(Ok(()));
            }
        };
        let value = value.trim();
        if value.is_empty() {
            continue;
        }
        match client
            .call(
                "ftaiAccount.submitCredential",
                json!({ "value": value, "lang": lang }),
            )
            .await
        {
            Ok(reply) => match reply["status"].as_str() {
                Some("saved") => {
                    ui.prompt(None);
                    let msg = reply["message"].as_str().unwrap_or_default().to_owned();
                    ui.note(Note::CredentialSaved(msg));
                    ui.note(Note::Step(Step::Key, StepState::Done(None)));
                    return Ok(Ok(()));
                }
                Some("rejected") => {
                    let msg = reply["message"].as_str().unwrap_or_default().to_owned();
                    ui.note(Note::CredentialRejected(msg));
                }
                _ => {
                    ui.prompt(None);
                    return Ok(Err(unchecked(ui, unchecked_msg)));
                }
            },
            Err(CallError::Disconnected) => {
                ui.prompt(None);
                return Err(CallError::Disconnected.into());
            }
            Err(CallError::Remote { .. }) => {
                ui.prompt(None);
                return Ok(Err(unchecked(ui, unchecked_msg)));
            }
        }
    }
}

/// 宿主核对或保存凭据时答不上：账号已经登上了，只是这一步没做成。
fn unchecked<U: Ui>(ui: &mut U, message: String) -> ExitCode {
    ui.note(Note::CredentialUnchecked(message));
    ui.note(Note::Step(Step::Key, StepState::Failed));
    ExitCode::FAILURE
}

fn skipped<U: Ui>(ui: &mut U, message: String, code: ExitCode) -> ExitCode {
    ui.note(Note::CredentialSkipped(message));
    ui.note(Note::Step(Step::Key, StepState::Failed));
    code
}
