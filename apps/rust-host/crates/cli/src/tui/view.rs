//! 行内界面画什么：[`View`] 是此刻的样子，[`render`] 把它画进一块区域；结束后留在滚动记录里的几段（插到界面上方的结论、
//! 最后的步骤清单与总结）也在这里画。都是纯函数，测试用 ratatui 的测试后端按屏、按语言、按宽度做快照。

use ratatui::Frame;
use ratatui::layout::{Constraint, Layout, Margin, Rect};
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, BorderType, Borders, Padding, Paragraph};
use tui_big_text::{BigText, PixelSize};

use super::{MIN_WIDTH, Screen};
use crate::flow::{Prompt, Step, StepState, Summary};
use crate::messages::Text;
pub use crate::style::Tone;

/// 颜色：`NO_COLOR` 时只用粗体、暗淡这些不带颜色的样式。
#[derive(Clone, Copy)]
pub struct Palette {
    pub color: bool,
}

impl Palette {
    pub fn tone(self, tone: Tone) -> Style {
        let style = Style::new();
        match (tone, self.color) {
            (Tone::Dim, _) => style.add_modifier(Modifier::DIM),
            (Tone::Good, true) => style.fg(Color::Green),
            (Tone::Warn, true) => style.fg(Color::Yellow),
            (Tone::Bad, true) => style.fg(Color::Red),
            (_, false) => style.add_modifier(Modifier::BOLD),
        }
    }

    /// 要用户敲的、要看的：验证码、选中的选项。
    pub fn accent(self) -> Style {
        let style = Style::new().add_modifier(Modifier::BOLD);
        if self.color {
            style.fg(Color::Cyan)
        } else {
            style
        }
    }

    pub fn bold(self) -> Style {
        Style::new().add_modifier(Modifier::BOLD)
    }
}

/// 面板：没在问的时候，步骤清单下面显示的内容。
#[derive(Clone, PartialEq, Eq, Debug)]
pub enum Panel {
    None,
    /// 设备登录的码：用户在浏览器里打开网址输入它。
    Code {
        uri: String,
        code: String,
        complete: String,
    },
    /// 带添加码登录：请用户在浏览器里确认；`complete` 是确认页，浏览器没打开时自己打开。
    Browser {
        device: String,
        complete: String,
    },
    /// 要填附加凭据时的引导说明（由宿主扩展下发），输入框画在下面。
    Key(String),
    /// 一句说明（等配对时）。
    Message(String),
}

pub struct View {
    pub screen: Screen,
    pub steps: Vec<(Step, StepState)>,
    pub panel: Panel,
    /// 远程控制的开关与连接（等配对时）。
    pub switch: Option<String>,
    pub connection: Option<String>,
    pub prompt: Option<Prompt>,
    /// 正在输入的文字（Key、验证码）。
    pub input: String,
    /// 选择题与列表里选中的一项。
    pub selected: usize,
    /// 面板下面的一句提醒：重试中、Key 没通过校验。
    pub notice: Option<(Tone, String)>,
    /// 验证码没输满时按过 Enter：提醒还差几位，直到换了问题。
    pub incomplete: bool,
    /// 动画的帧（进行中那一步的转圈）。
    pub tick: usize,
}

impl View {
    pub fn new(screen: Screen) -> View {
        View {
            screen,
            steps: Vec::new(),
            panel: Panel::None,
            switch: None,
            connection: None,
            prompt: None,
            input: String::new(),
            selected: 0,
            notice: None,
            incomplete: false,
            tick: 0,
        }
    }

    /// 有没有在动的：有进行中的步骤时要按时重画。
    pub fn animated(&self) -> bool {
        self.steps
            .iter()
            .any(|(_, state)| *state == StepState::Active)
    }
}

const SPINNER: [&str; 10] = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/// 步骤名占的列数：中文两列一字，两种语言里最长的一个放得下。
const STEP_COLUMN: usize = 16;

/// 在终端里占的列数。
pub(super) fn columns(text: &str) -> usize {
    Span::raw(text).width()
}

