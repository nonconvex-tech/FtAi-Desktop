//! 流程对着假的后台服务跑：本机 WebSocket，按宿主协议的帧收发（crates/remote）。假宿主记着账号与远程控制的状态，调用交给
//! 测试给的处理函数改状态、给应答，两个 watch 流在状态变了时推最新的一份。界面换成脚本：按顺序给出回答，记下流程报告的事
//! 与要过的输入。场景：一键设置（带与不带添加码、自动配对没成、添加码失效、Key 由桌面端共享或没共享上）、登录码过期、
//! Ctrl-C、粘贴 Key、开启远程控制时的选择、从列表里移除设备、确认配对（带与不带验证码）。

use std::collections::VecDeque;
use std::sync::Arc;
use std::time::Duration;

use futures::{SinkExt, StreamExt};
use parking_lot::Mutex;
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::sync::{mpsc, watch};
use tokio_tungstenite::tungstenite::Message;

use super::account::{Entry, ensure_account_credential, signed_in};
use super::remote::{Out, Shown, manage_devices, pair, pair_with_code, turn_on};
use super::setup::setup;
use super::*;
use crate::host::{Client, Endpoint};

const WAIT: Duration = Duration::from_secs(5);

/// 假宿主的状态，处理函数可以改。
#[derive(Default)]
struct State {
    account: Value,
    remote: Value,
    /// 收到的调用（不含两个 watch）：(方法, 参数)。
    calls: Vec<(String, Value)>,
}

/// 调用失败时的错误码。
type Reply = Result<Value, &'static str>;
type Handler = Box<dyn FnMut(&str, &Value, &mut State) -> Reply + Send>;

struct FakeHost {
    state: Arc<Mutex<State>>,
}

impl FakeHost {
    /// 起一个假宿主并连上它。`handler` 处理两个 watch 以外的调用。
    async fn start(account: Value, remote: Value, handler: Handler) -> (FakeHost, Client) {
        let state = Arc::new(Mutex::new(State {
            account,
            remote,
            calls: Vec::new(),
        }));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}/ws", listener.local_addr().unwrap());
        // 状态每变一次加一，watch 流据此推最新的一份
        let changed = Arc::new(watch::channel(0u64).0);
        let (shared, notify) = (state.clone(), changed);
        tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            serve(stream, shared, notify, handler).await;
        });
        let client = Client::connect(&Endpoint { url, pid: 0 }).await.unwrap();
        (FakeHost { state }, client)
    }

    fn calls(&self) -> Vec<String> {
        let state = self.state.lock();
        state
            .calls
            .iter()
            .map(|(method, _)| method.clone())
            .collect()
    }

    fn params(&self, method: &str) -> Value {
        let state = self.state.lock();
        state
            .calls
            .iter()
            .find(|(called, _)| called == method)
            .map(|(_, params)| params.clone())
            .unwrap_or_else(|| panic!("{method} was not called"))
    }
}

async fn serve(
    stream: tokio::net::TcpStream,
    state: Arc<Mutex<State>>,
    changed: Arc<watch::Sender<u64>>,
    mut handler: Handler,
) {
    let socket = tokio_tungstenite::accept_async(stream).await.unwrap();
    let (mut sink, mut incoming) = socket.split();
    let (outgoing, mut queued) = mpsc::unbounded_channel::<Value>();
    tokio::spawn(async move {
        while let Some(frame) = queued.recv().await {
            if sink.send(Message::text(frame.to_string())).await.is_err() {
                return;
            }
        }
    });
    let mut streams = std::collections::HashMap::new();
    while let Some(Ok(message)) = incoming.next().await {
        let Message::Text(text) = message else {
            continue;
        };
        let frame: Value = serde_json::from_str(&text).unwrap();
        if let Some(id) = frame["cancel"].as_u64() {
            if let Some(task) = streams.remove(&id) {
                tokio::task::JoinHandle::abort(&task);
            }
            continue;
        }
        let id = frame["id"].as_u64().unwrap();
        let method = frame["method"].as_str().unwrap().to_owned();
        let field = match method.as_str() {
            "ftaiAccount.watch" => Some("account"),
            "ftaiRemoteControl.watch" => Some("remote"),
            _ => None,
        };
        if let Some(field) = field {
            let (state, outgoing, mut changed) =
                (state.clone(), outgoing.clone(), changed.subscribe());
            streams.insert(
                id,
                tokio::spawn(async move {
                    loop {
                        let item = {
                            let state = state.lock();
                            if field == "account" {
                                state.account.clone()
                            } else {
                                state.remote.clone()
                            }
                        };
                        let _ = outgoing.send(json!({ "id": id, "item": item }));
                        if changed.changed().await.is_err() {
                            return;
                        }
                    }
                }),
            );
            continue;
        }
        let reply = {
            let mut state = state.lock();
            state.calls.push((method.clone(), frame["params"].clone()));
            handler(&method, &frame["params"], &mut state)
        };
        let _ = outgoing.send(match reply {
            Ok(result) => json!({ "id": id, "result": result }),
            Err(code) => json!({ "id": id, "error": { "code": code, "message": code } }),
        });
        changed.send_modify(|version| *version += 1);
    }
}

