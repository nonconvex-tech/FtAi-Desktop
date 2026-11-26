//! 纯文本的界面：不在终端里、`TERM=dumb` 或终端太窄时用，逐行写出，问题与回答在同一行。脚本与 systemd 看到的输出就是它。
//! 结论写 stdout，失败与要用户处理的写 stderr；结论行首带口气的符号（✓ ! ✗，见 style.rs），与写到哪一路无关。

use std::io::Write;

use tokio::sync::watch;

use crate::flow::{Answer, Note, Prompt, Ui, UiEvent};
use crate::input::{Hidden, Input};
use crate::messages::Text;
use crate::style::Tone;

pub struct Plain {
    text: Text,
    input: Input,
    interruption: watch::Receiver<bool>,
    prompt: Option<Prompt>,
    /// 问题已写出、还没等到回答：这时写别的行先换行，写完再问一遍。
    asking: bool,
    /// 粘贴 Key 时关掉回显，收起时恢复。
    hidden: Option<Hidden>,
    /// 读到输入的结尾后报过一次 [`UiEvent::Ended`]。
    ended: bool,
}

impl Plain {
    pub fn new(text: Text, interruption: watch::Receiver<bool>) -> Plain {
        Plain {
            text,
            input: Input::new(),
            interruption,
            prompt: None,
            asking: false,
            hidden: None,
            ended: false,
        }
    }

    fn question(&self) -> Option<String> {
        let text = self.text;
        Some(match self.prompt.as_ref()? {
            Prompt::Secret { prompt, .. } => text.secret_prompt(prompt),
            Prompt::PairingCode { device } => text.pairing_prompt(device),
            Prompt::Pairing { required } => text.pairing_question(*required),
            Prompt::Autostart => text.autostart_question(),
            Prompt::Takeover {
                executable,
                version,
            } => format!(
                "{} [Y/n] ",
                text.takeover_question(executable, version.as_deref())
            ),
            // 列表与语言只在行内界面里问
            Prompt::Language { .. } | Prompt::Device { .. } | Prompt::Revoke { .. } => {
                return None;
            }
        })
    }

    fn ask(&mut self) {
        if let Some(question) = self.question() {
            let mut stdout = std::io::stdout().lock();
            if write!(stdout, "{question}")
                .and_then(|()| stdout.flush())
                .is_err()
            {
                std::process::exit(1);
            }
            self.asking = true;
        }
    }

    /// 问题写出后没等到回答就要写别的：先换行。
    fn break_line(&mut self) {
        if self.asking {
            say!();
            self.asking = false;
        }
    }

    /// 读到的一行在当前问题下的回答；认不出时为 None（再问一遍）。
    fn answer(&self, line: String) -> Option<Answer> {
        let choice = |yes: bool| Answer::Choice(if yes { 0 } else { 1 });
        match self.prompt.as_ref()? {
            Prompt::Secret { .. } | Prompt::PairingCode { .. } => Some(Answer::Text(line)),
            Prompt::Pairing { required } => yes_no(&line, *required).map(choice),
            Prompt::Autostart | Prompt::Takeover { .. } => yes_no(&line, true).map(choice),
            Prompt::Language { .. } | Prompt::Device { .. } | Prompt::Revoke { .. } => None,
        }
    }

    /// 读到的一行在当前问题下交不得时的提醒（随后再问一遍）：验证码不是 6 位数字（空行是拒绝，照常交）。
    fn reminder(&self, line: &str) -> Option<String> {
        match self.prompt.as_ref()? {
            Prompt::PairingCode { .. } if !pairing_code(line) => {
                Some(self.text.pairing_code_invalid())
            }
            _ => None,
        }
    }
}

/// 一行能不能作验证码交上去：6 位数字，或空着（拒绝）。半截的码交上去就是答错，这次配对随之结束。
fn pairing_code(line: &str) -> bool {
    let code = line.trim();
    code.is_empty() || (code.len() == 6 && code.bytes().all(|byte| byte.is_ascii_digit()))
}