/// 按显示宽度截到 `width` 列以内，截掉时末尾换成「…」（占一列）。
fn truncate(text: &str, width: usize) -> String {
    if columns(text) <= width {
        return text.to_owned();
    }
    let mut kept = String::new();
    let mut used = 0;
    for c in text.chars() {
        let size = columns(&c.to_string());
        if used + size + 1 > width {
            break;
        }
        kept.push(c);
        used += size;
    }
    if width > 0 {
        kept.push('…');
    }
    kept
}

/// 按显示宽度折行：英文按词断，中文字与字之间都能断（ratatui 的折行把一整段中文当成一个词，会整段挤到下一行）；比一行还长
/// 的词硬断。`\n` 处另起一行。
pub fn fill(text: &str, width: usize) -> Vec<String> {
    let width = width.max(1);
    let mut lines = Vec::new();
    for paragraph in text.split('\n') {
        let (mut line, mut used) = (String::new(), 0);
        let mut tokens: Vec<String> = Vec::new();
        for c in paragraph.chars() {
            match tokens.last_mut() {
                // ASCII 的词连在一起；空格与非 ASCII 的字各自成一段
                Some(last)
                    if c.is_ascii()
                        && c != ' '
                        && last.chars().all(|l| l.is_ascii() && l != ' ') =>
                {
                    last.push(c);
                }
                _ => tokens.push(c.to_string()),
            }
        }
        for token in tokens {
            let size = columns(&token);
            if token == " " {
                if used > 0 && used < width {
                    line.push(' ');
                    used += 1;
                }
                continue;
            }
            if used + size > width && used > 0 {
                lines.push(line.trim_end().to_owned());
                (line, used) = (String::new(), 0);
            }
            for c in token.chars() {
                let size = columns(&c.to_string());
                if used + size > width && used > 0 {
                    lines.push(std::mem::take(&mut line));
                    used = 0;
                }
                line.push(c);
                used += size;
            }
        }
        lines.push(line.trim_end().to_owned());
    }
    lines
}

/// 折好行的一段文字，每行同一个样式；续行缩进 `indent` 列。
fn para(text: &str, style: Style, width: u16, indent: usize) -> Vec<Line<'static>> {
    fill(text, usize::from(width).saturating_sub(indent))
        .into_iter()
        .enumerate()
        .map(|(index, line)| {
            let lead = if index == 0 {
                String::new()
            } else {
                " ".repeat(indent)
            };
            Line::styled(format!("{lead}{line}"), style)
        })
        .collect()
}

/// 步骤清单的一行：图标、步骤名（对齐成一列），后面是结果（登录者、设备名），放不下时截断。
fn step_line(
    text: Text,
    palette: Palette,
    step: Step,
    state: &StepState,
    tick: usize,
    width: u16,
) -> Line<'static> {
    let (icon, icon_style) = match state {
        StepState::Pending => ("·", palette.tone(Tone::Dim)),
        StepState::Active => (SPINNER[tick % SPINNER.len()], palette.accent()),
        StepState::Done(_) => ("✓", palette.tone(Tone::Good)),
        StepState::Skipped => ("–", palette.tone(Tone::Dim)),
        StepState::Later => ("–", palette.tone(Tone::Warn)),
        StepState::Failed => ("✗", palette.tone(Tone::Bad)),
    };
    let name = text.step_name(step);
    let pad = STEP_COLUMN.saturating_sub(columns(name));
    let name_style = match state {
        StepState::Active => palette.bold(),
        StepState::Pending | StepState::Skipped => palette.tone(Tone::Dim),
        _ => Style::new(),
    };
    let detail = match state {
        StepState::Done(Some(detail)) => detail.clone(),
        StepState::Skipped => text.step_skipped().to_owned(),
        StepState::Later => text.step_later().to_owned(),
        _ => String::new(),
    };
    // 缩进、图标与一个空格占 4 列
    let room = usize::from(width).saturating_sub(4 + columns(name) + pad);
    let detail = truncate(&detail, room);
    Line::from(vec![
        Span::raw("  "),
        Span::styled(icon, icon_style),
        Span::raw(" "),
        Span::styled(name, name_style),
        Span::raw(" ".repeat(pad)),
        Span::styled(detail, palette.tone(Tone::Dim)),
    ])
}