/// 脚本化的界面：有问题挂着时按顺序给出回答；`Interrupted` 不论有没有问题都给。
struct Script {
    answers: VecDeque<UiEvent>,
    notes: Vec<Note>,
    prompts: Vec<Prompt>,
    current: Option<Prompt>,
    live: bool,
    interactive: bool,
}

impl Script {
    fn new(live: bool, answers: impl IntoIterator<Item = UiEvent>) -> Script {
        Script {
            answers: answers.into_iter().collect(),
            notes: Vec::new(),
            prompts: Vec::new(),
            current: None,
            live,
            interactive: true,
        }
    }

    /// 不在终端里：问不了。
    fn piped(mut self) -> Script {
        self.interactive = false;
        self
    }

    fn noted(&self, note: &Note) -> bool {
        self.notes.contains(note)
    }
}

impl Ui for Script {
    fn note(&mut self, note: Note) {
        self.notes.push(note);
    }

    fn prompt(&mut self, prompt: Option<Prompt>) {
        if let Some(prompt) = &prompt {
            self.prompts.push(prompt.clone());
        }
        self.current = prompt;
    }

    fn interactive(&self) -> bool {
        self.interactive
    }

    fn live(&self) -> bool {
        self.live
    }

    async fn next(&mut self) -> UiEvent {
        let ready = match self.answers.front() {
            Some(UiEvent::Interrupted) => true,
            Some(_) => self.current.is_some(),
            None => false,
        };
        if ready {
            return self.answers.pop_front().unwrap();
        }
        std::future::pending().await
    }
}

fn text(value: &str) -> UiEvent {
    UiEvent::Answer(Answer::Text(value.to_owned()))
}

fn choice(index: usize) -> UiEvent {
    UiEvent::Answer(Answer::Choice(index))
}

fn signed_out() -> Value {
    json!({ "session": null, "signIn": null })
}

fn user(internal: bool) -> Value {
    json!({ "user": { "id": "u1", "name": "张三", "email": "" }, "internal": internal })
}

fn signed_in_as(internal: bool) -> Value {
    json!({ "session": user(internal), "signIn": null })
}

fn remote_off() -> Value {
    json!({
        "enabled": false,
        "pairing": "required",
        "connection": "disabled",
        "pairingRequests": [],
        "trustedDevices": [],
        "join": null,
    })
}

/// 设备登录：第一次就确认成功；`internal` 是登录后的账号是不是内部的。
/// 带添加码时登录由 `ftaiRemoteControl.join` 发起，返回值相同，调了之后 `join` 从 `waiting` 开始。
fn sign_in_succeeds(method: &str, state: &mut State, internal: bool) -> Option<Reply> {
    if method == "ftaiRemoteControl.join" {
        state.remote["join"] = json!({ "status": "waiting", "credential": "none" });
    }
    matches!(
        method,
        "ftaiAccount.startDeviceSignIn" | "ftaiRemoteControl.join"
    )
    .then(|| {
        state.account = json!({
            "session": user(internal),
            "signIn": { "id": "s1", "phase": "succeeded" },
        });
        Ok(json!({
            "id": "s1",
            "userCode": "WDJB-MJHT",
            "verificationUri": "https://ftai.chat/device",
            "verificationUriComplete": "https://ftai.chat/device?code=WDJB-MJHT",
            "expiresIn": 600,
        }))
    })
}

/// 两个 watch 以外的调用里，各场景都一样的部分。
fn common(method: &str, state: &mut State) -> Option<Reply> {
    match method {
        "host.status" => Some(Ok(json!({ "commandSandbox": "ready" }))),
        "ftaiAccount.cancelSignIn" => Some(Ok(Value::Null)),
        "ftaiRemoteControl.respondPairing" => {
            let request = state.remote["pairingRequests"][0].clone();
            state.remote["pairingRequests"] = json!([]);
            state.remote["trustedDevices"] = json!([{
                "deviceId": "d1",
                "deviceName": request["deviceName"],
            }]);
            Some(Ok(json!("approved")))
        }
        _ => None,
    }
}

async fn timed<T>(future: impl Future<Output = T>) -> T {
    tokio::time::timeout(WAIT, future)
        .await
        .expect("the flow got stuck")
}

/// 不带添加码：登录码填进桌面端、不是内部账号跳过 Key、开启要配对、输入桌面端显示的数字后做完。
#[tokio::test]
async fn setup_signs_in_turns_on_and_pairs() {
    let (host, client) = FakeHost::start(
        signed_out(),
        remote_off(),
        Box::new(|method, params, state| {
            if let Some(reply) =
                sign_in_succeeds(method, state, false).or_else(|| common(method, state))
            {
                return reply;
            }
            match method {
                "ftaiAccount.checkCredential" => Ok(json!({ "status": "not_required" })),
                "ftaiRemoteControl.turnOn" => {
                    assert_eq!(params, &json!({ "pairing": "required" }));
                    state.remote["enabled"] = json!(true);
                    state.remote["connection"] = json!("connected");
                    state.remote["pairingRequests"] =
                        json!([{ "requestId": "r1", "deviceName": "MacBook Pro" }]);
                    Ok(Value::Null)
                }
                _ => panic!("unexpected {method}"),
            }
        }),
    )
    .await;
    let mut ui = Script::new(true, [text("123456")]);
    let code = timed(setup(&mut ui, &client, None)).await.unwrap();
    assert_eq!(code, std::process::ExitCode::SUCCESS);
    assert_eq!(
        host.params("ftaiRemoteControl.respondPairing"),
        json!({ "requestId": "r1", "code": "123456" })
    );
    assert!(matches!(&ui.notes[0], Note::Steps(steps) if steps[1] == Step::Key));
    assert!(
        ui.notes
            .iter()
            .any(|note| matches!(note, Note::SignInCode { code, .. } if code == "WDJB-MJHT"))
    );
    assert!(ui.noted(&Note::Step(Step::Key, StepState::Skipped)));
    assert!(ui.noted(&Note::SetupPairWaiting));
    assert_eq!(
        ui.prompts,
        [Prompt::PairingCode {
            device: "MacBook Pro".to_owned()
        }]
    );
    let Some(Note::SetupDone(summary)) = ui.notes.last() else {
        panic!("{:?}", ui.notes.last());
    };
    assert_eq!(summary.paired, ["MacBook Pro"]);
    assert_eq!(summary.autostart, Autostart::Unsupported);
    assert!(
        !host
            .calls()
            .contains(&"ftaiAccount.submitCredential".to_owned())
    );
}