/// 是非题的回答：空行取默认，y、yes、是为是，n、no、否为否；认不出时为 None。
pub fn yes_no(answer: &str, default: bool) -> Option<bool> {
    match answer.trim().to_lowercase().as_str() {
        "" => Some(default),
        "y" | "yes" | "是" => Some(true),
        "n" | "no" | "否" => Some(false),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 空行取默认；认不出的回答为 None，要再问。
    #[test]
    fn yes_no_answers_are_read() {
        assert_eq!(yes_no("", true), Some(true));
        assert_eq!(yes_no("", false), Some(false));
        assert_eq!(yes_no(" N ", true), Some(false));
        assert_eq!(yes_no(" Y ", false), Some(true));
        assert_eq!(yes_no("是", false), Some(true));
        assert_eq!(yes_no("否", true), Some(false));
        assert_eq!(yes_no("ok", true), None);
    }

    /// 验证码只收 6 位数字或空行（拒绝），前后的空白不算。
    #[test]
    fn pairing_codes_are_checked() {
        assert!(pairing_code(""));
        assert!(pairing_code("  "));
        assert!(pairing_code("123456"));
        assert!(pairing_code(" 123456 "));
        assert!(!pairing_code("12345"));
        assert!(!pairing_code("1234567"));
        assert!(!pairing_code("12a456"));
        assert!(!pairing_code("１２３４５６"));
    }
}

impl Ui for Plain {
    fn lang(&self) -> crate::messages::Lang {
        self.text.lang()
    }

    fn note(&mut self, note: Note) {
        let text = self.text;
        let tone = Tone::of(&note);
        let (line, error) = match note {
            // 步骤只给行内界面画清单
            Note::Steps(_) | Note::Step(..) | Note::SignInRenewed | Note::Aborted => return,
            Note::SwitchAccount => (text.switch_account(), false),
            Note::NotConnectedYet(status) => (text.not_connected_yet(&status), true),
            Note::SignedIn(name) | Note::Account(Some(name)) => (text.signed_in(&name), false),
            Note::Account(None) => (text.waiting_for_sign_in(), false),
            Note::SignInCode {
                uri,
                code,
                complete,
            } => (text.device_sign_in(&uri, &code, &complete), false),
            Note::SignInBrowser { device, complete } => {
                (text.join_sign_in(&device, &complete), false)
            }
            Note::TakeoverDeclined => (text.takeover_declined(), true),
            Note::SignInRetrying => (text.sign_in_retrying(), true),
            Note::SignInCancelled => (text.sign_in_cancelled(), true),
            Note::SignInDenied(again) => (text.sign_in_denied(again), true),
            Note::SignInExpired(again) => (text.sign_in_expired(again), true),
            Note::SignInFailed(again) => (text.sign_in_failed(again), true),
            Note::JoinCodeInvalid => (text.join_code_invalid(), true),
            Note::CredentialNeeded(message) => (message, false),
            Note::CredentialSaved(message) => (text.style().good(&message), false),
            Note::CredentialRejected(message) => (text.style().bad(&message), true),
            Note::CredentialSkipped(message) => (text.style().warn(&message), true),
            Note::CredentialUnchecked(message) => (text.style().warn(&message), true),
            Note::TurnedOn { pairing_required } => (text.turned_on(pairing_required), false),
            Note::Autostart(outcome) => (text.autostart_outcome(&outcome), false),
            Note::Sandbox(state, install) => match text.sandbox_advice(&state, &install) {
                Some(advice) => (format!("\n{advice}"), false),
                None => return,
            },
            Note::Switch {
                enabled,
                pairing_required,
            } => (
                text.remote_control(&text.switch(enabled, pairing_required)),
                false,
            ),
            Note::Connection(status) => (text.connection(&status), false),
            Note::Paired(device) => (text.paired(&device), false),
            Note::PairingEnded => (text.pairing_ended(), false),
            Note::PairingAnswer(answer) => (text.pairing_answer(&answer), false),
            Note::PairWaiting => (text.pair_waiting(), false),
            Note::SetupPairWaiting => (format!("\n{}", text.setup_pair_waiting()), false),
            Note::JoinWaiting { device } => (format!("\n{}", text.join_waiting(&device)), false),
            Note::JoinFailed(status) => (text.join_failed(&status), true),
            Note::NoDevices => (text.no_devices(), false),
            Note::Revoked { name } => (text.revoked(&name), false),
            Note::SetupDone(summary) => {
                let mut lines = vec![text.autostart_outcome(&summary.autostart)];
                if let Some((state, install)) = &summary.sandbox
                    && let Some(advice) = text.sandbox_advice(state, install)
                {
                    lines.push(format!("\n{advice}\n"));
                }
                lines.push(text.setup_done());
                (lines.join("\n"), false)
            }
            Note::LanguageSaved(lang) => (text.language_saved(lang), false),
        };
        let line = match tone {
            Some(tone) => self.text.style().marked(tone, &line),
            None => line,
        };
        self.break_line();
        if error {
            eprintln!("{line}");
        } else {
            say!("{line}");
        }
        // 问题还在：再问一遍，免得回答的位置被别的行顶走
        if self.prompt.is_some() {
            self.ask();
        }
    }

    fn prompt(&mut self, prompt: Option<Prompt>) {
        // 同一个问题还挂着（Key 没通过校验后再要一次）：上面写说明时已经重问过
        if prompt.is_some() && prompt == self.prompt && self.asking {
            return;
        }
        self.break_line();
        self.hidden = None;
        self.prompt = prompt;
        if matches!(self.prompt, Some(Prompt::Secret { .. })) {
            self.hidden = Some(Hidden::new());
        }
        self.ask();
    }

    fn interactive(&self) -> bool {
        self.input.interactive()
    }

    fn live(&self) -> bool {
        false
    }

    async fn next(&mut self) -> UiEvent {
        loop {
            if !self.input.interactive() {
                // 输入已读到结尾：正在问时报一次，之后只等结束
                if self.prompt.is_some() && !self.ended {
                    self.ended = true;
                    self.break_line();
                    return UiEvent::Ended;
                }
                let _ = self.interruption.wait_for(|interrupted| *interrupted).await;
                return UiEvent::Interrupted;
            }
            let line = tokio::select! {
                _ = self.interruption.wait_for(|interrupted| *interrupted) => return UiEvent::Interrupted,
                line = self.input.read() => line,
            };
            let Some(line) = line else {
                continue;
            };
            if self.prompt.is_none() {
                continue;
            }
            self.asking = false;
            // 粘贴 Key 时直接回车是跳过（同行内界面的 Esc）。不用 Ctrl-D：读到结尾后再也读不到输入，`ftai setup` 接下来的
            // 配对就没法输入验证码了；Windows 上它也不是结尾
            if matches!(self.prompt, Some(Prompt::Secret { .. })) && line.trim().is_empty() {
                return UiEvent::Ended;
            }
            if let Some(reminder) = self.reminder(&line) {
                eprintln!("{}", self.text.style().marked(Tone::Warn, &reminder));
                self.ask();
                continue;
            }
            match self.answer(line) {
                Some(answer) => return UiEvent::Answer(answer),
                None => self.ask(),
            }
        }
    }
}