/// 输入框：密钥不回显，只画同样多的圆点；验证码按格子画，3 位一组。
fn input_line(text: Text, palette: Palette, prompt: &Prompt, input: &str) -> Line<'static> {
    match prompt {
        Prompt::Secret { .. } => {
            let dots = "•".repeat(input.chars().count().min(48));
            Line::from(vec![
                Span::styled(text.key_label(), palette.bold()),
                Span::raw(dots),
                Span::styled("▏", palette.accent()),
            ])
        }
        _ => {
            let mut spans = vec![Span::styled(text.code_label(), palette.bold())];
            let digits: Vec<char> = input.chars().collect();
            for index in 0..6 {
                if index == 3 {
                    spans.push(Span::raw("  "));
                }
                spans.push(match digits.get(index) {
                    Some(digit) => Span::styled(format!("{digit} "), palette.accent()),
                    None => Span::styled("_ ", palette.tone(Tone::Dim)),
                });
            }
            Line::from(spans)
        }
    }
}

/// 内容区里的一段。
enum Section {
    Lines(Vec<Line<'static>>),
    /// 大字的登录码，4 行高。
    Big(String),
    Gap,
}

impl Section {
    fn height(&self) -> u16 {
        match self {
            Section::Lines(lines) => u16::try_from(lines.len()).unwrap_or(u16::MAX),
            Section::Big(_) => 4,
            Section::Gap => 1,
        }
    }
}

/// 选项一次最多画几个。
const ROOM: usize = 6;

/// 问题的选项：选中的一项前面画箭头；设备列表另带编号，名字对齐。放不下时让选中的一项留在看得见的范围里，设备列表上下
/// 各留一行说还有几台没画出来。
fn choices(
    text: Text,
    palette: Palette,
    prompt: &Prompt,
    selected: usize,
    width: u16,
) -> Vec<Line<'static>> {
    let choices = text.choices(prompt);
    let first = selected.saturating_sub(ROOM - 1);
    let shown = choices.len().saturating_sub(first).min(ROOM);
    // 设备列表：编号是移除时认的，整个留在看得见的范围里；名字只用剩下的宽度（箭头与名字后的空隙各 2 列），过长的截断
    let name_column = match prompt {
        Prompt::Device { devices } => {
            let id_column = devices
                .iter()
                .map(|device| columns(&device.id))
                .max()
                .unwrap_or_default();
            let room = usize::from(width).saturating_sub(4 + id_column).max(1);
            choices
                .iter()
                .map(|choice| columns(choice))
                .max()
                .unwrap_or_default()
                .min(room)
        }
        _ => 0,
    };
    // 滚动时上下的「还有几台」各占一行，没有更多时留空，列表不随滚动上下跳
    let scrolls = matches!(prompt, Prompt::Device { .. }) && choices.len() > ROOM;
    let more = |count: usize, up: bool| match count {
        0 => Line::default(),
        count => Line::styled(text.more_devices(count, up), palette.tone(Tone::Dim)),
    };
    let mut lines = Vec::new();
    if scrolls {
        lines.push(more(first, true));
    }
    for (index, choice) in choices.iter().enumerate().skip(first).take(ROOM) {
        let (mark, style) = if index == selected {
            ("› ", palette.accent())
        } else {
            ("  ", Style::new())
        };
        match prompt {
            Prompt::Device { devices } => {
                let name = truncate(choice, name_column);
                lines.push(Line::from(vec![
                    Span::styled(format!("{mark}{name}"), style),
                    Span::raw(" ".repeat(name_column - columns(&name) + 2)),
                    Span::styled(devices[index].id.clone(), palette.tone(Tone::Dim)),
                ]));
            }
            _ => {
                for (row, line) in para(choice, style, width.saturating_sub(2), 0)
                    .into_iter()
                    .enumerate()
                {
                    let lead = if row == 0 { mark } else { "  " };
                    let mut spans = vec![Span::styled(lead, style)];
                    spans.extend(line.spans);
                    lines.push(Line::from(spans));
                }
            }
        }
    }
    if scrolls {
        lines.push(more(choices.len() - first - shown, false));
    }
    lines
}