fn needed_credential(needed: &str) -> Value {
    json!({
        "status": "needed",
        "stepLabel": "API key",
        "neededMessage": needed,
        "prompt": "API key",
        "hint": "",
        "skippedMessage": "skipped:{command}",
        "uncheckedMessage": "unchecked:{command}",
    })
}

fn secret_prompt() -> Prompt {
    Prompt::Secret {
        label: "API key".to_owned(),
        prompt: "API key".to_owned(),
        hint: String::new(),
    }
}

/// 自动配对没成：改为手动输入配对数字；附加凭据没共享上，照常请用户粘贴。
#[tokio::test]
async fn a_failed_join_falls_back_to_typing() {
    let (host, client) = FakeHost::start(
        signed_out(),
        remote_off(),
        Box::new(|method, _, state| {
            if let Some(reply) =
                sign_in_succeeds(method, state, true).or_else(|| common(method, state))
            {
                return reply;
            }
            match method {
                "ftaiRemoteControl.turnOn" => {
                    state.remote["enabled"] = json!(true);
                    state.remote["join"] = json!({ "status": "failed", "credential": "none" });
                    state.remote["pairingRequests"] =
                        json!([{ "requestId": "r1", "deviceName": "MacBook Pro" }]);
                    Ok(Value::Null)
                }
                "ftaiAccount.checkCredential" => Ok(needed_credential("missing")),
                "ftaiAccount.submitCredential" => {
                    Ok(json!({ "status": "saved", "message": "saved" }))
                }
                _ => panic!("unexpected {method}"),
            }
        }),
    )
    .await;
    let mut ui = Script::new(true, [text("654321"), text("sk-1")]);
    let code = timed(setup(&mut ui, &client, Some("J"))).await.unwrap();
    assert_eq!(code, std::process::ExitCode::SUCCESS);
    assert!(ui.noted(&Note::JoinFailed("failed".to_owned())));
    assert_eq!(
        ui.prompts,
        [
            Prompt::PairingCode {
                device: "MacBook Pro".to_owned()
            },
            secret_prompt()
        ]
    );
    assert_eq!(
        host.params("ftaiAccount.submitCredential"),
        json!({ "value": "sk-1", "lang": "en" })
    );
    assert!(ui.noted(&Note::CredentialSaved("saved".to_owned())));
}

/// 等自动配对（`join` 一直是 `waiting`，如桌面端的窗口被关掉）时来了人工配对请求：照常请用户输入验证码，配对上了同样做完；
/// 宿主仍要求附加凭据，接着请用户粘贴。
#[tokio::test]
async fn a_manual_pairing_while_joining_also_finishes() {
    let (host, client) = FakeHost::start(
        signed_out(),
        remote_off(),
        Box::new(|method, _, state| {
            if let Some(reply) =
                sign_in_succeeds(method, state, true).or_else(|| common(method, state))
            {
                return reply;
            }
            match method {
                "ftaiRemoteControl.turnOn" => {
                    state.remote["enabled"] = json!(true);
                    state.remote["pairingRequests"] =
                        json!([{ "requestId": "r1", "deviceName": "iPhone" }]);
                    Ok(Value::Null)
                }
                "ftaiAccount.checkCredential" => Ok(needed_credential("missing")),
                "ftaiAccount.submitCredential" => {
                    Ok(json!({ "status": "saved", "message": "saved" }))
                }
                _ => panic!("unexpected {method}"),
            }
        }),
    )
    .await;
    let mut ui = Script::new(true, [text("111111"), text("sk-1")]);
    let code = timed(setup(&mut ui, &client, Some("J"))).await.unwrap();
    assert_eq!(code, std::process::ExitCode::SUCCESS);
    assert_eq!(host.state.lock().remote["join"]["status"], "waiting");
    assert!(
        !ui.notes
            .iter()
            .any(|note| matches!(note, Note::JoinFailed(_)))
    );
    assert_eq!(
        ui.prompts,
        [
            Prompt::PairingCode {
                device: "iPhone".to_owned()
            },
            secret_prompt()
        ]
    );
    let Some(Note::SetupDone(summary)) = ui.notes.last() else {
        panic!("{:?}", ui.notes.last());
    };
    assert_eq!(summary.paired, ["iPhone"]);
}

