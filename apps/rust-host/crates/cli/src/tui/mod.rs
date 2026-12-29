//! 行内界面：交互命令在终端里用 ratatui 画一块固定高度的区域（不进全屏），跟在之前的输出（如安装脚本的）后面。区域里是
//! 此刻的样子（步骤清单、登录码、输入框、选项，view.rs）；做完的结论插到区域上方，进滚动记录。结束时把最后的步骤清单与
//! 总结也插上去，再清掉区域，终端里留下的就是一段普通的输出。
//!
//! 插到上方的内容经 [`Tui::insert`]：ratatui 这条路径逐格输出，宽字符（中文）后面那一格会多打一个空格，要先去掉。
//!
//! 一个进程里先后开两块区域时（第一次运行先选语言，再进命令自己的界面）共用同一个按键事件流（[`EVENTS`]）：crossterm 的
//! 事件流被丢掉时会留下一次唤醒，下一次问终端光标位置会立刻落空，第二块区域就开不出来。
//!
//! 终端切到 raw 模式读按键：Ctrl-C 这时不产生信号，作为按键收到，按结束处理；SIGTERM 照常经信号收到。退出、出错返回与 panic
//! 时都把终端恢复原状（raw 模式、括号粘贴、光标）。

mod view;

use std::io::{IsTerminal, Stdout};
use std::sync::Once;
use std::time::Duration;

use crossterm::event::{
    DisableBracketedPaste, EnableBracketedPaste, Event, EventStream, KeyCode, KeyEvent,
    KeyEventKind, KeyModifiers,
};
use crossterm::execute;
use futures::StreamExt;
use parking_lot::Mutex;
use ratatui::backend::CrosstermBackend;
use ratatui::buffer::Buffer;
use ratatui::widgets::Widget;
use ratatui::{Terminal, TerminalOptions, Viewport};
use tokio::sync::watch;

use crate::flow::{Answer, Note, Prompt, StepState, Summary, Ui, UiEvent};
use crate::messages::{Lang, Text};
use crate::style::Style as TextStyle;
use view::{Palette, Panel, Tone, View};

/// 哪条命令的界面：决定标题与区域的高度。
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Screen {
    Setup,
    Login,
    TurnOn,
    Pair,
    Devices,
    Language,
}

impl Screen {
    /// 区域的高度：放得下这条命令最高的一屏（一键设置是步骤清单加大字的登录码）。
    pub fn height(self) -> u16 {
        match self {
            Screen::Setup => 19,
            Screen::Login => 17,
            Screen::Language => 8,
            Screen::TurnOn | Screen::Pair | Screen::Devices => 13,
        }
    }
}

/// 行内界面要的最小宽度；更窄时用纯文本。
const MIN_WIDTH: u16 = 60;

/// 进行中那一步转圈的间隔。
const TICK: Duration = Duration::from_millis(120);

/// 能不能用行内界面：标准输入与输出都是终端、`TERM` 不是 dumb，终端至少 60 列宽、放得下这一屏的高度。
pub fn available(screen: Screen) -> bool {
    std::io::stdin().is_terminal()
        && std::io::stdout().is_terminal()
        && std::env::var("TERM").as_deref() != Ok("dumb")
        && crossterm::terminal::size()
            .is_ok_and(|(width, height)| width >= MIN_WIDTH && height >= screen.height())
}

/// 按键事件流：整个进程只建一个，区域关掉时放回来给下一块用（见模块说明）。
static EVENTS: Mutex<Option<EventStream>> = Mutex::new(None);

/// 去掉宽字符后面那一格里的空格：`insert_before` 逐格输出，不像平常的绘制那样跳过被宽字符占掉的格子，不去掉的话每个中文字
/// 后面都多出一个空格。那一格改成空串，终端的光标位置与缓冲区的列就对得上。
fn close_wide_gaps(buffer: &mut Buffer) {
    let area = buffer.area;
    for y in area.top()..area.bottom() {
        let mut x = area.left();
        while x < area.right() {
            let width = view::columns(buffer[(x, y)].symbol()).max(1) as u16;
            for covered in x + 1..(x + width).min(area.right()) {
                buffer[(covered, y)].set_symbol("");
            }
            x += width;
        }
    }
}

/// 把终端恢复原状。重复调用无妨。
fn restore() {
    let _ = execute!(
        std::io::stdout(),
        DisableBracketedPaste,
        crossterm::cursor::Show
    );
    let _ = crossterm::terminal::disable_raw_mode();
}