/// 面板或问题占的内容。
fn body(text: Text, palette: Palette, view: &View, width: u16) -> Vec<Section> {
    if let Some(prompt) = &view.prompt {
        return match prompt {
            Prompt::Secret { .. } => {
                let reason = match &view.panel {
                    Panel::Key(message) => message.clone(),
                    _ => String::new(),
                };
                vec![
                    Section::Lines(para(&reason, Style::new(), width, 0)),
                    Section::Gap,
                    Section::Lines(vec![input_line(text, palette, prompt, &view.input)]),
                ]
            }
            Prompt::PairingCode { device } => vec![
                Section::Lines(para(
                    &text.pairing_request(device),
                    palette.bold(),
                    width,
                    0,
                )),
                Section::Gap,
                Section::Lines(vec![input_line(text, palette, prompt, &view.input)]),
            ],
            _ => vec![
                Section::Lines(para(
                    &text.choice_question(prompt),
                    palette.bold(),
                    width,
                    0,
                )),
                Section::Gap,
                Section::Lines(choices(text, palette, prompt, view.selected, width)),
            ],
        };
    }
    match &view.panel {
        Panel::None | Panel::Key(_) => Vec::new(),
        Panel::Code {
            uri,
            code,
            complete,
        } => {
            let fallback = text.code_fallback(uri, code, complete);
            // 大字每个字符占 4 列，放不下时退回普通大小
            let big = columns(code) * 4 <= usize::from(width);
            vec![
                Section::Lines(para(text.code_heading(), palette.bold(), width, 0)),
                if big {
                    Section::Big(code.clone())
                } else {
                    Section::Lines(vec![Line::styled(format!("    {code}"), palette.accent())])
                },
                Section::Lines(para(&fallback, palette.tone(Tone::Dim), width, 0)),
            ]
        }
        Panel::Browser { device, complete } => vec![
            Section::Lines(para(text.browser_heading(), palette.bold(), width, 0)),
            Section::Lines(para(&text.browser_detail(device), Style::new(), width, 0)),
            Section::Gap,
            Section::Lines(para(
                &text.browser_fallback(complete),
                palette.tone(Tone::Dim),
                width,
                0,
            )),
        ],
        Panel::Message(message) => vec![Section::Lines(para(message, Style::new(), width, 0))],
    }
}

/// 把此刻的样子画进 `area`：标题、步骤清单、开关与连接、面板或问题，自上而下；提醒与按键说明贴在底部。放不下时截掉内容区
/// 的底部。
pub fn render(frame: &mut Frame, text: Text, palette: Palette, view: &View) {
    let full = frame.area();
    // 终端在运行中被拉窄、拉矮到放不下（打开时检查过的大小）：原样画会截掉底部的按键说明、挤乱对齐，整块换成一句提示；
    // 恢复尺寸后收到 Resize 重画，画回原界面
    if full.width < MIN_WIDTH || full.height < view.screen.height() {
        let small = text.too_small(MIN_WIDTH, view.screen.height());
        frame.render_widget(
            Paragraph::new(marked(palette, Tone::Warn, &small, full.width)),
            full,
        );
        return;
    }
    let area = full.inner(Margin::new(1, 0));
    let width = area.width;
    let mut header = vec![Span::styled(text.title(view.screen), palette.bold())];
    if !view.steps.is_empty() {
        let done = view
            .steps
            .iter()
            .filter(|(_, state)| {
                matches!(
                    state,
                    StepState::Done(_) | StepState::Skipped | StepState::Later
                )
            })
            .count();
        let current = (done + 1).min(view.steps.len());
        header.push(Span::styled(
            format!("  {}", text.step_progress(current, view.steps.len())),
            palette.tone(Tone::Dim),
        ));
    }
    let mut sections = vec![Section::Lines(vec![Line::from(header)]), Section::Gap];
    if !view.steps.is_empty() {
        sections.push(Section::Lines(
            view.steps
                .iter()
                .map(|(step, state)| step_line(text, palette, *step, state, view.tick, width))
                .collect(),
        ));
        sections.push(Section::Gap);
    }
    for status in [&view.switch, &view.connection].into_iter().flatten() {
        sections.push(Section::Lines(para(
            status,
            palette.tone(Tone::Dim),
            width,
            0,
        )));
    }
    sections.extend(body(text, palette, view, width));

    let notice = match (&view.prompt, &view.notice) {
        (Some(Prompt::PairingCode { .. }), _) if view.incomplete && missing(&view.input) > 0 => {
            marked(
                palette,
                Tone::Warn,
                &text.code_missing(missing(&view.input)),
                width,
            )
        }
        (_, Some((tone, notice))) => marked(palette, *tone, notice, width),
        (_, None) => Vec::new(),
    };
    let hint = Line::styled(
        text.hint(view.prompt.as_ref(), view.screen == Screen::Pair),
        palette.tone(Tone::Dim),
    );
    let [content, notice_area, hint_area] = Layout::vertical([
        Constraint::Fill(1),
        Constraint::Length(u16::try_from(notice.len()).unwrap_or(u16::MAX)),
        Constraint::Length(1),
    ])
    .areas(area);
    let mut y = content.y;
    for section in sections {
        if y >= content.bottom() {
            break;
        }
        let rows = section.height().min(content.bottom() - y);
        let rect = Rect::new(content.x, y, content.width, rows);
        match section {
            Section::Lines(lines) => frame.render_widget(Paragraph::new(lines), rect),
            Section::Big(code) => frame.render_widget(
                BigText::builder()
                    .pixel_size(PixelSize::Quadrant)
                    .style(palette.accent())
                    .lines(vec![Line::raw(code)])
                    .build(),
                rect,
            ),
            Section::Gap => {}
        }
        y += rows;
    }
    frame.render_widget(Paragraph::new(notice), notice_area);
    frame.render_widget(hint, hint_area);
}