/// 添加码失效：告诉用户回桌面端重新生成，以 1 结束，不开远程控制。
#[tokio::test]
async fn an_invalid_join_code_stops_setup() {
    let (host, client) = FakeHost::start(
        signed_out(),
        remote_off(),
        Box::new(|method, _, _| match method {
            "ftaiRemoteControl.join" => Err("ftai-remote-control/join-code-invalid"),
            _ => panic!("unexpected {method}"),
        }),
    )
    .await;
    let mut ui = Script::new(true, []);
    let code = timed(setup(&mut ui, &client, Some("J"))).await.unwrap();
    assert_eq!(code, std::process::ExitCode::FAILURE);
    assert!(ui.noted(&Note::JoinCodeInvalid));
    assert!(ui.noted(&Note::Step(Step::SignIn, StepState::Failed)));
    assert_eq!(host.calls(), ["ftaiRemoteControl.join"]);
}

/// 登录码过期：行内界面原地换一个新的；纯文本照旧结束，请用户重跑。
#[tokio::test]
async fn an_expired_code_is_renewed_only_in_the_live_ui() {
    for live in [true, false] {
        let (host, client) = FakeHost::start(
            signed_out(),
            remote_off(),
            Box::new(|method, _, state| {
                if let Some(reply) = common(method, state) {
                    return reply;
                }
                assert_eq!(method, "ftaiAccount.startDeviceSignIn");
                let id = if state
                    .calls
                    .iter()
                    .filter(|(called, _)| called == method)
                    .count()
                    == 1
                {
                    state.account["signIn"] = json!({ "id": "s1", "phase": "expired" });
                    "s1"
                } else {
                    state.account = json!({
                        "session": user(false),
                        "signIn": { "id": "s2", "phase": "succeeded" },
                    });
                    "s2"
                };
                Ok(json!({ "id": id, "userCode": id, "expiresIn": 600 }))
            }),
        )
        .await;
        let mut ui = Script::new(live, []);
        let result = timed(signed_in(&mut ui, &client, Entry::Login, None))
            .await
            .unwrap();
        if live {
            assert!(result.is_ok());
            assert!(ui.noted(&Note::SignInRenewed));
            assert!(
                host.calls()
                    .contains(&"ftaiAccount.cancelSignIn".to_owned())
            );
        } else {
            assert_eq!(result.unwrap_err(), std::process::ExitCode::FAILURE);
            assert!(ui.noted(&Note::SignInExpired("ftai login")));
        }
    }
}

/// 等确认时按 Ctrl-C：取消这次登录，以 130 结束。
#[tokio::test]
async fn interrupting_the_sign_in_cancels_it() {
    let (host, client) = FakeHost::start(
        signed_out(),
        remote_off(),
        Box::new(|method, _, state| {
            if let Some(reply) = common(method, state) {
                return reply;
            }
            Ok(json!({ "id": "s1", "userCode": "C", "expiresIn": 600 }))
        }),
    )
    .await;
    let mut ui = Script::new(true, [UiEvent::Interrupted]);
    let result = timed(signed_in(&mut ui, &client, Entry::Setup, None))
        .await
        .unwrap();
    assert_eq!(
        result.unwrap_err(),
        std::process::ExitCode::from(INTERRUPTED)
    );
    assert_eq!(
        host.params("ftaiAccount.cancelSignIn"),
        json!({ "id": "s1" })
    );
    assert!(ui.noted(&Note::SignInCancelled));
}

/// 粘贴的凭据没通过校验时说原因、再要一次；通过了存下。
#[tokio::test]
async fn a_rejected_key_is_asked_again() {
    let (_host, client) = FakeHost::start(
        signed_in_as(true),
        remote_off(),
        Box::new(|method, params, _| match method {
            "ftaiAccount.checkCredential" => Ok(needed_credential("invalid")),
            "ftaiAccount.submitCredential" if params["value"] == "bad" => {
                Ok(json!({ "status": "rejected", "message": "bad key" }))
            }
            "ftaiAccount.submitCredential" => Ok(json!({ "status": "saved", "message": "saved" })),
            _ => panic!("unexpected {method}"),
        }),
    )
    .await;
    let mut ui = Script::new(true, [text("bad"), text("  "), text("good")]);
    let result = timed(ensure_account_credential(&mut ui, &client, Entry::Login))
        .await
        .unwrap();
    assert!(result.is_ok());
    assert!(ui.noted(&Note::CredentialNeeded("invalid".to_owned())));
    assert!(ui.noted(&Note::CredentialRejected("bad key".to_owned())));
    assert_eq!(ui.prompts.len(), 3);
    assert!(ui.noted(&Note::CredentialSaved("saved".to_owned())));
}

/// 粘贴凭据时按 Esc（读到结尾）是跳过：说明下次怎么补，流程照常往下走。
#[tokio::test]
async fn skipping_the_key_goes_on() {
    let (_host, client) = FakeHost::start(
        signed_in_as(true),
        remote_off(),
        Box::new(|method, _, _| match method {
            "ftaiAccount.checkCredential" => Ok(needed_credential("missing")),
            _ => panic!("unexpected {method}"),
        }),
    )
    .await;
    let mut ui = Script::new(true, [UiEvent::Ended]);
    let result = timed(ensure_account_credential(&mut ui, &client, Entry::Setup))
        .await
        .unwrap();
    assert!(result.is_ok());
    assert!(ui.noted(&Note::CredentialSkipped("skipped:ftai setup".to_owned())));
    assert!(ui.noted(&Note::Step(Step::Key, StepState::Later)));
}