pub struct Tui {
    terminal: Terminal<CrosstermBackend<Stdout>>,
    text: Text,
    palette: Palette,
    view: View,
    /// 关掉时放回 [`EVENTS`]。
    events: Option<EventStream>,
    interruption: watch::Receiver<bool>,
    summary: Option<Summary>,
}

impl Tui {
    pub fn open(
        lang: Lang,
        screen: Screen,
        interruption: watch::Receiver<bool>,
    ) -> std::io::Result<Tui> {
        // panic 时先恢复终端再打印，不然 raw 模式下的报错是乱的
        static HOOK: Once = Once::new();
        HOOK.call_once(|| {
            let previous = std::panic::take_hook();
            std::panic::set_hook(Box::new(move |info| {
                restore();
                previous(info);
            }));
        });
        crossterm::terminal::enable_raw_mode()?;
        // 括号粘贴：粘贴的 Key 整段收到，不会被当成一串按键（其中的回车提前提交）
        if let Err(error) = execute!(std::io::stdout(), EnableBracketedPaste) {
            restore();
            return Err(error);
        }
        let terminal = match Terminal::with_options(
            CrosstermBackend::new(std::io::stdout()),
            TerminalOptions {
                viewport: Viewport::Inline(screen.height()),
            },
        ) {
            Ok(terminal) => terminal,
            Err(error) => {
                restore();
                return Err(error);
            }
        };
        let no_color = std::env::var("NO_COLOR").is_ok_and(|value| !value.is_empty());
        let mut tui = Tui {
            terminal,
            text: Text::new(lang, TextStyle::PLAIN),
            palette: Palette { color: !no_color },
            view: View::new(screen),
            events: Some(EVENTS.lock().take().unwrap_or_else(EventStream::new)),
            interruption,
            summary: None,
        };
        tui.draw();
        Ok(tui)
    }

    fn draw(&mut self) {
        let (text, palette, view) = (self.text, self.palette, &self.view);
        let _ = self
            .terminal
            .draw(|frame| view::render(frame, text, palette, view));
    }

    fn width(&self) -> u16 {
        self.terminal.size().map_or(MIN_WIDTH, |size| size.width)
    }

    /// 把一块内容插到区域上方，进滚动记录。
    fn insert(&mut self, rows: u16, content: impl Widget) {
        let _ = self.terminal.insert_before(rows, |buffer| {
            content.render(buffer.area, buffer);
            close_wide_gaps(buffer);
        });
    }

    /// 把一段结论插到区域上方。
    fn log(&mut self, tone: Tone, line: &str) {
        let (paragraph, rows) = view::log(self.palette, tone, line, self.width());
        self.insert(rows, paragraph);
        self.draw();
    }

    /// 处理一个按键；是回答或要结束时给出，否则重画。
    fn key(&mut self, key: KeyEvent) -> Option<UiEvent> {
        let event = press(&mut self.view, self.text, key);
        if event.is_none() {
            self.draw();
        }
        event
    }

    fn paste(&mut self, pasted: &str) {
        match self.view.prompt {
            Some(Prompt::Secret { .. }) => self.view.input.push_str(pasted.trim()),
            Some(Prompt::PairingCode { .. }) => {
                for c in pasted.chars().filter(char::is_ascii_digit) {
                    if self.view.input.len() < 6 {
                        self.view.input.push(c);
                    }
                }
            }
            _ => return,
        }
        self.draw();
    }
}