/// 验证码还差几位；空着（拒绝）不算差。
fn missing(input: &str) -> usize {
    match input.chars().count() {
        0 => 0,
        typed => 6usize.saturating_sub(typed),
    }
}

/// 一段结论或提醒：行首带口气的符号（没有颜色时也分得清），折行时与符号后的文字对齐。
fn marked(palette: Palette, tone: Tone, line: &str, width: u16) -> Vec<Line<'static>> {
    match tone.mark() {
        Some(mark) => para(&format!("{mark} {line}"), palette.tone(tone), width, 2),
        None => para(line, palette.tone(tone), width, 0),
    }
}

fn rows(lines: &[Line]) -> u16 {
    u16::try_from(lines.len()).unwrap_or(u16::MAX)
}

/// 插到界面上方的一段结论，与它占的行数。
pub fn log(palette: Palette, tone: Tone, line: &str, width: u16) -> (Paragraph<'static>, u16) {
    let lines = marked(palette, tone, line, width);
    let height = rows(&lines);
    (Paragraph::new(lines), height)
}

/// 结束时留下的步骤清单（不转圈）。
pub fn checklist(
    text: Text,
    palette: Palette,
    steps: &[(Step, StepState)],
    width: u16,
) -> (Paragraph<'static>, u16) {
    let lines: Vec<Line<'static>> = steps
        .iter()
        .map(|(step, state)| step_line(text, palette, *step, state, 0, width))
        .collect();
    let height = rows(&lines);
    (Paragraph::new(lines), height)
}

/// 一键设置的总结卡片：标签一列、值一列，值折行时与值对齐。
pub fn summary(
    text: Text,
    palette: Palette,
    summary: &Summary,
    width: u16,
) -> (Paragraph<'static>, u16) {
    let rows_of = text.summary_rows(summary);
    let column = rows_of
        .iter()
        .map(|(label, _)| columns(label))
        .max()
        .unwrap_or_default()
        + 2;
    // 边框各占一列，左右各留一列空白
    let inner = width.saturating_sub(4);
    let mut lines: Vec<Line<'static>> = Vec::new();
    for (label, value) in rows_of {
        let value_width = inner.saturating_sub(u16::try_from(column).unwrap_or(u16::MAX));
        for (index, part) in fill(&value, usize::from(value_width))
            .into_iter()
            .enumerate()
        {
            let lead = if index == 0 {
                Span::styled(
                    format!("{label}{}", " ".repeat(column - columns(label))),
                    palette.tone(Tone::Dim),
                )
            } else {
                Span::raw(" ".repeat(column))
            };
            lines.push(Line::from(vec![lead, Span::raw(part)]));
        }
    }
    let height = rows(&lines) + 2;
    let card = Paragraph::new(lines).block(
        Block::new()
            .borders(Borders::ALL)
            .border_type(BorderType::Rounded)
            .border_style(palette.tone(Tone::Good))
            .padding(Padding::horizontal(1))
            .title(Span::styled(
                format!(" {} ", text.summary_title()),
                palette.tone(Tone::Good).add_modifier(Modifier::BOLD),
            )),
    );
    (card, height)
}