/// 不在终端里没法粘贴：只说没填、怎么补（不说「粘贴到下面」），以 1 结束。
#[tokio::test]
async fn a_missing_key_without_a_terminal_fails() {
    let (_host, client) = FakeHost::start(
        signed_in_as(true),
        remote_off(),
        Box::new(|method, _, _| match method {
            "ftaiAccount.checkCredential" => Ok(needed_credential("missing")),
            _ => panic!("unexpected {method}"),
        }),
    )
    .await;
    let mut ui = Script::new(false, []).piped();
    let result = timed(ensure_account_credential(&mut ui, &client, Entry::Login))
        .await
        .unwrap();
    assert_eq!(result.unwrap_err(), std::process::ExitCode::FAILURE);
    assert!(ui.noted(&Note::CredentialSkipped("skipped:ftai login".to_owned())));
    assert!(
        !ui.notes
            .iter()
            .any(|note| matches!(note, Note::CredentialNeeded(_)))
    );
}

/// 宿主核对不了凭据（连不上服务）：说账号已登上、稍后重试，不当成凭据有问题，也不抛出原始错误。
#[tokio::test]
async fn an_uncheckable_key_says_the_account_is_signed_in() {
    let (_host, client) = FakeHost::start(
        signed_in_as(true),
        remote_off(),
        Box::new(|method, _, _| match method {
            "ftaiAccount.checkCredential" => Err("ftai-account/unreachable"),
            _ => panic!("unexpected {method}"),
        }),
    )
    .await;
    let mut ui = Script::new(true, []);
    let result = timed(ensure_account_credential(&mut ui, &client, Entry::Login))
        .await
        .unwrap();
    assert_eq!(result.unwrap_err(), std::process::ExitCode::FAILURE);
    assert!(
        ui.notes.iter().any(
            |note| matches!(note, Note::CredentialUnchecked(msg) if msg.contains("ftai login"))
        )
    );
    assert!(ui.noted(&Note::Step(Step::Key, StepState::Failed)));
}

/// 扩展说核对不了（连不上服务）：用扩展给的说明，替换重跑命令，这一步标成失败。
#[tokio::test]
async fn an_extension_can_say_the_credential_is_unchecked() {
    let (_host, client) = FakeHost::start(
        signed_in_as(true),
        remote_off(),
        Box::new(|method, _, _| match method {
            "ftaiAccount.checkCredential" => Ok(json!({
                "status": "unchecked",
                "message": "key unchecked: {command}",
            })),
            _ => panic!("unexpected {method}"),
        }),
    )
    .await;
    let mut ui = Script::new(true, []);
    let result = timed(ensure_account_credential(&mut ui, &client, Entry::Login))
        .await
        .unwrap();
    assert_eq!(result.unwrap_err(), std::process::ExitCode::FAILURE);
    assert!(ui.noted(&Note::CredentialUnchecked(
        "key unchecked: ftai login".into()
    )));
    assert!(ui.noted(&Note::Step(Step::Key, StepState::Failed)));
}

/// `ftai login` 时已经登录着：说是谁，并说怎么换账号；`ftai setup` 不说。
#[tokio::test]
async fn signing_in_again_says_how_to_switch_accounts() {
    for (entry, switch) in [(Entry::Login, true), (Entry::Setup, false)] {
        let (_host, client) = FakeHost::start(
            signed_in_as(false),
            remote_off(),
            Box::new(|method, _, _| panic!("unexpected {method}")),
        )
        .await;
        let mut ui = Script::new(true, []);
        let result = timed(signed_in(&mut ui, &client, entry, None))
            .await
            .unwrap();
        assert!(result.is_ok());
        assert!(ui.noted(&Note::SignedIn("张三".to_owned())));
        assert_eq!(ui.noted(&Note::SwitchAccount), switch);
    }
}

/// 开启时选了不要配对确认：按选的开；默认选中上次的方式。
#[tokio::test]
async fn turning_on_asks_for_the_pairing_mode() {
    let (host, client) = FakeHost::start(
        signed_in_as(false),
        json!({ "enabled": false, "pairing": "none" }),
        Box::new(|method, _, state| {
            if let Some(reply) = common(method, state) {
                return reply;
            }
            assert_eq!(method, "ftaiRemoteControl.turnOn");
            state.remote["connection"] = json!("connected");
            Ok(Value::Null)
        }),
    )
    .await;
    let mut ui = Script::new(true, [choice(1)]);
    let code = timed(turn_on(&mut ui, &client, None, false)).await.unwrap();
    assert_eq!(code, std::process::ExitCode::SUCCESS);
    assert_eq!(ui.prompts, [Prompt::Pairing { required: false }]);
    assert_eq!(
        host.params("ftaiRemoteControl.turnOn"),
        json!({ "pairing": "none" })
    );
    assert!(ui.noted(&Note::TurnedOn {
        pairing_required: false
    }));
    assert!(ui.noted(&Note::Autostart(Autostart::Unsupported)));
    // 连上了：不另说连接
    assert!(
        !ui.notes
            .iter()
            .any(|note| matches!(note, Note::NotConnectedYet(_)))
    );
}