/// 一个按键在此刻的界面上做什么：改输入框或选中的一项，或给出回答、要结束。按键说明（`Text::hint`）写的就是这些键。
fn press(view: &mut View, text: Text, key: KeyEvent) -> Option<UiEvent> {
    if key.modifiers.contains(KeyModifiers::CONTROL) && key.code == KeyCode::Char('c') {
        return Some(UiEvent::Interrupted);
    }
    let prompt = view.prompt.as_ref()?;
    let count = match prompt {
        Prompt::Secret { .. } | Prompt::PairingCode { .. } => None,
        _ => Some(text.choices(prompt).len()),
    };
    match (count, key.code) {
        // 输入框
        (None, KeyCode::Enter) => match prompt {
            Prompt::Secret { .. } if view.input.trim().is_empty() => {}
            // 验证码只在输满 6 位或空着（拒绝）时提交：半截的码交上去就是答错，这次配对随之结束
            Prompt::PairingCode { .. } if !matches!(view.input.len(), 0 | 6) => {
                view.incomplete = true;
            }
            _ => {
                return Some(UiEvent::Answer(Answer::Text(std::mem::take(
                    &mut view.input,
                ))));
            }
        },
        (None, KeyCode::Backspace) => {
            view.input.pop();
        }
        (None, KeyCode::Esc) if matches!(prompt, Prompt::Secret { .. }) => {
            return Some(UiEvent::Ended);
        }
        (None, KeyCode::Char(c)) if !key.modifiers.contains(KeyModifiers::CONTROL) => {
            match prompt {
                // 验证码是 6 位数字
                Prompt::PairingCode { .. } => {
                    if c.is_ascii_digit() && view.input.len() < 6 {
                        view.input.push(c);
                    }
                }
                _ => view.input.push(c),
            }
        }
        // 选择题与列表。Esc 是不答，各流程按「取默认、不设置、取消、退出」处理，按键说明里逐个写明；没有别的退出键
        (Some(count), KeyCode::Up | KeyCode::Char('k') | KeyCode::BackTab) => {
            view.selected = (view.selected + count - 1) % count.max(1);
        }
        (Some(count), KeyCode::Down | KeyCode::Char('j') | KeyCode::Tab) => {
            view.selected = (view.selected + 1) % count.max(1);
        }
        (Some(_), KeyCode::Enter) => return Some(UiEvent::Answer(Answer::Choice(view.selected))),
        (Some(_), KeyCode::Esc) => return Some(UiEvent::Ended),
        _ => {}
    }
    None
}

impl Ui for Tui {
    fn lang(&self) -> crate::messages::Lang {
        self.text.lang()
    }

    fn note(&mut self, note: Note) {
        let text = self.text;
        // 有步骤清单时，做完一步由清单上的对勾表示，不再另插一行
        let wizard = !self.view.steps.is_empty();
        // 插到上方的结论与提醒的口气，与纯文本同一份
        let tone = Tone::of(&note).unwrap_or(Tone::Dim);
        match note {
            Note::Steps(steps) => {
                self.view.steps = steps
                    .into_iter()
                    .map(|step| (step, StepState::Pending))
                    .collect();
            }
            Note::Step(step, state) => {
                if !matches!(state, StepState::Pending | StepState::Active) {
                    self.view.panel = Panel::None;
                    self.view.notice = None;
                }
                if let Some(entry) = self.view.steps.iter_mut().find(|(known, _)| *known == step) {
                    entry.1 = state;
                }
            }
            Note::SignedIn(name) if !wizard => self.log(tone, &text.signed_in(&name)),
            Note::CredentialSaved(message) if !wizard => self.log(tone, &message),
            Note::TurnedOn { pairing_required } if !wizard => {
                self.log(tone, &text.turned_on(pairing_required));
            }
            Note::SignedIn(_) | Note::CredentialSaved(_) | Note::TurnedOn { .. } => {}
            Note::NotConnectedYet(status) => {
                self.log(tone, &text.not_connected_yet(&status));
            }
            Note::Aborted => {
                self.view.panel = Panel::None;
                for (_, state) in &mut self.view.steps {
                    if *state == StepState::Active {
                        *state = StepState::Failed;
                    }
                }
            }
            Note::SwitchAccount => self.log(tone, &text.switch_account()),
            Note::SignInCode {
                uri,
                code,
                complete,
            } => {
                self.view.panel = Panel::Code {
                    uri,
                    code,
                    complete,
                };
                self.view.notice = None;
            }
            Note::SignInBrowser { device, complete } => {
                self.view.panel = Panel::Browser { device, complete };
            }
            Note::TakeoverDeclined => self.log(tone, &text.takeover_declined()),
            Note::SignInRetrying => {
                self.view.notice = Some((tone, text.sign_in_retrying()));
            }
            Note::SignInRenewed => self.log(tone, &text.sign_in_renewed()),
            Note::SignInCancelled => self.log(tone, &text.sign_in_cancelled()),
            Note::SignInDenied(again) => self.log(tone, &text.sign_in_denied(again)),
            Note::SignInExpired(again) => self.log(tone, &text.sign_in_expired(again)),
            Note::SignInFailed(again) => self.log(tone, &text.sign_in_failed(again)),
            Note::JoinCodeInvalid => self.log(tone, &text.join_code_invalid()),
            Note::CredentialNeeded(message) => self.view.panel = Panel::Key(message),
            Note::CredentialRejected(message) => {
                self.view.notice = Some((tone, message));
            }
            Note::CredentialSkipped(message) => self.log(tone, &message),
            Note::CredentialUnchecked(message) => self.log(tone, &message),
            Note::Autostart(outcome) => {
                self.log(tone, &text.autostart_outcome(&outcome));
            }
            Note::Sandbox(state, install) => {
                if let Some(advice) = text.sandbox_advice(&state, &install) {
                    self.log(tone, &advice);
                }
            }
            Note::Account(Some(name)) => self.log(tone, &text.signed_in(&name)),
            Note::Account(None) => self.log(tone, &text.waiting_for_sign_in()),
            Note::Switch {
                enabled,
                pairing_required,
            } => {
                self.view.switch =
                    Some(text.remote_control(&text.switch(enabled, pairing_required)));
            }
            Note::Connection(status) => self.view.connection = Some(text.connection(&status)),
            Note::Paired(device) => self.log(tone, &text.paired(&device)),
            Note::PairingEnded => self.log(tone, &text.pairing_ended()),
            Note::PairingAnswer(answer) => self.log(tone, &text.pairing_answer(&answer)),
            Note::PairWaiting => {
                self.view.panel = Panel::Message(text.pair_heading().to_owned());
            }
            Note::PairingRequested(device) => self.log(tone, &text.pairing_requested(&device)),
            Note::Authorized(device) => self.log(tone, &text.authorized(&device)),
            Note::NoPairingRequest => self.log(tone, &text.no_pairing_request()),
            Note::PairingAmbiguous(count) => self.log(tone, &text.pairing_ambiguous(count)),
            Note::SetupPairWaiting => {
                self.view.panel = Panel::Message(text.setup_pair_heading().to_owned());
            }
            Note::JoinWaiting { device } => {
                self.view.panel = Panel::Message(text.join_heading(&device));
            }
            Note::JoinFailed(status) => self.log(tone, &text.join_failed(&status)),
            Note::NoDevices => self.log(tone, &text.no_devices()),
            Note::Revoked { name } => self.log(tone, &text.revoked(&name)),
            Note::SetupDone(summary) => self.summary = Some(summary),
            Note::LanguageSaved(lang) => {
                // 用刚选的语言说
                let saved = Text::new(lang, TextStyle::PLAIN).language_saved(lang);
                self.log(tone, &saved);
            }
        }
        self.draw();
    }