#[cfg(test)]
mod tests {
    use ratatui::Terminal;
    use ratatui::backend::TestBackend;
    use ratatui::widgets::Widget;

    use super::*;
    use crate::flow::{Autostart, Device};
    use crate::messages::Lang;
    use crate::style::Style as TextStyle;

    const PALETTE: Palette = Palette { color: false };

    fn texts() -> [(Text, &'static str); 2] {
        [
            (Text::new(Lang::Zh, TextStyle::PLAIN), "zh"),
            (Text::new(Lang::En, TextStyle::PLAIN), "en"),
        ]
    }

    /// 按两种语言、两种宽度画一屏，存成快照。
    fn snapshot(name: &str, build: impl Fn() -> View) {
        for (text, lang) in texts() {
            for width in [60, 100] {
                let view = build();
                let mut terminal =
                    Terminal::new(TestBackend::new(width, view.screen.height())).unwrap();
                terminal
                    .draw(|frame| render(frame, text, PALETTE, &view))
                    .unwrap();
                insta::assert_snapshot!(format!("{name}-{lang}-{width}"), terminal.backend());
            }
        }
    }

    fn setup(steps: &[StepState]) -> View {
        let mut view = View::new(Screen::Setup);
        view.steps = [Step::SignIn, Step::Key, Step::Remote, Step::Pairing]
            .into_iter()
            .zip(steps.iter().cloned())
            .collect();
        view
    }

    #[test]
    fn the_sign_in_code() {
        snapshot("sign-in-code", || {
            let mut view = setup(&[
                StepState::Active,
                StepState::Pending,
                StepState::Pending,
                StepState::Pending,
            ]);
            view.panel = Panel::Code {
                uri: "https://ftai.chat/device".to_owned(),
                code: "WDJB-MJHT".to_owned(),
                complete: "https://ftai.chat/device?code=WDJB-MJHT".to_owned(),
            };
            view
        });
    }

    #[test]
    fn confirming_in_the_browser() {
        snapshot("sign-in-browser", || {
            let mut view = View::new(Screen::Setup);
            view.steps = vec![
                (Step::SignIn, StepState::Active),
                (Step::Remote, StepState::Pending),
                (Step::Pairing, StepState::Pending),
                (Step::Key, StepState::Pending),
            ];
            view.panel = Panel::Browser {
                device: "gpu-box-01".to_owned(),
                complete: "https://ftai.chat/device?code=WDJB-MJHT".to_owned(),
            };
            view
        });
    }

    #[test]
    fn pasting_the_key() {
        snapshot("key", || {
            let mut view = setup(&[
                StepState::Done(Some("张三".to_owned())),
                StepState::Active,
                StepState::Pending,
                StepState::Pending,
            ]);
            view.panel = Panel::Key("请粘贴您的 API Key，回车确认".to_owned());
            view.prompt = Some(Prompt::Secret {
                label: "Model key".to_owned(),
                prompt: "API key".to_owned(),
                hint: String::new(),
            });
            view.input = "sk-secret".to_owned();
            view.notice = Some((
                Tone::Bad,
                "这个 Key 不能用，请确认复制完整后重新粘贴".to_owned(),
            ));
            view
        });
    }

    #[test]
    fn typing_the_pairing_code() {
        snapshot("pairing-code", || {
            let mut view = setup(&[
                StepState::Done(Some("张三".to_owned())),
                StepState::Skipped,
                StepState::Done(None),
                StepState::Active,
            ]);
            view.switch = Some("远程控制：已开启".to_owned());
            view.connection = Some("连接：已连接".to_owned());
            view.prompt = Some(Prompt::PairingCode {
                device: "MacBook Pro".to_owned(),
            });
            view.input = "1234".to_owned();
            view
        });
    }

    /// 验证码没输满就按了 Enter：提示行写还差几位。
    #[test]
    fn the_pairing_code_is_incomplete() {
        snapshot("pairing-code-incomplete", || {
            let mut view = View::new(Screen::Pair);
            view.panel = Panel::Message("等新设备的配对请求".to_owned());
            view.prompt = Some(Prompt::PairingCode {
                device: "MacBook Pro".to_owned(),
            });
            view.input = "1234".to_owned();
            view.incomplete = true;
            view
        });
    }

    /// 过长的登录者与设备名按剩下的宽度截断，不挤出对齐的列。
    #[test]
    fn long_step_details_are_cut() {
        snapshot("long-step-detail", || {
            setup(&[
                StepState::Done(Some(
                    "张三丰（研发中心 · 基础架构部 · 桌面端组）zhangsanfeng@example.com".to_owned(),
                )),
                StepState::Skipped,
                StepState::Done(None),
                StepState::Done(Some(
                    "Zhang San's MacBook Pro (16-inch, 2024, office)".to_owned(),
                )),
            ])
        });
    }

    /// 设备多到一屏放不下：上下说还有几台；长名字截断，编号整个留着。
    #[test]
    fn scrolling_a_long_device_list() {
        snapshot("devices-scrolled", || {
            let mut view = View::new(Screen::Devices);
            let names = [
                "MacBook Pro",
                "张三的 MacBook Pro（公司配的那台 16 英寸，放在会议室）",
                "iPhone",
                "A very long device name that goes on and on past the edge",
                "iPad",
                "Windows 台式机",
                "Pixel 9",
                "gpu-box-01",
                "Mac mini",
            ];
            view.prompt = Some(Prompt::Device {
                devices: names
                    .iter()
                    .enumerate()
                    .map(|(index, name)| Device {
                        id: format!("0b9e6f4c-1d2a-4c7e-9f3b-5a8d2e7c1f{index:02}"),
                        name: (*name).to_owned(),
                    })
                    .collect(),
            });
            view.selected = 7;
            view
        });
    }

    /// 运行中被拉窄或拉矮：整块换成一句提示。
    #[test]
    fn the_terminal_is_too_small() {
        for (text, lang) in texts() {
            for (width, height) in [(40, 19), (100, 10)] {
                let view = setup(&[
                    StepState::Active,
                    StepState::Pending,
                    StepState::Pending,
                    StepState::Pending,
                ]);
                let mut terminal = Terminal::new(TestBackend::new(width, height)).unwrap();
                terminal
                    .draw(|frame| render(frame, text, PALETTE, &view))
                    .unwrap();
                insta::assert_snapshot!(
                    format!("too-small-{lang}-{width}x{height}"),
                    terminal.backend()
                );
            }
        }
    }

    /// 插到上方的结论：成功、警告、失败各有行首符号，没有颜色时也分得清；中性的说明不加。折行与符号后的文字对齐。
    #[test]
    fn conclusions_are_marked() {
        let lines = [
            (Tone::Good, "已配对：MacBook Pro"),
            (
                Tone::Warn,
                "已跳过模型凭据：之后运行 ftai setup 再填，在那之前用不了模型",
            ),
            (
                Tone::Bad,
                "Wrong code. This pairing ended; start again on the device",
            ),
            (Tone::Dim, "这个配对请求已经结束"),
        ];
        let width = 40;
        let logs: Vec<_> = lines
            .iter()
            .map(|(tone, line)| log(PALETTE, *tone, line, width))
            .collect();
        let height = logs.iter().map(|(_, rows)| rows).sum();
        let mut terminal = Terminal::new(TestBackend::new(width, height)).unwrap();
        terminal
            .draw(|frame| {
                let areas =
                    Layout::vertical(logs.iter().map(|(_, rows)| Constraint::Length(*rows)))
                        .split(frame.area());
                for ((paragraph, _), area) in logs.iter().zip(areas.iter()) {
                    paragraph.clone().render(*area, frame.buffer_mut());
                }
            })
            .unwrap();
        insta::assert_snapshot!("log-marks", terminal.backend());
    }

    /// 截断按显示宽度算，宽字符放不下半个时少放一个。
    #[test]
    fn text_is_cut_by_display_width() {
        assert_eq!(truncate("MacBook", 10), "MacBook");
        assert_eq!(truncate("MacBook Pro", 8), "MacBook…");
        assert_eq!(truncate("张三的电脑", 6), "张三…");
        assert_eq!(truncate("张三的电脑", 5), "张三…");
        assert_eq!(truncate("张三", 1), "…");
        assert_eq!(truncate("张三", 0), "");
    }

    #[test]
    fn choosing_the_pairing_mode() {
        snapshot("pairing-choice", || {
            let mut view = View::new(Screen::TurnOn);
            view.prompt = Some(Prompt::Pairing { required: true });
            view
        });
    }

    #[test]
    fn switching_from_another_installation() {
        snapshot("takeover", || {
            let mut view = View::new(Screen::Setup);
            view.prompt = Some(Prompt::Takeover {
                executable: "/root/.local/share/ftai/ftai-rust-host".to_owned(),
                version: Some("0.14.12".to_owned()),
            });
            view
        });
    }

    #[test]
    fn choosing_a_device() {
        snapshot("devices", || {
            let mut view = View::new(Screen::Devices);
            view.prompt = Some(Prompt::Device {
                devices: vec![
                    Device {
                        id: "d1".to_owned(),
                        name: "MacBook Pro".to_owned(),
                    },
                    Device {
                        id: "d2".to_owned(),
                        name: "iPhone".to_owned(),
                    },
                ],
            });
            view.selected = 1;
            view
        });
    }

    #[test]
    fn choosing_the_language() {
        snapshot("language", || {
            let mut view = View::new(Screen::Language);
            view.prompt = Some(Prompt::Language { default: Lang::Zh });
            view
        });
    }

    /// 中文字与字之间能断，英文按词断，过长的词硬断。
    #[test]
    fn text_is_filled_by_display_width() {
        assert_eq!(
            fill("桌面端已为这台服务器打开", 10),
            ["桌面端已为", "这台服务器", "打开"]
        );
        assert_eq!(fill("open the page now", 9), ["open the", "page now"]);
        assert_eq!(fill("FtAi 桌面端", 8), ["FtAi 桌", "面端"]);
        assert_eq!(fill("abcdefghij", 4), ["abcd", "efgh", "ij"]);
        assert_eq!(fill("a\n\nb", 4), ["a", "", "b"]);
    }

    /// 结束时留下的总结卡片与步骤清单。
    #[test]
    fn the_summary() {
        for (text, lang) in texts() {
            for width in [60u16, 100] {
                let summary = Summary {
                    device: "gpu-box-01".to_owned(),
                    paired: vec!["MacBook Pro".to_owned()],
                    autostart: Autostart::Enabled {
                        linger: Some("sudo loginctl enable-linger z".to_owned()),
                    },
                    sandbox: Some((
                        "missing".to_owned(),
                        "sudo apt install -y bubblewrap".to_owned(),
                    )),
                };
                let steps = [
                    (Step::SignIn, StepState::Done(Some("张三".to_owned()))),
                    (Step::Key, StepState::Skipped),
                    (Step::Remote, StepState::Done(None)),
                    (
                        Step::Pairing,
                        StepState::Done(Some("MacBook Pro".to_owned())),
                    ),
                ];
                let (list, list_rows) = checklist(text, PALETTE, &steps, width);
                let (card, card_rows) = super::summary(text, PALETTE, &summary, width);
                let mut terminal =
                    Terminal::new(TestBackend::new(width, list_rows + card_rows)).unwrap();
                terminal
                    .draw(|frame| {
                        let [top, bottom] = Layout::vertical([
                            Constraint::Length(list_rows),
                            Constraint::Length(card_rows),
                        ])
                        .areas(frame.area());
                        list.render(top, frame.buffer_mut());
                        card.render(bottom, frame.buffer_mut());
                    })
                    .unwrap();
                insta::assert_snapshot!(format!("summary-{lang}-{width}"), terminal.backend());
            }
        }
    }
}