/// 开启后连不上：照实说此刻的连接状态，不只说「已开启」。
#[tokio::test]
async fn turning_on_says_when_it_cannot_connect() {
    let (_host, client) = FakeHost::start(
        signed_in_as(false),
        remote_off(),
        Box::new(|method, _, state| {
            if let Some(reply) = common(method, state) {
                return reply;
            }
            state.remote["enabled"] = json!(true);
            state.remote["connection"] = json!("errored");
            Ok(Value::Null)
        }),
    )
    .await;
    let mut ui = Script::new(true, []);
    let code = timed(turn_on(&mut ui, &client, Some(PAIRING_REQUIRED), false))
        .await
        .unwrap();
    assert_eq!(code, std::process::ExitCode::SUCCESS);
    assert!(ui.noted(&Note::NotConnectedYet("errored".to_owned())));
}

/// 从列表里选第二台、确认后移除；列表刷新后按 Esc 结束。取消确认时不移除。
#[tokio::test]
async fn a_device_is_picked_and_revoked() {
    let devices = json!([
        { "deviceId": "d1", "deviceName": "MacBook Pro" },
        { "deviceId": "d2", "deviceName": "iPhone" },
    ]);
    let (host, client) = FakeHost::start(
        signed_in_as(false),
        json!({ "trustedDevices": devices }),
        Box::new(|method, params, state| {
            assert_eq!(method, "ftaiRemoteControl.revokeDevice");
            let id = params["deviceId"].clone();
            let kept: Vec<Value> = state.remote["trustedDevices"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|device| device["deviceId"] != id)
                .cloned()
                .collect();
            state.remote["trustedDevices"] = json!(kept);
            Ok(Value::Null)
        }),
    )
    .await;
    let mut ui = Script::new(
        true,
        [choice(0), choice(1), choice(1), choice(0), UiEvent::Ended],
    );
    timed(manage_devices(&mut ui, &client, false))
        .await
        .unwrap();
    assert_eq!(host.calls(), ["ftaiRemoteControl.revokeDevice"]);
    assert_eq!(
        host.params("ftaiRemoteControl.revokeDevice"),
        json!({ "deviceId": "d2" })
    );
    assert!(ui.noted(&Note::Revoked {
        name: "iPhone".to_owned()
    }));
    assert_eq!(
        ui.prompts.last(),
        Some(&Prompt::Device {
            devices: vec![Device {
                id: "d1".to_owned(),
                name: "MacBook Pro".to_owned()
            }]
        })
    );
}

// ── 确认配对 ──────────────────────────────────────────────────────────────

/// 开着远程控制、有这些设备在请求配对：(请求, 设备, 名字)。
fn asking(requests: &[(&str, &str, &str)]) -> Value {
    let mut state = remote("connected", &[], &[]);
    state["pairingRequests"] = requests
        .iter()
        .map(|(id, device, name)| {
            json!({ "requestId": id, "deviceId": device, "deviceName": name, "expiresAt": 120_000 })
        })
        .collect();
    state
}

/// 按 `answer` 答复配对的假宿主：答过的请求从状态里去掉，允许的设备进名单（已经在名单里的不重复加）。
async fn pairing_host(state: Value, answer: &'static str) -> (FakeHost, Client) {
    let handler: Handler = Box::new(move |method, params, state| match method {
        "host.status" => Ok(json!({ "commandSandbox": "ready" })),
        "ftaiRemoteControl.respondPairing" => {
            let requests = state.remote["pairingRequests"].as_array_mut().unwrap();
            let index = requests
                .iter()
                .position(|item| item["requestId"] == params["requestId"])
                .expect("an unknown request was answered");
            let request = requests.remove(index);
            let devices = state.remote["trustedDevices"].as_array_mut().unwrap();
            if answer == "approved"
                && !devices
                    .iter()
                    .any(|item| item["deviceId"] == request["deviceId"])
            {
                devices.push(request);
            }
            Ok(json!(answer))
        }
        _ => panic!("unexpected {method}"),
    });
    FakeHost::start(signed_in_as(false), state, handler).await
}

async fn requests_of(client: &Client) -> Vec<PairingRequest> {
    pairing_requests(&super::remote::state(client).await.unwrap(), 0)
}

/// 只有一条请求：不问、不要终端，直接核对，按结论决定退出码。
#[tokio::test]
async fn a_code_answers_the_only_request_and_finishes() {
    for (answer, exit, note) in [
        (
            "approved",
            std::process::ExitCode::SUCCESS,
            Note::Authorized("张三的 MacBook".to_owned()),
        ),
        (
            "mismatch",
            std::process::ExitCode::FAILURE,
            Note::PairingAnswer("mismatch".to_owned()),
        ),
        (
            "locked",
            std::process::ExitCode::FAILURE,
            Note::PairingAnswer("locked".to_owned()),
        ),
    ] {
        let (host, client) = pairing_host(asking(&[("r1", "d1", "张三的 MacBook")]), answer).await;
        let requests = requests_of(&client).await;
        let mut ui = Script::new(false, []).piped();
        let code = timed(pair_with_code(&mut ui, &client, &requests, "836587"))
            .await
            .unwrap();
        assert_eq!(code, exit, "{answer}");
        assert_eq!(ui.prompts, []);
        assert_eq!(
            host.params("ftaiRemoteControl.respondPairing"),
            json!({ "requestId": "r1", "code": "836587" })
        );
        assert_eq!(
            ui.notes,
            [Note::PairingRequested("张三的 MacBook".to_owned()), note]
        );
    }
}

