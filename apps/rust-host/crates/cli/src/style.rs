//! 终端上的样式：结果、状态、要用户敲的命令与验证码加粗或上色，一眼能看到要紧的部分。标准输出与标准错误都是终端时才加
//! ANSI 转义；交给 systemd、重定向到文件或管道时是纯文本，日志里不会混进转义序列。另按惯例认 `NO_COLOR`（非空即不加）与
//! `TERM=dumb`。
//!
//! 样式只加在一段文字上，不嵌套：转义的结尾会清掉外层的样式。
//!
//! 结论的好坏另由行首符号表示（[`Tone::mark`]），行内界面与纯文本一样：没有颜色时（`NO_COLOR`、单色终端、日志）也分得清，
//! 颜色只做强化。

use crate::flow::{Autostart, Note};

/// 一段结论的口气：决定行首符号与颜色。
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Tone {
    Good,
    Warn,
    Bad,
    /// 中性的说明。
    Dim,
}

impl Tone {
    /// 行首符号；中性的说明不加。
    pub fn mark(self) -> Option<&'static str> {
        match self {
            Tone::Good => Some("✓"),
            Tone::Warn => Some("!"),
            Tone::Bad => Some("✗"),
            Tone::Dim => None,
        }
    }

    /// 一件事作为结论说出来时的口气，行内界面插到上方的行（与面板下的提醒）和纯文本的行共用这一份。不是结论的（步骤、
    /// 登录码、等待中的说明、状态）为 None。
    pub fn of(note: &Note) -> Option<Tone> {
        Some(match note {
            Note::SignedIn(_)
            | Note::Account(Some(_))
            | Note::CredentialSaved(_)
            | Note::TurnedOn { .. }
            | Note::Paired(_)
            | Note::Revoked { .. }
            | Note::LanguageSaved(_) => Tone::Good,
            Note::NotConnectedYet(_)
            | Note::Account(None)
            | Note::TakeoverDeclined
            | Note::SignInRetrying
            | Note::SignInCancelled
            | Note::CredentialSkipped(_)
            | Note::Sandbox(..)
            | Note::JoinFailed(_) => Tone::Warn,
            Note::SignInDenied(_)
            | Note::SignInExpired(_)
            | Note::SignInFailed(_)
            | Note::JoinCodeInvalid
            | Note::CredentialRejected(_)
            | Note::CredentialUnchecked(_) => Tone::Bad,
            Note::SwitchAccount | Note::SignInRenewed | Note::PairingEnded | Note::NoDevices => {
                Tone::Dim
            }
            Note::Autostart(outcome) => match outcome {
                Autostart::Enabled { linger: None } | Autostart::AlreadyOn => Tone::Good,
                Autostart::Enabled { .. } | Autostart::Failed(_) => Tone::Warn,
                Autostart::Unsupported | Autostart::Declined | Autostart::NotAsked => Tone::Dim,
            },
            Note::PairingAnswer(answer) => match answer.as_str() {
                "approved" => Tone::Good,
                "mismatch" | "locked" => Tone::Bad,
                _ => Tone::Warn,
            },
            Note::Steps(_)
            | Note::Step(..)
            | Note::Aborted
            | Note::SignInCode { .. }
            | Note::SignInBrowser { .. }
            | Note::CredentialNeeded(_)
            | Note::Switch { .. }
            | Note::Connection(_)
            | Note::PairWaiting
            | Note::SetupPairWaiting
            | Note::JoinWaiting { .. }
            | Note::SetupDone(_) => return None,
        })
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Style(bool);

impl Style {
    /// 不加样式：测试里比对文案，以及行内界面（它用 ratatui 的样式，不用 ANSI 转义）。
    pub const PLAIN: Style = Style(false);

    pub fn detect(terminal: bool, env: impl Fn(&str) -> Option<String>) -> Style {
        let no_color = env("NO_COLOR").is_some_and(|value| !value.is_empty());
        let dumb = env("TERM").as_deref() == Some("dumb");
        Style(terminal && !no_color && !dumb)
    }

    fn paint(self, codes: &str, text: &str) -> String {
        if self.0 {
            format!("\x1b[{codes}m{text}\x1b[0m")
        } else {
            text.to_owned()
        }
    }

    /// 要紧的值：名字、设备、编号、文件，以及状态的标签。
    pub fn bold(self, text: &str) -> String {
        self.paint("1", text)
    }

    /// 成功、已开启、已连接。
    pub fn good(self, text: &str) -> String {
        self.paint("32", text)
    }

    /// 进行中、还要用户处理。
    pub fn warn(self, text: &str) -> String {
        self.paint("33", text)
    }

    /// 失败、出错、不能用。
    pub fn bad(self, text: &str) -> String {
        self.paint("31", text)
    }

    /// 次要的说明。
    pub fn dim(self, text: &str) -> String {
        self.paint("2", text)
    }

    /// 要用户敲的命令与验证码。
    pub fn accent(self, text: &str) -> String {
        self.paint("1;36", text)
    }

    /// 网址。
    pub fn link(self, text: &str) -> String {
        self.paint("4", text)
    }

    /// 按口气上色。
    pub fn tone(self, tone: Tone, text: &str) -> String {
        match tone {
            Tone::Good => self.good(text),
            Tone::Warn => self.warn(text),
            Tone::Bad => self.bad(text),
            Tone::Dim => self.dim(text),
        }
    }

    /// 一行结论前面加上它的行首符号（符号按口气上色）。前面的空行留在前面，符号贴着文字。
    pub fn marked(self, tone: Tone, line: &str) -> String {
        let Some(mark) = tone.mark() else {
            return line.to_owned();
        };
        let text = line.trim_start_matches('\n');
        let lead = &line[..line.len() - text.len()];
        format!("{lead}{} {text}", self.tone(tone, mark))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn detect(terminal: bool, vars: &[(&str, &str)]) -> Style {
        Style::detect(terminal, |name| {
            vars.iter()
                .find(|(key, _)| *key == name)
                .map(|(_, value)| (*value).to_owned())
        })
    }

    /// 只在终端里加；NO_COLOR 非空、TERM=dumb 时不加。
    #[test]
    fn styles_are_used_only_in_a_capable_terminal() {
        assert!(detect(true, &[("TERM", "xterm-256color")]) != Style::PLAIN);
        assert!(detect(false, &[]) == Style::PLAIN);
        assert!(detect(true, &[("NO_COLOR", "1")]) == Style::PLAIN);
        assert!(detect(true, &[("NO_COLOR", "")]) != Style::PLAIN);
        assert!(detect(true, &[("TERM", "dumb")]) == Style::PLAIN);
        assert_eq!(detect(true, &[]).bold("x"), "\x1b[1mx\x1b[0m");
        assert_eq!(Style::PLAIN.bold("x"), "x");
    }

    /// 结论行带行首符号，中性的说明不带；前面的空行留在符号前面。
    #[test]
    fn conclusions_carry_a_mark() {
        assert_eq!(Style::PLAIN.marked(Tone::Good, "已登录"), "✓ 已登录");
        assert_eq!(Style::PLAIN.marked(Tone::Warn, "\n要装"), "\n! 要装");
        assert_eq!(Style::PLAIN.marked(Tone::Bad, "失败"), "✗ 失败");
        assert_eq!(Style::PLAIN.marked(Tone::Dim, "说明"), "说明");
        assert_eq!(
            detect(true, &[]).marked(Tone::Bad, "失败"),
            "\x1b[31m✗\x1b[0m 失败"
        );
    }
}