    fn prompt(&mut self, prompt: Option<Prompt>) {
        self.view.selected = match &prompt {
            Some(Prompt::Pairing { required: false }) => 1,
            Some(Prompt::Language { default: Lang::En }) => 1,
            // 移除默认停在「取消」上，免得多按一次回车就移除
            Some(Prompt::Revoke { .. }) => 1,
            _ => 0,
        };
        self.view.input.clear();
        self.view.incomplete = false;
        self.view.prompt = prompt;
        self.draw();
    }

    fn interactive(&self) -> bool {
        true
    }

    fn live(&self) -> bool {
        true
    }

    async fn next(&mut self) -> UiEvent {
        let mut tick = tokio::time::interval(TICK);
        loop {
            enum Woke {
                Interrupted,
                Event(Option<std::io::Result<Event>>),
                Tick,
            }
            let woke = tokio::select! {
                _ = self.interruption.wait_for(|interrupted| *interrupted) => Woke::Interrupted,
                event = async {
                    match self.events.as_mut() {
                        Some(events) => events.next().await,
                        None => None,
                    }
                } => Woke::Event(event),
                _ = tick.tick() => Woke::Tick,
            };
            match woke {
                Woke::Interrupted => return UiEvent::Interrupted,
                Woke::Event(Some(Ok(Event::Key(key)))) if key.kind != KeyEventKind::Release => {
                    if let Some(event) = self.key(key) {
                        return event;
                    }
                }
                Woke::Event(Some(Ok(Event::Paste(pasted)))) => self.paste(&pasted),
                // 拉得放不下时 render 只画一句「终端太小」，放大回来后照常画
                Woke::Event(Some(Ok(Event::Resize(..)))) => {
                    let _ = self.terminal.autoresize();
                    self.draw();
                }
                Woke::Event(Some(_)) => {}
                // 读不到按键了（终端没了）：只等结束
                Woke::Event(None) => {
                    let _ = self.interruption.wait_for(|interrupted| *interrupted).await;
                    return UiEvent::Interrupted;
                }
                Woke::Tick => {
                    if self.view.animated() {
                        self.view.tick += 1;
                        self.draw();
                    }
                }
            }
        }
    }
}