/// 没有等确认的请求：什么也不答复，说明怎么办。
#[tokio::test]
async fn a_code_without_a_request_says_so() {
    let (host, client) = pairing_host(asking(&[]), "approved").await;
    let mut ui = Script::new(true, []);
    let code = timed(pair_with_code(&mut ui, &client, &[], "836587"))
        .await
        .unwrap();
    assert_eq!(code, std::process::ExitCode::FAILURE);
    assert_eq!(ui.notes, [Note::NoPairingRequest]);
    assert_eq!(host.calls(), Vec::<String>::new());
}

/// 不止一条请求：只答复用户选中的那一台；没选、问不了时哪一台都不答复。
#[tokio::test]
async fn a_code_with_several_requests_needs_the_device_chosen() {
    let both = [("r1", "d1", "设备甲"), ("r2", "d2", "设备乙")];
    let (host, client) = pairing_host(asking(&both), "approved").await;
    let requests = requests_of(&client).await;

    let mut piped = Script::new(false, []).piped();
    let code = timed(pair_with_code(&mut piped, &client, &requests, "836587"))
        .await
        .unwrap();
    assert_eq!(code, std::process::ExitCode::FAILURE);
    assert_eq!(piped.notes, [Note::PairingAmbiguous(2)]);

    for (event, exit) in [
        (UiEvent::Ended, std::process::ExitCode::FAILURE),
        (
            UiEvent::Interrupted,
            std::process::ExitCode::from(INTERRUPTED),
        ),
    ] {
        let mut ui = Script::new(true, [event]);
        let code = timed(pair_with_code(&mut ui, &client, &requests, "836587"))
            .await
            .unwrap();
        assert_eq!(code, exit);
        assert_eq!(ui.notes, []);
    }
    assert_eq!(host.calls(), Vec::<String>::new());

    let mut ui = Script::new(true, [choice(1)]);
    let code = timed(pair_with_code(&mut ui, &client, &requests, "836587"))
        .await
        .unwrap();
    assert_eq!(code, std::process::ExitCode::SUCCESS);
    assert!(matches!(
        ui.prompts.as_slice(),
        [Prompt::PairingDevice { devices }] if devices.len() == 2
    ));
    assert_eq!(host.calls(), ["ftaiRemoteControl.respondPairing"]);
    assert_eq!(
        host.params("ftaiRemoteControl.respondPairing"),
        json!({ "requestId": "r2", "code": "836587" })
    );
    assert!(ui.noted(&Note::Authorized("设备乙".to_owned())));
}

/// 不带验证码：允许一台就结束，换过密钥、本来就在名单里的设备也算；`watch` 时接着问下一台，直到 Ctrl-C。
#[tokio::test]
async fn waiting_ends_after_one_device_unless_watching() {
    let mut state = asking(&[("r1", "d1", "设备甲"), ("r2", "d2", "设备乙")]);
    state["trustedDevices"] = json!([{ "deviceId": "d1", "deviceName": "设备甲" }]);

    let (host, client) = pairing_host(state.clone(), "approved").await;
    let mut ui = Script::new(true, [text("123456")]);
    let code = timed(pair(&mut ui, &client, false)).await.unwrap();
    assert_eq!(code, std::process::ExitCode::SUCCESS);
    assert_eq!(
        host.params("ftaiRemoteControl.respondPairing")["requestId"],
        "r1"
    );
    assert_eq!(host.state.lock().calls.len(), 2);

    let (host, client) = pairing_host(state, "approved").await;
    let mut ui = Script::new(true, [text("123456"), text("654321"), UiEvent::Interrupted]);
    let code = timed(pair(&mut ui, &client, true)).await.unwrap();
    assert_eq!(code, std::process::ExitCode::SUCCESS);
    let answered = host.calls();
    let answered = answered
        .iter()
        .filter(|method| *method == "ftaiRemoteControl.respondPairing");
    assert_eq!(answered.count(), 2);
}

/// 状态里的请求按到达顺序读出，没有名字的用设备编号称呼；剩余秒数不足一秒算一秒，过期是 0。过期的不读出来：刚过期、宿主还
/// 没去掉的那条不会让 `ftai pair <验证码>` 去问是哪台设备。
#[test]
fn pairing_requests_are_read_from_the_state() {
    let mut state = asking(&[("r1", "d1", "设备甲"), ("r2", "d2", "")]);
    let requests = pairing_requests(&state, 0);
    let names: Vec<_> = requests
        .iter()
        .map(|request| (request.id.as_str(), request.device.name.as_str()))
        .collect();
    assert_eq!(names, [("r1", "设备甲"), ("r2", "d2")]);
    assert_eq!(requests[0].seconds_left(0), 120);
    assert_eq!(requests[0].seconds_left(119_001), 1);
    assert_eq!(requests[0].seconds_left(120_000), 0);
    assert_eq!(requests[0].seconds_left(130_000), 0);
    assert_eq!(pairing_requests(&Value::Null, 0), []);

    state["pairingRequests"][0]["expiresAt"] = json!(5_000);
    let left = pairing_requests(&state, 5_000);
    assert_eq!(left.len(), 1);
    assert_eq!(left[0].id, "r2");
    assert_eq!(pairing_requests(&state, 120_000), []);
}

// ── 看着状态时说什么 ──────────────────────────────────────────────────────

fn remote(connection: &str, requests: &[(&str, &str)], devices: &[(&str, &str)]) -> Value {
    json!({
        "enabled": true,
        "pairing": "required",
        "connection": connection,
        "pairingRequests": requests.iter().map(|(id, name)| json!({ "requestId": id, "deviceName": name })).collect::<Vec<_>>(),
        "trustedDevices": devices.iter().map(|(id, name)| json!({ "deviceId": id, "deviceName": name })).collect::<Vec<_>>(),
    })
}

fn connection(status: &str) -> Vec<Out> {
    vec![Out::Note(Note::Connection(status.to_owned()))]
}

/// 开关与连接状态只在变化时说；出错之后的重连不说，连上了再说。
#[test]
fn switch_and_connection_changes_are_said_once() {
    let mut shown = Shown::default();
    assert_eq!(
        shown.remote(&remote("connecting", &[], &[])),
        [
            Out::Note(Note::Switch {
                enabled: true,
                pairing_required: true
            }),
            Out::Note(Note::Connection("connecting".to_owned()))
        ]
    );
    assert_eq!(shown.remote(&remote("connecting", &[], &[])), []);
    assert_eq!(
        shown.remote(&remote("errored", &[], &[])),
        connection("errored")
    );
    assert_eq!(shown.remote(&remote("connecting", &[], &[])), []);
    assert_eq!(shown.remote(&remote("errored", &[], &[])), []);
    assert_eq!(shown.remote(&remote("connecting", &[], &[])), []);
    assert_eq!(
        shown.remote(&remote("connected", &[], &[])),
        connection("connected")
    );
    let mut open = remote("connected", &[], &[]);
    open["pairing"] = json!("none");
    assert_eq!(
        shown.remote(&open),
        [Out::Note(Note::Switch {
            enabled: true,
            pairing_required: false
        })]
    );
}

/// 起来时已经配对的设备不说，之后新配对的说一次。
#[test]
fn newly_paired_devices_are_said() {
    let mut shown = Shown::default();
    shown.remote(&remote("connected", &[], &[("d1", "旧设备")]));
    let both = remote("connected", &[], &[("d1", "旧设备"), ("d2", "新设备")]);
    assert_eq!(
        shown.remote(&both),
        [Out::Note(Note::Paired("新设备".to_owned()))]
    );
    assert_eq!(shown.remote(&both), []);
    assert_eq!(shown.newly_paired, ["新设备"]);
}

/// 一次问一个；答过的在旧状态里再出现也不再问；在别处结束的告诉用户，再问下一个。
#[test]
fn pairing_requests_are_asked_one_at_a_time() {
    let mut shown = Shown::default();
    shown.remote(&remote("connected", &[], &[]));
    let both = remote("connected", &[("r1", "设备甲"), ("r2", "设备乙")], &[]);
    assert_eq!(shown.remote(&both), [Out::Ask("设备甲".to_owned())]);
    assert_eq!(shown.asking.as_deref(), Some("r1"));
    assert_eq!(shown.remote(&both), []);

    // 用户答了 r1：答复在路上时到的旧状态里还有它，接着问的是 r2
    shown.answered.insert(shown.asking.take().unwrap());
    assert_eq!(shown.remote(&both), [Out::Ask("设备乙".to_owned())]);

    // r2 在别处结束了
    assert_eq!(
        shown.remote(&remote("connected", &[], &[])),
        [Out::Note(Note::PairingEnded)]
    );
    assert_eq!(shown.asking, None);
}

/// 登录者变了才说；没登录时是 None。
#[test]
fn the_account_is_said_when_it_changes() {
    let mut shown = Shown::default();
    let signed_in = json!({ "session": { "user": { "id": "u1", "name": "张三", "email": "" } } });
    assert_eq!(
        shown.account(&signed_out()),
        [Out::Note(Note::Account(None))]
    );
    assert_eq!(shown.account(&signed_out()), []);
    assert_eq!(
        shown.account(&signed_in),
        [Out::Note(Note::Account(Some("张三".to_owned())))]
    );
    assert_eq!(shown.account(&signed_in), []);
}

/// 名字为空时用邮箱，再用 id；没有会话时是未登录。
#[test]
fn the_signed_in_name_falls_back() {
    let state = |user: Value| json!({ "session": { "user": user } });
    assert_eq!(
        signed_in_name(&state(
            json!({ "id": "u1", "name": "张三", "email": "a@b" })
        ))
        .as_deref(),
        Some("张三")
    );
    assert_eq!(
        signed_in_name(&state(json!({ "id": "u1", "name": "", "email": "a@b" }))).as_deref(),
        Some("a@b")
    );
    assert_eq!(
        signed_in_name(&state(json!({ "id": "u1", "name": "", "email": "" }))).as_deref(),
        Some("u1")
    );
    assert_eq!(signed_in_name(&json!({ "session": null })), None);
}