impl Drop for Tui {
    fn drop(&mut self) {
        let width = self.width();
        if !self.view.steps.is_empty() {
            // 结束时还在进行的那一步没做完（出错、被打断）：留在终端里的清单上标成没成，不留一个停住的转圈
            for (_, state) in &mut self.view.steps {
                if *state == StepState::Active {
                    *state = StepState::Failed;
                }
            }
            let (list, rows) = view::checklist(self.text, self.palette, &self.view.steps, width);
            self.insert(rows, list);
        }
        if let Some(summary) = self.summary.take() {
            let (card, rows) = view::summary(self.text, self.palette, &summary, width);
            self.insert(rows, card);
        }
        // 清掉区域，光标停在它第一行的行首：之后的输出与提示符接在留下的内容后面。不用 ratatui 的 clear：它清完会把光标
        // 放回原处（区域的右下角），区域那么高的一片空白就留在了终端里，后面的输出也从行尾开始
        let top = self.terminal.get_frame().area().y;
        let _ = execute!(
            std::io::stdout(),
            crossterm::cursor::MoveTo(0, top),
            crossterm::terminal::Clear(crossterm::terminal::ClearType::FromCursorDown)
        );
        *EVENTS.lock() = self.events.take();
        restore();
    }
}

#[cfg(test)]
mod tests {
    use ratatui::layout::Rect;
    use ratatui::widgets::Paragraph;

    use super::*;

    /// 插到上方的一行逐格输出：宽字符后面那一格不能再是空格，否则每个中文字后面都多一个空格。
    #[test]
    fn inserted_lines_leave_no_space_after_wide_characters() {
        let mut buffer = Buffer::empty(Rect::new(0, 0, 12, 1));
        Paragraph::new("界面 ok 。").render(buffer.area, &mut buffer);
        close_wide_gaps(&mut buffer);
        let printed: String = buffer.content().iter().map(|cell| cell.symbol()).collect();
        assert_eq!(printed.trim_end(), "界面 ok 。");
    }

    const TEXT: Text = Text::new(Lang::Zh, TextStyle::PLAIN);

    fn pressed(view: &mut View, code: KeyCode) -> Option<UiEvent> {
        press(view, TEXT, KeyEvent::new(code, KeyModifiers::NONE))
    }

    fn typed(view: &mut View, keys: &str) {
        for c in keys.chars() {
            assert_eq!(pressed(view, KeyCode::Char(c)), None);
        }
    }

    /// 验证码：只收数字、最多 6 位；不满 6 位时 Enter 不提交，只记下要提示；输满或空着时提交。
    #[test]
    fn the_pairing_code_is_submitted_only_when_complete_or_empty() {
        let mut view = View::new(Screen::Pair);
        view.prompt = Some(Prompt::PairingCode {
            device: "iPhone".to_owned(),
        });
        typed(&mut view, "12a3");
        assert_eq!(view.input, "123");
        assert_eq!(pressed(&mut view, KeyCode::Enter), None);
        assert!(view.incomplete);
        typed(&mut view, "45678");
        assert_eq!(view.input, "123456");
        assert_eq!(
            pressed(&mut view, KeyCode::Enter),
            Some(UiEvent::Answer(Answer::Text("123456".to_owned())))
        );
        assert_eq!(
            pressed(&mut view, KeyCode::Enter),
            Some(UiEvent::Answer(Answer::Text(String::new())))
        );
    }

    /// 选择题：Esc 是不答（由流程定含义），q 不退出；Ctrl-C 随时结束。
    #[test]
    fn choices_end_with_esc_only() {
        let mut view = View::new(Screen::TurnOn);
        view.prompt = Some(Prompt::Autostart);
        assert_eq!(pressed(&mut view, KeyCode::Char('q')), None);
        assert_eq!(pressed(&mut view, KeyCode::Down), None);
        assert_eq!(view.selected, 1);
        assert_eq!(pressed(&mut view, KeyCode::Esc), Some(UiEvent::Ended));
        assert_eq!(
            pressed(&mut view, KeyCode::Enter),
            Some(UiEvent::Answer(Answer::Choice(1)))
        );
        assert_eq!(
            press(
                &mut view,
                TEXT,
                KeyEvent::new(KeyCode::Char('c'), KeyModifiers::CONTROL)
            ),
            Some(UiEvent::Interrupted)
        );
    }

    /// Key：空着按 Enter 不提交，Esc 是跳过。
    #[test]
    fn an_empty_key_is_not_submitted() {
        let mut view = View::new(Screen::Login);
        view.prompt = Some(Prompt::Secret {
            label: "API key".to_owned(),
            prompt: "API key".to_owned(),
            hint: String::new(),
        });
        typed(&mut view, "  ");
        assert_eq!(pressed(&mut view, KeyCode::Enter), None);
        assert_eq!(pressed(&mut view, KeyCode::Esc), Some(UiEvent::Ended));
    }
}
