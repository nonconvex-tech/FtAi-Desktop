//! 小程序测试的共用夹具：假的 AX 树与假系统、标准的测试应用、JSON-RPC 收发小工具。
//!
//! 为什么全用假的：CI 的 macOS runner 没有任何系统权限，开发机上 cargo 测试又可能从
//! 继承了权限的终端里跑；只有把 AX 树、权限、应用列表、截图都换成假的，
//! 结果才不随机器变化。真实系统的行为留给实机验收。
#![allow(dead_code)]

use cu_helper::config::Limits;
use cu_helper::cursor::CursorSlot;
use cu_helper::focus_guard::{FrontApp, SwitchSignals};
use cu_helper::service::{Peer, Service};
use cu_helper::system::{
    AxError, AxNode, CaptureEvent, CapturedImage, CursorOverlay, InputKind, InstalledApp,
    KeyModifier, KeyName, NodeInfo, RawClick, RawWheel, RunningApp, SHEET_ROLE, System,
    SystemError, TextRange, ViewCapture, WindowAtPoint, WindowWatch, classify_hit, input_target,
    pointer_owner, stream_size,
};
use cu_protocol::{
    PeerCheck, PermissionKind, PermissionsRequestResult, PermissionsStatus, Point, Rect, ViewFrame,
    ViewStreamConfig, WindowInfo,
};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};

// ---------- 假的 AX 树 ----------

/// 假的 AX 节点。
///
/// 内部可变：动作测试要在 `app.state` 之后改掉节点的位置、角色、值或延迟（模拟界面变了、
/// 应用卡住），同时保留同一个节点句柄。也因此可以记录「在这个节点上执行过什么」。
/// `delay` 模拟慢应用：每次读属性、读子节点、执行动作、写值都先睡这么久。
#[derive(Clone)]
pub struct FakeNode(Arc<Mutex<NodeData>>);

struct NodeData {
    info: NodeInfo,
    children: Vec<FakeNode>,
    /// 看得见的子元素的下标；`None` = 不报这类属性，全部算。
    visible: Option<Vec<usize>>,
    delay: Duration,
    /// 写进去不生效：回读还是旧值，用来造「动作做了但核对不上」的元素。
    ignore_writes: bool,
    /// 元素已失效：之后读它一律返回 `AxError::Invalid`，模拟界面刷新后元素没了。
    invalid: bool,
    /// 执行动作后元素就失效：用来造「动作做了、事后核对读不到」的情况。
    invalidates_on_action: bool,
    /// 执行动作时系统一律返回这个错误：模拟真机上「属性不支持」等拒绝。
    /// 副作用（改窗口标题）在这之后照做：真机上系统报错、界面却真的动了。
    action_error: Option<AxError>,
    /// 写选中文字时在原值后面追加：模拟输入框把输入接在已有内容后面（不覆盖）。
    appends_selected_text: bool,
    /// 把选中的那一段换成新文字（而不是整个值）：模拟真实输入框替换选区。
    replaces_selected_text: bool,
    /// 写 AXSelectedText 时系统一律返回这个错误：模拟「只读文本框不支持这条写路径」。
    selected_text_error: Option<AxError>,
    /// 写 AXValue 时系统返回这个错误，但写入的副作用照做：模拟真机上「返回码不可靠，
    /// 报错却实际写进去了」。副作用生效与否由 `ignore_writes` 决定，两者组合出
    /// 「报错但已写入」与「报错且没写进去」两种现象。
    value_write_error: Option<AxError>,
    /// 写完 AXValue 之后元素就失效：模拟元素在写值之后被界面刷新掉，连回读都读不到。
    invalidates_on_value_write: bool,
    /// 执行动作时改掉某个窗口的标题：模拟「系统报属性不支持，但导航实际成功了」。
    /// 值是（窗口标题表，窗口号，新标题）。
    title_effect: Option<(Arc<Mutex<HashMap<u32, String>>>, u32, String)>,
    /// 执行动作时把 `selected` 改成给定值：模拟「系统报属性不支持，但勾选状态实际变了」。
    selects_on_action: Option<bool>,
    /// 收到 `AXRaise` 时往假系统的流水里记一条 `raise:{窗口号}`：只有窗口根节点挂了这个。
    /// 与 `restore` / `activate` 记在同一份流水里，才能验证三者的先后顺序。
    raise_trace: Option<(Arc<Mutex<Vec<String>>>, u32)>,
    /// 在这个节点上执行过的 AX 动作，按顺序。
    performed: Vec<String>,
    /// 写过的 AXValue。
    written_values: Vec<String>,
    /// 写过的 AXSelectedText。
    written_selected_texts: Vec<String>,
    /// 写过的数值位置（滚动条的 AXValue 是数字，不是字符串）。
    written_numbers: Vec<f64>,
    /// 这一次「读取窗口树」里的焦点认领状态，整棵树共享。
    ///
    /// 真实实现一次遍历只有一个 `FocusTarget`，`claim` 用原子量换位、**只认第一次**：
    /// 遍历读到焦点元素之后，同一个节点再读一次也是 false。建模成静态 bool 会把
    /// 「拿 `info().focused` 当焦点判据」的 bug 藏起来（代码复审时就这么漏掉过）。
    /// 每次取树（`window_root`）重置一次，模拟真实实现每次读取都现问一次应用。
    claim: Arc<AtomicBool>,
    // ---------- 文字定位、网页判断、键盘落字 ----------
    /// 父节点。`FakeSystem::with_app` 接线，构造时为空。
    parent: Option<Weak<Mutex<NodeData>>>,
    /// `char_index_at` 怎么换算；`None` 表示换算不了（返回「属性不支持」）。
    char_index: Option<CharIndex>,
    /// 写 AXSelectedText 报错，但过这么久之后文字照样接到值后面（AX 返回码不可靠的另一种样子）。
    late_selected_text: Option<Duration>,
    /// 只有这个包名在前台时才启用：`(前台, 包名)`。模拟后台应用的菜单项被系统置灰。
    enabled_only_in_front: Option<(Arc<Mutex<Option<String>>>, String)>,
    /// 执行动作那一刻的前台（只有配了 `enabled_only_in_front` 才记）。
    fronts_at_action: Vec<Option<String>>,
    /// 文字实际占的矩形（`AXBoundsForRange`）。点在它下面时 `char_index_at` 照实机给开头（0）。
    text_extent: Option<Rect>,
    /// 多行文字的逐字排版：配了它，`char_index_at` 与 `bounds_for_range` 按键换算。
    layout: Option<TextLines>,
    /// 执行动作时把这个应用带到前台：模拟「目标在动作还没返回时就自己跳上来」。
    brings_front: Option<(Arc<Mutex<Option<String>>>, String)>,
    /// Chromium 内核应用里的网页元素，`(前台, 包名)`：这个包名不在前台时，写 AX 报成功却什么都没写、
    /// 定向发键不插字、点击不更新选区（11-04 实测）。在前台时一切照常。
    chromium_page: Option<(Arc<Mutex<Option<String>>>, String)>,
    /// 读得到 `AXSelectedTextRange`：为假时读、写选区都报「属性不支持」。
    selection_supported: bool,
    /// 判成不在任何请求的窗口里（`belongs_to_window` 一律回 `false`），见 `FakeNode::set_outside_window`。
    outside_window: bool,
    /// 当前选区。
    selection: Option<TextRange>,
    /// 写选区返回成功、回读却没变：模拟「AX 报成功但没生效」。
    selection_writes_ignored: bool,
    /// 写过的选区，按顺序。
    written_selections: Vec<TextRange>,
    /// `set_focused` 被调用过几次。
    focus_writes: usize,
    /// 原始点击落在这个节点上时插入点移到哪个字。`None` 表示点击不动插入点。
    caret_on_click: Option<usize>,
    /// 按下带 Cmd 的原始点击不动插入点（旧版文本框 TextKit 1 的现象），不带 Cmd 的才动。
    command_click_keeps_caret: bool,
    /// 键盘投进来的字（定向或全局）不落到这个节点上：模拟读得到值、键盘却打不进去的元素。
    ignores_keyboard: bool,
    /// 按选区编辑文字的文本框：写 AXSelectedText 时替换选区、插入点停在新文字后面。
    text_model: bool,
    /// 收到 AX 动作时（执行之前）调一次，参数是动作名。测试据此在「准备动作（如 `AXRaise`）发生的那一刻」
    /// 翻转自己的状态（如调用方断开），按假系统收到了什么驱动。只由 `FakeNode::on_action` 设，默认没有。
    action_hook: Option<Arc<dyn Fn(&str) + Send + Sync>>,
}

/// 假节点换算字符位置的方式。
#[derive(Clone, Copy)]
enum CharIndex {
    /// 不论点在哪都是这个字。
    Fixed(usize),
    /// 每个字宽这么多点：按点离节点左边的距离算，夹到值的长度以内。
    Every(f64),
}

/// 多行文字的排版（`NodeBuilder::text_lines` 配出来的）。
///
/// 真机上 `AXRangeForPosition` 与 `AXBoundsForRange` 都是按键给出的：点在两行之间的行距空白
/// 里它照样答得上来（答的是开头，见 `char_index_at`），而每个字各有一份矩形。只用一整块
/// `text_extent` 造不出「点在行间空白」这类场景。
#[derive(Clone)]
struct TextLines {
    /// 文字起点（节点的左上角）。
    origin: Point,
    char_width: f64,
    line_height: f64,
    /// 行与行之间空的那些点。
    line_gap: f64,
    /// 字与字之间空的那些点（0 表示字紧挨着）。
    char_gap: f64,
    /// 每行：首字的序号、这一行的字数（不含行尾换行）。
    lines: Vec<(usize, usize)>,
    /// 整段文字的长度（UTF-16 码元，含换行）。
    total: usize,
    /// 每个 UTF-16 码元是不是换行。
    newlines: Vec<bool>,
    /// 零宽范围返回不可用：高度 0、y 在行顶。真机的零宽 `AXBoundsForRange` 不能
    /// 用来判断点落在哪一行。
    zero_width_unusable: bool,
    /// 换行符的矩形算在下一行行首：文本以换行结尾时，点在结尾空行会命中它。
    newline_next_line: bool,
    /// `char_index_at` 一律答这个位置：模拟别的应用在行间空白答「下一行的字」。
    char_index_override: Option<usize>,
}

impl TextLines {
    #[allow(clippy::too_many_arguments)]
    fn new(
        info: &NodeInfo,
        char_width: f64,
        line_height: f64,
        line_gap: f64,
        char_gap: f64,
        zero_width_unusable: bool,
        newline_next_line: bool,
        char_index_override: Option<usize>,
    ) -> TextLines {
        let origin = info.frame.map_or(Point { x: 0.0, y: 0.0 }, |frame| Point {
            x: frame.x,
            y: frame.y,
        });
        let value = info.value.as_deref().unwrap_or_default();
        let mut lines = Vec::new();
        let mut start = 0;
        for line in value.split('\n') {
            let count = line.encode_utf16().count();
            lines.push((start, count));
            // 行尾那个换行也算一个字：下一行从它后面起。
            start += count + 1;
        }
        let units: Vec<u16> = value.encode_utf16().collect();
        let newlines = units.iter().map(|unit| *unit == u16::from(b'\n')).collect();
        TextLines {
            origin,
            char_width,
            line_height,
            line_gap,
            char_gap,
            lines,
            total: units.len(),
            newlines,
            zero_width_unusable,
            newline_next_line,
            char_index_override,
        }
    }

    fn line_top(&self, line: usize) -> f64 {
        self.origin.y + line as f64 * (self.line_height + self.line_gap)
    }

    /// 纵向落在第几行的字框里。行间空白、文字上下方都返回 `None`。
    fn line_at(&self, y: f64) -> Option<usize> {
        (0..self.lines.len()).find(|&line| {
            let top = self.line_top(line);
            y >= top && y < top + self.line_height
        })
    }

    /// 横向上落在这一行的第几个字，夹在这一行的范围里。
    fn column_at(&self, x: f64, line: usize) -> usize {
        let (_, count) = self.lines[line];
        let offset = ((x - self.origin.x) / (self.char_width + self.char_gap)).floor();
        if offset <= 0.0 {
            0
        } else {
            (offset as usize).min(count)
        }
    }

    /// 第 `index` 个字在哪一行的第几列。换行与末尾都算在它左边那一行的行尾。
    fn spot(&self, index: usize) -> (usize, usize) {
        let index = index.min(self.total);
        for (line, &(start, count)) in self.lines.iter().enumerate() {
            if index <= start + count {
                return (line, index - start);
            }
        }
        let last = self.lines.len() - 1;
        (last, self.lines[last].1)
    }

    /// 给矩形用的位置：`newline_next_line` 打开时，换行符的矩形算到下一行行首。
    fn spot_for_rect(&self, index: usize) -> (usize, usize) {
        if self.newline_next_line && self.newlines.get(index).copied().unwrap_or(false) {
            let (line, _) = self.spot(index);
            let next = (line + 1).min(self.lines.len() - 1);
            return (next, 0);
        }
        self.spot(index)
    }

    /// 第 `index` 个字的矩形。
    fn char_rect(&self, index: usize) -> Rect {
        let (line, column) = self.spot_for_rect(index);
        rect(
            self.origin.x + column as f64 * (self.char_width + self.char_gap),
            self.line_top(line),
            self.char_width,
            self.line_height,
        )
    }

    /// 一段范围的矩形：插入点给零宽的，其余取覆盖到的那些字的并集。
    fn rect_for(&self, range: TextRange) -> Rect {
        let start = range.location.min(self.total);
        let end = (range.location + range.length).min(self.total);
        let mut rect = self.char_rect(start);
        if range.length == 0 || start == end {
            rect.width = 0.0;
            if self.zero_width_unusable {
                // 真机的零宽矩形拿不到行高：y 在行顶、高度 0，判断不了点在哪一行。
                let (line, _) = self.spot_for_rect(start);
                rect.y = self.line_top(line);
                rect.height = 0.0;
            }
            return rect;
        }
        for index in start + 1..end {
            let other = self.char_rect(index);
            let right = rect.x + rect.width;
            let other_right = other.x + other.width;
            let bottom = rect.y + rect.height;
            let other_bottom = other.y + other.height;
            rect.x = rect.x.min(other.x);
            rect.y = rect.y.min(other.y);
            rect.width = right.max(other_right) - rect.x;
            rect.height = bottom.max(other_bottom) - rect.y;
        }
        rect
    }
}

impl NodeData {
    /// 这个网页元素此刻在不在后台（只有配了 `chromium_page` 的才可能在）。
    fn page_in_background(&self) -> bool {
        self.chromium_page.as_ref().is_some_and(|(front, bundle)| {
            front.lock().unwrap().as_deref() != Some(bundle.as_str())
        })
    }
}

impl FakeNode {
    /// 先取出延迟、放掉锁再睡：睡的时候不占着这把锁，测试才能在别的线程上改这个节点。
    fn delay(&self) -> Duration {
        let delay = { self.0.lock().unwrap().delay };
        delay
    }
}

impl AxNode for FakeNode {
    fn info(&self) -> Result<NodeInfo, AxError> {
        std::thread::sleep(self.delay());
        let data = self.0.lock().unwrap();
        if data.invalid {
            // 元素已失效：真实系统回的是 INVALID_UI_ELEMENT 一类错误，服务层据此判过期。
            return Err(AxError::Invalid);
        }
        let mut info = data.info.clone();
        if let Some((front, bundle)) = &data.enabled_only_in_front {
            info.enabled = front.lock().unwrap().as_deref() == Some(bundle.as_str());
        }
        // 与真实 `FocusTarget::claim` 同一语义：标记为焦点的节点只在这一轮读取里
        // 第一次被读到时报 true，之后再读（哪怕还是同一个节点）都是 false。
        info.focused = info.focused && !data.claim.swap(true, Ordering::SeqCst);
        Ok(info)
    }

    fn is_sheet(&self) -> bool {
        self.0.lock().unwrap().info.role == SHEET_ROLE
    }

    fn children(&self) -> Result<Vec<FakeNode>, AxError> {
        std::thread::sleep(self.delay());
        Ok(self.0.lock().unwrap().children.clone())
    }

    /// 配了「看得见的子元素」（`NodeBuilder::visible_children`）就只给那几个，模拟实机列表报的
    /// `AXVisibleChildren`；没配就是全部子元素。
    fn visible_children(&self) -> Result<Vec<FakeNode>, AxError> {
        std::thread::sleep(self.delay());
        let data = self.0.lock().unwrap();
        Ok(match &data.visible {
            Some(indices) => indices
                .iter()
                .map(|index| data.children[*index].clone())
                .collect(),
            None => data.children.clone(),
        })
    }

    fn hidden_children(&self) -> usize {
        let data = self.0.lock().unwrap();
        data.visible.as_ref().map_or(0, |visible| {
            data.children.len().saturating_sub(visible.len())
        })
    }

    fn is_same(&self, other: &FakeNode) -> bool {
        // 同一实例（`Arc` 同一份数据）就是同一个界面元素；编号表里存的是克隆，克隆共享
        // 同一块数据，所以动作时拿到的节点与「现在问到的焦点」能对上。
        Arc::ptr_eq(&self.0, &other.0)
    }

    /// 同一份数据的地址：与 `is_same` 一致。
    fn identity_hash(&self) -> Option<u64> {
        Some(Arc::as_ptr(&self.0) as usize as u64)
    }

    fn perform_action(&self, action: &str) -> Result<(), AxError> {
        std::thread::sleep(self.delay());
        // 钩子先取出来、放开节点的锁再调：钩子里可能还要读这个节点。没设钩子时什么都不变。
        let hook = self.0.lock().unwrap().action_hook.clone();
        if let Some(hook) = hook {
            hook(action);
        }
        let mut data = self.0.lock().unwrap();
        data.performed.push(action.to_string());
        if let Some((front, bundle)) = data.brings_front.clone() {
            *front.lock().unwrap() = Some(bundle);
        }
        if let Some((front, _)) = data.enabled_only_in_front.clone() {
            let front = front.lock().unwrap().clone();
            data.fronts_at_action.push(front);
        }
        // raise 也记进流水。先记账再报错：系统拒绝也算「收到过这次 raise 请求」，
        // 服务层要靠这条流水证明 raise 发生在激活之前。
        // 动作名这里写死字面量而非服务层的常量：契约变了要让测试红，不能跟着实现一起变。
        if action == "AXRaise"
            && let Some((events, window_id)) = data.raise_trace.clone()
        {
            events.lock().unwrap().push(raised(window_id));
        }
        // 先做副作用再报错：真机上系统会回「属性不支持」，界面却已经按动作改了
        // （访达侧栏点一下，导航实际成功）。服务层要能靠核对发现这种「报错但有副作用」。
        if let Some((titles, window_id, title)) = data.title_effect.clone() {
            titles.lock().unwrap().insert(window_id, title);
        }
        // 同理，元素自己的状态也可能已经变了（勾选框被拒但实际勾上了）。
        if let Some(selected) = data.selects_on_action {
            data.info.selected = selected;
        }
        if let Some(error) = data.action_error.clone() {
            return Err(error);
        }
        // 有些动作会把界面整个换掉（比如点了「删除」）：事后核对就读不到这个元素了。
        if data.invalidates_on_action {
            data.invalid = true;
        }
        Ok(())
    }

    fn set_value(&self, value: &str) -> Result<(), AxError> {
        std::thread::sleep(self.delay());
        let mut data = self.0.lock().unwrap();
        data.written_values.push(value.to_string());
        if data.page_in_background() {
            return Ok(());
        }
        if !data.ignore_writes {
            data.info.value = Some(value.to_string());
        }
        // 写完就失效：模拟元素在写值之后被界面刷新掉，之后连回读都读不到。
        if data.invalidates_on_value_write {
            data.invalid = true;
        }
        // 副作用先于错误码生效：真机上 AX 的返回码不可靠，报错时值可能已经写进去了。
        if let Some(error) = data.value_write_error.clone() {
            return Err(error);
        }
        Ok(())
    }

    fn set_selected_text(&self, text: &str) -> Result<(), AxError> {
        std::thread::sleep(self.delay());
        let mut data = self.0.lock().unwrap();
        data.written_selected_texts.push(text.to_string());
        if data.page_in_background() {
            return Ok(());
        }
        if let Some(lag) = data.late_selected_text {
            // 报错，但文字过一会儿照样接到值后面。
            let node = self.clone();
            let text = text.to_string();
            std::thread::spawn(move || {
                std::thread::sleep(lag);
                let mut data = node.0.lock().unwrap();
                let before = data.info.value.clone().unwrap_or_default();
                data.info.value = Some(format!("{before}{text}"));
            });
            return Err(AxError::Other(-25204));
        }
        // 不支持这条写路径：先记账再报错，服务层据此退到写 AXValue。
        if let Some(error) = data.selected_text_error.clone() {
            return Err(error);
        }
        if !data.ignore_writes && data.text_model {
            data.replace_selection(text);
            return Ok(());
        }
        if !data.ignore_writes {
            if data.replaces_selected_text {
                // 替换选区：只换掉选中的那一段，前后的内容原样保留。整体会变短，
                // 用来造「选中长文字换成短文字」的输入框。
                let before = data.info.value.clone().unwrap_or_default();
                let selected = data.info.selected_text.clone().unwrap_or_default();
                data.info.value = Some(match before.find(&selected) {
                    Some(start) if !selected.is_empty() => format!(
                        "{}{}{}",
                        &before[..start],
                        text,
                        &before[start + selected.len()..]
                    ),
                    _ => text.to_string(),
                });
                // 选区被换掉之后就没有选中内容了。
                data.info.selected_text = None;
            } else if data.appends_selected_text {
                // 追加模式的元素把新文字接在已有内容后面：真实输入框就是这样，去掉选中的部分再插入。
                let before = data.info.value.clone().unwrap_or_default();
                data.info.value = Some(format!("{before}{text}"));
            } else {
                data.info.value = Some(text.to_string());
            }
        }
        Ok(())
    }

    /// 写滚动条的数值位置。真实系统要的是数字（CFNumber），写字符串不会生效，
    /// 所以这里单独记一条数字记录，测试据此锁「写的是数字」。
    fn set_scroll_position(&self, position: f64) -> Result<(), AxError> {
        std::thread::sleep(self.delay());
        let mut data = self.0.lock().unwrap();
        data.written_numbers.push(position);
        if !data.ignore_writes {
            data.info.value = Some(format!("{position}"));
        }
        Ok(())
    }

    fn parent(&self) -> Option<FakeNode> {
        let parent = self.0.lock().unwrap().parent.clone()?;
        parent.upgrade().map(FakeNode)
    }

    /// 同 trait 的默认实现按几何判断（元素的 frame 与窗口的 frame 相交）；`set_outside_window` 过的
    /// 节点判成不属于。几何分不开重叠的窗口，实机问的是 AX 树里的窗口祖先：用开关模拟「命中的元素在
    /// 本应用别的窗口里」或「判不出它在哪个窗口」。
    fn belongs_to_window(&self, window_frame: Rect) -> Result<bool, AxError> {
        if self.0.lock().unwrap().outside_window {
            return Ok(false);
        }
        Ok(self
            .info()
            .ok()
            .and_then(|info| info.frame)
            .is_some_and(|frame| {
                frame.x < window_frame.x + window_frame.width
                    && window_frame.x < frame.x + frame.width
                    && frame.y < window_frame.y + window_frame.height
                    && window_frame.y < frame.y + frame.height
            }))
    }

    fn char_index_at(&self, point: Point) -> Result<usize, AxError> {
        std::thread::sleep(self.delay());
        let data = self.0.lock().unwrap();
        // 逐字排版：落在哪一行的字框里就答这一行的第几个字。
        if let Some(layout) = &data.layout {
            if let Some(index) = layout.char_index_override {
                return Ok(index.min(layout.total));
            }
            return Ok(match layout.line_at(point.y) {
                Some(line) => layout.lines[line].0 + layout.column_at(point.x, line),
                // 实机现象：行间空白、最后一行下面、文字上方这类不在任何一行里的地方，给的是开头。
                None => 0,
            });
        }
        // 实机现象：点在最后一行下面的空白处，`AXRangeForPosition` 给的是开头。
        if data.char_index.is_some()
            && data
                .text_extent
                .is_some_and(|extent| point.y >= extent.y + extent.height)
        {
            return Ok(0);
        }
        match data.char_index {
            None => Err(AxError::Other(-25205)),
            Some(CharIndex::Fixed(index)) => Ok(index),
            Some(CharIndex::Every(width)) => {
                let left = data.info.frame.map_or(0.0, |frame| frame.x);
                let len = data
                    .info
                    .value
                    .as_deref()
                    .map_or(0, |value| value.encode_utf16().count());
                let index = ((point.x - left) / width).floor().max(0.0) as usize;
                Ok(index.min(len))
            }
        }
    }

    /// 配了逐字排版就按键给矩形，否则不论问哪一段都给整段文字的范围（够服务层判断点是不是
    /// 落在文字之外）。
    fn bounds_for_range(&self, range: TextRange) -> Result<Rect, AxError> {
        std::thread::sleep(self.delay());
        let data = self.0.lock().unwrap();
        if let Some(layout) = &data.layout {
            return Ok(layout.rect_for(range));
        }
        data.text_extent.ok_or(AxError::Other(-25205))
    }

    fn selection(&self) -> Result<Option<TextRange>, AxError> {
        std::thread::sleep(self.delay());
        let data = self.0.lock().unwrap();
        if !data.selection_supported {
            return Err(AxError::Other(-25205));
        }
        Ok(data.selection)
    }

    fn set_selection(&self, range: TextRange) -> Result<(), AxError> {
        std::thread::sleep(self.delay());
        let mut data = self.0.lock().unwrap();
        if !data.selection_supported {
            return Err(AxError::Other(-25205));
        }
        data.written_selections.push(range);
        if !data.selection_writes_ignored {
            data.selection = Some(range);
        }
        Ok(())
    }

    fn set_focused(&self) -> Result<(), AxError> {
        std::thread::sleep(self.delay());
        self.0.lock().unwrap().focus_writes += 1;
        Ok(())
    }
}

impl NodeData {
    /// 值的 UTF-16 码元（选区、字数都按它算）。
    fn units(&self) -> Vec<u16> {
        self.info
            .value
            .as_deref()
            .unwrap_or_default()
            .encode_utf16()
            .collect()
    }

    /// 把选区换成 `text`，插入点停在新文字后面。没有选区时接在最后。
    fn replace_selection(&mut self, text: &str) {
        let units = self.units();
        let range = self.selection.unwrap_or(TextRange {
            location: units.len(),
            length: 0,
        });
        let start = range.location.min(units.len());
        let end = (range.location + range.length).min(units.len());
        let inserted: Vec<u16> = text.encode_utf16().collect();
        let mut next = units[..start].to_vec();
        next.extend_from_slice(&inserted);
        next.extend_from_slice(&units[end..]);
        self.info.value = Some(String::from_utf16_lossy(&next));
        self.selection = Some(TextRange {
            location: start + inserted.len(),
            length: 0,
        });
    }

    /// 键盘上的回车、Tab、空格、退格在这个文本框里生效（投进来的命名键落地了）。
    fn take_named_key(&mut self, key: KeyName) {
        match key {
            KeyName::Return => self.replace_selection("\n"),
            KeyName::Tab => self.replace_selection("\t"),
            KeyName::Space => self.replace_selection(" "),
            KeyName::Delete => {
                let range = self.selection.unwrap_or(TextRange {
                    location: self.units().len(),
                    length: 0,
                });
                if range.length == 0 && range.location == 0 {
                    return;
                }
                if range.length == 0 {
                    // 只删一个码元：够测「投进来的退格生效了」。
                    self.selection = Some(TextRange {
                        location: range.location - 1,
                        length: 1,
                    });
                }
                self.replace_selection("");
            }
            _ => {}
        }
    }
}

impl FakeNode {
    /// 改元素位置（屏幕坐标），模拟界面重排后同一个编号指向的元素挪了地方。
    pub fn set_frame(&self, x: f64, y: f64, width: f64, height: f64) {
        self.0.lock().unwrap().info.frame = Some(rect(x, y, width, height));
    }

    /// 改角色，模拟同一个位置的元素换了种类。
    pub fn set_role(&self, role: &str) {
        self.0.lock().unwrap().info.role = role.to_string();
    }

    /// 整组换掉子节点（读状态之间界面增删元素）。
    pub fn set_children(&self, children: Vec<FakeNode>) {
        self.0.lock().unwrap().children = children;
    }

    /// 改标题。角色与位置没变时不算失效，用来核对「核对时不看标题」。
    pub fn set_title(&self, title: &str) {
        self.0.lock().unwrap().info.title = Some(title.to_string());
    }

    /// 改每次 AX 调用的延迟，模拟读完编号表之后应用才卡住。
    pub fn set_delay(&self, delay: Duration) {
        self.0.lock().unwrap().delay = delay;
    }

    /// 让这个元素失效：之后读它都返回 `AxError::Invalid`。
    pub fn set_invalid(&self) {
        self.0.lock().unwrap().invalid = true;
    }

    /// 命中测试拿到它时判成「不在请求的窗口里」（`belongs_to_window` 回 `false`）。
    pub fn set_outside_window(&self) {
        self.0.lock().unwrap().outside_window = true;
    }

    /// 这个节点收到 AX 动作时（执行之前）调 `hook`，参数是动作名（见 `NodeData::action_hook`）。
    pub fn on_action(&self, hook: impl Fn(&str) + Send + Sync + 'static) {
        self.0.lock().unwrap().action_hook = Some(Arc::new(hook));
    }

    /// 在这个节点上执行过的 AX 动作。
    pub fn performed_actions(&self) -> Vec<String> {
        self.0.lock().unwrap().performed.clone()
    }

    /// 写过的 AXValue。
    pub fn written_values(&self) -> Vec<String> {
        self.0.lock().unwrap().written_values.clone()
    }

    /// 写过的 AXSelectedText。
    pub fn written_selected_texts(&self) -> Vec<String> {
        self.0.lock().unwrap().written_selected_texts.clone()
    }

    /// 写过的数值位置（滚动条）。
    pub fn written_numbers(&self) -> Vec<f64> {
        self.0.lock().unwrap().written_numbers.clone()
    }

    /// 现在的选区（不经 AX、不受 `selection_supported` 限制，给断言用）。
    pub fn selection_now(&self) -> Option<TextRange> {
        self.0.lock().unwrap().selection
    }

    /// 写过的选区。
    pub fn written_selections(&self) -> Vec<TextRange> {
        self.0.lock().unwrap().written_selections.clone()
    }

    /// 每次执行动作那一刻的前台（只有 `enabled_only_in_front` 的节点才记）。
    pub fn fronts_at_action(&self) -> Vec<Option<String>> {
        self.0.lock().unwrap().fronts_at_action.clone()
    }

    /// `set_focused` 被调用过几次。
    pub fn focus_writes(&self) -> usize {
        self.0.lock().unwrap().focus_writes
    }

    /// 现在的值（给断言用）。
    pub fn value_now(&self) -> Option<String> {
        self.0.lock().unwrap().info.value.clone()
    }

    /// 直接改值，不走 AX：模拟 `app.state` 建好快照之后界面上的内容又变了。
    pub fn set_value_now(&self, value: &str) {
        self.0.lock().unwrap().info.value = Some(value.to_string());
    }

    /// 让每个子节点记住父节点，`AxNode::parent` 才走得上去。
    fn link_parents(&self) {
        let children = self.0.lock().unwrap().children.clone();
        for child in children {
            child.0.lock().unwrap().parent = Some(Arc::downgrade(&self.0));
            child.link_parents();
        }
    }

    /// 这棵树里有没有 `node`。
    fn contains(&self, node: &FakeNode) -> bool {
        if Arc::ptr_eq(&self.0, &node.0) {
            return true;
        }
        let children = self.0.lock().unwrap().children.clone();
        children.iter().any(|child| child.contains(node))
    }

    /// 原始点击落到这个节点上：按配置挪插入点。
    fn take_raw_click(&self, command: bool) {
        let mut data = self.0.lock().unwrap();
        if data.page_in_background() {
            return;
        }
        let Some(index) = data.caret_on_click else {
            return;
        };
        if command && data.command_click_keeps_caret {
            return;
        }
        data.selection = Some(TextRange {
            location: index,
            length: 0,
        });
    }

    /// 键盘投进来的字落到这个节点上：值读得到、又没配 `ignores_keyboard` 时接在后面。
    fn take_typed_text(&self, text: &str) {
        let mut data = self.0.lock().unwrap();
        if data.ignores_keyboard || data.page_in_background() {
            return;
        }
        if let Some(value) = data.info.value.as_mut() {
            value.push_str(text);
        }
    }

    /// 让这个节点在收到 `AXRaise` 时往 `events` 记一条 `raise:{window_id}`。
    /// 由 `FakeSystem::with_app` 挂在每个窗口的根节点上，测试不必逐个接线。
    fn record_raises(&self, events: Arc<Mutex<Vec<String>>>, window_id: u32) {
        self.0.lock().unwrap().raise_trace = Some((events, window_id));
    }

    /// 让整棵树共用同一个焦点认领状态，并把第一个标记了焦点的节点交给调用方。
    ///
    /// 真实实现里一棵读出来的树共享一个 `FocusTarget`（见 macOS 实现），所以认领状态必须
    /// 是整棵树一份，不是每个节点一份：各自一份的话，同一个节点反复读永远报 true，
    /// 就把「一次遍历只认第一次」这个真机形状漏掉了。
    fn attach_claim(&self, claim: &Arc<AtomicBool>, focused: &mut Option<FakeNode>) {
        let children = {
            let mut data = self.0.lock().unwrap();
            data.claim = Arc::clone(claim);
            if data.info.focused && focused.is_none() {
                *focused = Some(self.clone());
            }
            data.children.clone()
        };
        for child in children {
            child.attach_claim(claim, focused);
        }
    }

    /// 树里第一个自报焦点（`self_focused`）的节点。
    fn first_self_focused(&self) -> Option<FakeNode> {
        let (mine, children) = {
            let data = self.0.lock().unwrap();
            (data.info.self_focused, data.children.clone())
        };
        if mine {
            return Some(self.clone());
        }
        children.iter().find_map(FakeNode::first_self_focused)
    }

    /// 这一轮读取里谁都不是焦点：整棵树共用的认领状态直接置成「已认领」。
    fn suppress_focus(&self) {
        self.0.lock().unwrap().claim.store(true, Ordering::SeqCst);
    }

    /// 开始新的一次读取：焦点认领重新开始（真实实现每取一次树就新问一次应用）。
    fn reset_claim(&self) {
        let children = {
            let data = self.0.lock().unwrap();
            data.claim.store(false, Ordering::SeqCst);
            data.children.clone()
        };
        for child in children {
            child.reset_claim();
        }
    }
}

/// 节点构造器：`n("AXButton").title("保存").actions(&["AXPress"]).build()`。
/// 默认 enabled = true，其余属性为空。
pub struct NodeBuilder {
    info: NodeInfo,
    children: Vec<FakeNode>,
    visible: Option<Vec<usize>>,
    delay: Duration,
    ignore_writes: bool,
    invalidates_on_action: bool,
    action_error: Option<AxError>,
    appends_selected_text: bool,
    replaces_selected_text: bool,
    selected_text_error: Option<AxError>,
    value_write_error: Option<AxError>,
    invalidates_on_value_write: bool,
    title_effect: Option<(Arc<Mutex<HashMap<u32, String>>>, u32, String)>,
    selects_on_action: Option<bool>,
    char_index: Option<CharIndex>,
    selection_supported: bool,
    selection: Option<TextRange>,
    selection_writes_ignored: bool,
    caret_on_click: Option<usize>,
    command_click_keeps_caret: bool,
    ignores_keyboard: bool,
    text_model: bool,
    late_selected_text: Option<Duration>,
    enabled_only_in_front: Option<(Arc<Mutex<Option<String>>>, String)>,
    text_extent: Option<Rect>,
    /// 逐字排版：字宽、行高、行间距。建节点时按当时的值算出行来。
    text_lines: Option<(f64, f64, f64)>,
    /// 字与字之间空的点。
    text_char_gap: f64,
    /// 零宽范围的矩形不可用（高度 0、y 在行顶）。
    text_zero_width_unusable: bool,
    /// 换行符的矩形算在下一行行首。
    text_newline_next_line: bool,
    /// `char_index_at` 一律答这个位置。
    text_char_index_override: Option<usize>,
    brings_front: Option<(Arc<Mutex<Option<String>>>, String)>,
    chromium_page: Option<(Arc<Mutex<Option<String>>>, String)>,
}

pub fn n(role: &str) -> NodeBuilder {
    NodeBuilder {
        info: NodeInfo {
            role: role.to_string(),
            enabled: true,
            ..NodeInfo::default()
        },
        children: Vec::new(),
        visible: None,
        delay: Duration::ZERO,
        ignore_writes: false,
        invalidates_on_action: false,
        action_error: None,
        appends_selected_text: false,
        replaces_selected_text: false,
        selected_text_error: None,
        value_write_error: None,
        invalidates_on_value_write: false,
        title_effect: None,
        selects_on_action: None,
        char_index: None,
        selection_supported: false,
        selection: None,
        selection_writes_ignored: false,
        caret_on_click: None,
        command_click_keeps_caret: false,
        ignores_keyboard: false,
        text_model: false,
        late_selected_text: None,
        enabled_only_in_front: None,
        text_extent: None,
        text_lines: None,
        text_char_gap: 0.0,
        text_zero_width_unusable: false,
        text_newline_next_line: false,
        text_char_index_override: None,
        brings_front: None,
        chromium_page: None,
    }
}

impl NodeBuilder {
    /// 这个容器只报这几个子元素看得见（按下标），见 `FakeNode::visible_children`。
    pub fn visible_children(mut self, indices: &[usize]) -> Self {
        self.visible = Some(indices.to_vec());
        self
    }

    pub fn title(mut self, title: &str) -> Self {
        self.info.title = Some(title.to_string());
        self
    }

    pub fn value(mut self, value: &str) -> Self {
        self.info.value = Some(value.to_string());
        self
    }

    pub fn description(mut self, description: &str) -> Self {
        self.info.description = Some(description.to_string());
        self
    }

    pub fn subrole(mut self, subrole: &str) -> Self {
        self.info.subrole = Some(subrole.to_string());
        self
    }

    pub fn actions(mut self, actions: &[&str]) -> Self {
        self.info.actions = actions.iter().map(|a| a.to_string()).collect();
        self
    }

    /// 值可写（AXValue 可设置）。
    pub fn settable(mut self) -> Self {
        self.info.value_settable = true;
        self
    }

    pub fn frame(mut self, x: f64, y: f64, width: f64, height: f64) -> Self {
        self.info.frame = Some(rect(x, y, width, height));
        self
    }

    pub fn disabled(mut self) -> Self {
        self.info.enabled = false;
        self
    }

    pub fn focused(mut self) -> Self {
        self.info.focused = true;
        self
    }

    pub fn selected(mut self) -> Self {
        self.info.selected = true;
        self
    }

    pub fn selected_text(mut self, text: &str) -> Self {
        self.info.selected_text = Some(text.to_string());
        self
    }

    pub fn delay(mut self, delay: Duration) -> Self {
        self.delay = delay;
        self
    }

    /// 写进去不生效：回读还是旧值，用来造「动作做了但核对不上」的元素。
    pub fn ignore_writes(mut self) -> Self {
        self.ignore_writes = true;
        self
    }

    /// 执行动作后元素就失效：用来造「动作做了、事后核对读不到」的情况。
    pub fn invalidates_on_action(mut self) -> Self {
        self.invalidates_on_action = true;
        self
    }

    /// 执行动作时系统一律返回这个错误：`AxError::Other(-25205)` 是「属性不支持」，
    /// `AxError::Other(-25206)` 是「动作不支持」，`AxError::Invalid` 是元素已失效。
    pub fn action_fails(mut self, error: AxError) -> Self {
        self.action_error = Some(error);
        self
    }

    /// 写选中文字时接在已有内容后面，不覆盖原有内容。
    pub fn appends_selected_text(mut self) -> Self {
        self.appends_selected_text = true;
        self
    }

    /// 写选中文字时只替换 `selected_text` 那一段，前后的内容保留。
    /// 用来造「选中长文字换成短文字」的输入框。
    pub fn replaces_selected_text(mut self) -> Self {
        self.replaces_selected_text = true;
        self
    }

    /// 写 AXSelectedText 一律失败：模拟只读文本框不支持这条写路径，
    /// 服务层应当退到写 AXValue（或按不可写拒绝）。
    pub fn selected_text_fails(mut self, error: AxError) -> Self {
        self.selected_text_error = Some(error);
        self
    }

    /// 写 AXValue 时报错，但副作用照做（除非另配 `.ignore_writes()`）：
    /// 模拟真机上「AX 返回码不可靠，报错却实际写进去了」。
    pub fn set_value_fails(mut self, error: AxError) -> Self {
        self.value_write_error = Some(error);
        self
    }

    /// 写完 AXValue 之后元素就失效：模拟元素在写值之后被界面刷新掉，
    /// 之后连回读都读不到（`info()` 返回 `AxError::Invalid`）。
    pub fn invalidates_on_value_write(mut self) -> Self {
        self.invalidates_on_value_write = true;
        self
    }

    /// 执行动作时把 `selected` 改成给定值：模拟「系统报属性不支持，
    /// 但勾选状态实际变了」。副作用先于错误码生效，与 `changes_window_title` 同理。
    pub fn selects_on_action(mut self, selected: bool) -> Self {
        self.selects_on_action = Some(selected);
        self
    }

    /// 执行动作时把 `window_id` 的标题改成 `title`：模拟「系统报错，但界面真的动了」。
    /// `titles` 用 `FakeSystem::window_titles`，两边共享同一份，`windows()` 读到的才是新标题。
    pub fn changes_window_title(
        mut self,
        titles: Arc<Mutex<HashMap<u32, String>>>,
        window_id: u32,
        title: &str,
    ) -> Self {
        self.title_effect = Some((titles, window_id, title.to_string()));
        self
    }

    /// `char_index_at` 换算出第 `index` 个字。不配就是换算不了。
    pub fn char_index(mut self, index: usize) -> Self {
        self.char_index = Some(CharIndex::Fixed(index));
        self
    }

    /// 按横坐标换算字符位置：每个字宽 `width` 点，从节点左边算起。
    pub fn chars_every(mut self, width: f64) -> Self {
        self.char_index = Some(CharIndex::Every(width));
        self
    }

    /// 写 AXSelectedText 报错，过 `lag` 之后文字照样接到值后面。
    pub fn late_selected_text(mut self, lag: Duration) -> Self {
        self.late_selected_text = Some(lag);
        self
    }

    /// 文字实际占的矩形（屏幕坐标）。点在它下面时 `char_index_at` 给 0（实机现象）。
    pub fn text_extent(mut self, x: f64, y: f64, width: f64, height: f64) -> Self {
        self.text_extent = Some(rect(x, y, width, height));
        self
    }

    /// 多行文字的逐字排版：从节点左上角起，每个字宽 `char_width`，每行高 `line_height`，
    /// 行与行之间再空 `line_gap`，按值里的 `\n` 分行。
    ///
    /// 配了它以后 `char_index_at` 答「落在哪一行的第几个字」，行间空白这类不在任何一行里的
    /// 地方给 0（实机 `AXRangeForPosition` 的行为）；`bounds_for_range` 按键给矩形。
    pub fn text_lines(mut self, char_width: f64, line_height: f64, line_gap: f64) -> Self {
        self.text_lines = Some((char_width, line_height, line_gap));
        self
    }

    /// 同 `text_lines`，但字与字之间再空 `char_gap` 点。用来造「点落在字与字之间的空隙」。
    pub fn text_lines_spaced(
        mut self,
        char_width: f64,
        line_height: f64,
        line_gap: f64,
        char_gap: f64,
    ) -> Self {
        self.text_lines = Some((char_width, line_height, line_gap));
        self.text_char_gap = char_gap;
        self
    }

    /// 零宽 `AXBoundsForRange` 返回高度 0、y 在行顶的空矩形：真机上它判断不了点在哪一行，
    /// 点在本行内部时旧实现会退到二分、落到本行末尾。
    pub fn zero_width_bounds_unusable(mut self) -> Self {
        self.text_zero_width_unusable = true;
        self
    }

    /// 换行符的矩形算在下一行行首：文本以换行结尾时，点在结尾空行会命中它，
    /// 旧实现会把插入点放到换行前一个位置。
    pub fn newline_belongs_to_next_line(mut self) -> Self {
        self.text_newline_next_line = true;
        self
    }

    /// `char_index_at` 一律答这个位置：模拟别的应用在行间空白答「下一行的字」，
    /// 旧实现会因此选错行。
    pub fn char_index_override(mut self, index: usize) -> Self {
        self.text_char_index_override = Some(index);
        self
    }

    /// 元素自己报 `AXFocused` = true（网页里 DOM 焦点所在的那个）。与 `focused`（应用级焦点）分开。
    pub fn self_focused(mut self) -> Self {
        self.info.self_focused = true;
        self
    }

    /// Chromium 内核应用里的网页元素：`bundle` 不在前台时写 AX 假成功、定向发键不插字、
    /// 点击不更新选区（`front` 用 `FakeSystem::frontmost`）。
    pub fn chromium_page(mut self, front: Arc<Mutex<Option<String>>>, bundle: &str) -> Self {
        self.chromium_page = Some((front, bundle.to_string()));
        self
    }

    /// 执行动作时把 `bundle` 带到前台（`front` 用 `FakeSystem::frontmost`）。
    pub fn brings_app_front(mut self, front: Arc<Mutex<Option<String>>>, bundle: &str) -> Self {
        self.brings_front = Some((front, bundle.to_string()));
        self
    }

    /// 只有 `bundle` 在前台时才启用（`front` 用 `FakeSystem::frontmost`）。
    pub fn enabled_only_in_front(
        mut self,
        front: Arc<Mutex<Option<String>>>,
        bundle: &str,
    ) -> Self {
        self.enabled_only_in_front = Some((front, bundle.to_string()));
        self
    }

    /// 读得到选区，插入点在第 `location` 个字（长度 0）。
    pub fn caret(self, location: usize) -> Self {
        self.selection_range(location, 0)
    }

    /// 读得到选区，当前选区是 `location` 起 `length` 个字。
    pub fn selection_range(mut self, location: usize, length: usize) -> Self {
        self.selection_supported = true;
        self.selection = Some(TextRange { location, length });
        self
    }

    /// 写选区报成功、回读却没变。
    pub fn selection_writes_ignored(mut self) -> Self {
        self.selection_writes_ignored = true;
        self
    }

    /// 原始点击落在这里时插入点移到第 `index` 个字。
    pub fn caret_on_click(mut self, index: usize) -> Self {
        self.caret_on_click = Some(index);
        self
    }

    /// 带 Cmd 的原始点击不动插入点（旧版文本框），不带 Cmd 的才动。
    pub fn command_click_keeps_caret(mut self) -> Self {
        self.command_click_keeps_caret = true;
        self
    }

    /// 键盘投进来的字不落到这里。
    pub fn ignores_keyboard(mut self) -> Self {
        self.ignores_keyboard = true;
        self
    }

    /// 按选区编辑文字：写 AXSelectedText 替换选区。
    /// 选区要另用 `caret` / `selection_range` 给。
    pub fn edits_at_caret(mut self) -> Self {
        self.text_model = true;
        self
    }

    /// 挂一个已经建好的节点（测试要留着它的句柄在事后改它、看它的记录）。
    pub fn node(mut self, node: FakeNode) -> Self {
        self.children.push(node);
        self
    }

    pub fn child(mut self, child: NodeBuilder) -> Self {
        self.children.push(child.build());
        self
    }

    pub fn children(mut self, children: impl IntoIterator<Item = NodeBuilder>) -> Self {
        self.children
            .extend(children.into_iter().map(NodeBuilder::build));
        self
    }

    pub fn build(self) -> FakeNode {
        // 排版按建节点那一刻的值算出来：值之后再改（打字）不影响这一份。
        let layout = self.text_lines.map(|(char_width, line_height, line_gap)| {
            TextLines::new(
                &self.info,
                char_width,
                line_height,
                line_gap,
                self.text_char_gap,
                self.text_zero_width_unusable,
                self.text_newline_next_line,
                self.text_char_index_override,
            )
        });
        FakeNode(Arc::new(Mutex::new(NodeData {
            info: self.info,
            children: self.children,
            visible: self.visible,
            delay: self.delay,
            ignore_writes: self.ignore_writes,
            invalid: false,
            invalidates_on_action: self.invalidates_on_action,
            action_error: self.action_error,
            appends_selected_text: self.appends_selected_text,
            replaces_selected_text: self.replaces_selected_text,
            selected_text_error: self.selected_text_error,
            value_write_error: self.value_write_error,
            invalidates_on_value_write: self.invalidates_on_value_write,
            title_effect: self.title_effect,
            selects_on_action: self.selects_on_action,
            raise_trace: None,
            performed: Vec::new(),
            written_values: Vec::new(),
            written_selected_texts: Vec::new(),
            written_numbers: Vec::new(),
            claim: Arc::new(AtomicBool::new(false)),
            parent: None,
            outside_window: false,
            char_index: self.char_index,
            selection_supported: self.selection_supported,
            selection: self.selection,
            selection_writes_ignored: self.selection_writes_ignored,
            written_selections: Vec::new(),
            focus_writes: 0,
            caret_on_click: self.caret_on_click,
            command_click_keeps_caret: self.command_click_keeps_caret,
            ignores_keyboard: self.ignores_keyboard,
            text_model: self.text_model,
            late_selected_text: self.late_selected_text,
            enabled_only_in_front: self.enabled_only_in_front,
            fronts_at_action: Vec::new(),
            text_extent: self.text_extent,
            layout,
            brings_front: self.brings_front,
            chromium_page: self.chromium_page,
            action_hook: None,
        })))
    }
}

pub fn rect(x: f64, y: f64, width: f64, height: f64) -> Rect {
    Rect {
        x,
        y,
        width,
        height,
    }
}

/// 一个可按的按钮。
pub fn button(title: &str) -> NodeBuilder {
    n("AXButton").title(title).actions(&["AXPress"])
}

/// 窗口节点，位置与 `window_info` 的默认位置一致。
pub fn window_node() -> NodeBuilder {
    n("AXWindow")
        .title("报告.txt")
        .frame(100.0, 200.0, 800.0, 600.0)
}

/// 标准的文档窗口。裁剪后应有 6 个编号元素：保存、取消、侧栏、下载、文稿、正文。
/// 其中两层空分组、一个空的滚动区域与一张没有说明的图片应被去掉。
pub fn document_tree() -> FakeNode {
    window_node()
        .child(
            n("AXGroup").child(
                n("AXGroup")
                    .child(button("保存").frame(150.0, 260.0, 80.0, 30.0))
                    .child(button("取消")),
            ),
        )
        .child(
            n("AXGroup")
                .title("侧栏")
                .child(n("AXStaticText").value("下载"))
                .child(n("AXStaticText").value("文稿")),
        )
        .child(
            n("AXScrollArea").child(
                n("AXTextArea")
                    .value("正文内容")
                    .focused()
                    .selected_text("内容"),
            ),
        )
        .child(n("AXImage"))
        .build()
}

/// 窗口下平铺 `count` 个按钮，标题 `{prefix}{序号:03}`，每个节点读一次睡 `delay`。
pub fn flat_window(prefix: &str, count: usize, delay: Duration) -> FakeNode {
    window_node()
        .children((1..=count).map(|i| button(&format!("{prefix}{i:03}")).delay(delay)))
        .build()
}

// ---------- 假系统 ----------

pub struct FakeWindow {
    pub info: WindowInfo,
    pub root: FakeNode,
    /// 取窗口根节点前要等多久（模拟给 Chromium 应用开 AX 开关后等它建树）。
    /// 守规矩：最多等到截止，等不完也照样把根节点交出去，由服务层看截止。
    pub root_delay: Duration,
    /// 窗口层（`CGWindowLayer`）：0 是普通窗口，20 是程序坞铺满屏幕的那一层。
    /// `window()` 建出来是 0，用 `at_layer` 改。
    pub layer: i64,
    /// 面板窗口（提醒框、独立的打开/存储面板）：raise 之后能成为应用的焦点窗口，但成不了主窗口。
    /// `window()` 建出来不是，用 `into_panel` 改。
    pub panel: bool,
}

pub struct FakeApp {
    pub bundle_id: String,
    pub name: String,
    /// 在运行时的进程号；`None` 表示已安装但没运行。
    pub pid: Option<i32>,
    /// 是否在三个应用目录里（算作已安装）。从别处运行的应用为 false。
    pub installed: bool,
    pub windows: Vec<FakeWindow>,
    /// 应用的菜单栏根节点（`AXMenuBar`）。菜单栏挂在应用上，窗口树里没有它，
    /// `window_root` 拿不到；由 `FakeApp::with_menu_bar` 挂上。
    pub menu_bar: Option<FakeNode>,
    /// 没运行时启动它会发生什么；`None` 表示假系统不模拟启动它（`launch_app` 回失败）。
    pub launch: Option<FakeLaunch>,
}

/// 假系统里「启动一个没运行的应用」的剧本。
pub struct FakeLaunch {
    /// 启动之后的进程号。
    pub pid: i32,
    /// 进程起来之后窗口多久才出现。`None` = 一直没有窗口（只有菜单栏的后台应用）。
    pub window_delay: Option<Duration>,
    /// 窗口出现之前读窗口列表回这个错误（应用还在启动时 AX 答不上来）；`None` 表示回空列表。
    pub window_read_error: Option<SystemError>,
    /// 进程起来之后多久退出；`None` 表示不退出。
    pub exit_after: Option<Duration>,
}

pub fn window_info(window_id: u32, main: bool) -> WindowInfo {
    WindowInfo {
        window_id,
        title: Some(format!("窗口 {window_id}")),
        main,
        focused: main,
        minimized: false,
        on_screen: true,
        frame: rect(100.0, 200.0, 800.0, 600.0),
    }
}

/// 已安装且在运行的应用。
pub fn app(bundle_id: &str, name: &str, pid: i32, windows: Vec<FakeWindow>) -> FakeApp {
    FakeApp {
        bundle_id: bundle_id.to_string(),
        name: name.to_string(),
        pid: Some(pid),
        installed: true,
        windows,
        menu_bar: None,
        launch: None,
    }
}

/// 已安装但没在运行的应用。
pub fn installed_app(bundle_id: &str, name: &str) -> FakeApp {
    FakeApp {
        bundle_id: bundle_id.to_string(),
        name: name.to_string(),
        pid: None,
        installed: true,
        windows: Vec::new(),
        menu_bar: None,
        launch: None,
    }
}

/// 没在运行、能被启动的应用：启动后进程号是 `pid`，窗口过 `window_delay` 才出现。
pub fn launchable_app(
    bundle_id: &str,
    name: &str,
    pid: i32,
    windows: Vec<FakeWindow>,
    window_delay: Option<Duration>,
) -> FakeApp {
    FakeApp {
        windows,
        launch: Some(FakeLaunch {
            pid,
            window_delay,
            window_read_error: None,
            exit_after: None,
        }),
        ..installed_app(bundle_id, name)
    }
}

/// 在运行、但不在三个应用目录里的应用（如从「下载」直接打开的）。
pub fn running_only_app(bundle_id: &str, name: &str, pid: i32) -> FakeApp {
    FakeApp {
        bundle_id: bundle_id.to_string(),
        name: name.to_string(),
        pid: Some(pid),
        installed: false,
        windows: Vec::new(),
        menu_bar: None,
        launch: None,
    }
}

impl FakeApp {
    /// 给这个应用挂一个菜单栏树（`app.menu` 的根）。
    pub fn with_menu_bar(mut self, menu_bar: FakeNode) -> Self {
        self.menu_bar = Some(menu_bar);
        self
    }
}

pub fn window(window_id: u32, main: bool, root: FakeNode) -> FakeWindow {
    FakeWindow {
        info: window_info(window_id, main),
        root,
        root_delay: Duration::ZERO,
        layer: 0,
        panel: false,
    }
}

impl FakeWindow {
    /// 这个窗口在第 `layer` 层。
    pub fn at_layer(mut self, layer: i64) -> Self {
        self.layer = layer;
        self
    }

    /// 这是个面板窗口：raise 之后成为焦点窗口，主窗口不变。
    pub fn into_panel(mut self) -> Self {
        self.panel = true;
        self
    }
}

/// raise 在流水里的记录。窗口号带上，才能确认 raise 的是被请求的那个窗口。
/// 假系统与各测试文件共用这一处，避免格式改了而两边的断言都没跟着红。
pub fn raised(window_id: u32) -> String {
    format!("raise:{window_id}")
}

pub const TEXTEDIT: &str = "com.apple.TextEdit";
/// 文本编辑的文档窗口号。
pub const DOC_WINDOW: u32 = 11;

/// 正在运行的文本编辑，一个主窗口（`DOC_WINDOW`），内容是 `document_tree`。
pub fn textedit() -> FakeApp {
    app(
        TEXTEDIT,
        "文本编辑",
        501,
        vec![window(DOC_WINDOW, true, document_tree())],
    )
}

/// 假截图的内容：写明是哪个窗口的第几张，这样读回文件就能核对「内容是这个窗口」。
pub fn fake_jpeg(window_id: u32, shot: u32) -> Vec<u8> {
    let mut jpeg = vec![0xFF, 0xD8];
    jpeg.extend_from_slice(format!("window={window_id};shot={shot}").as_bytes());
    jpeg.extend_from_slice(&[0xFF, 0xD9]);
    jpeg
}

/// 假系统默认的截图目录所在的临时目录，假系统丢弃时删掉，测试不在系统临时目录里留东西。
///
/// 要核对「退出时清空目录」的测试不能用它：服务退出时假系统跟着丢弃，目录反正会没，
/// 那样的断言永远为真。那类测试用 `FakeSystem::with_screenshot_dir` 指向自己管的目录。
struct ScratchDir(PathBuf);

impl ScratchDir {
    fn new() -> ScratchDir {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let n = NEXT.fetch_add(1, Ordering::Relaxed);
        ScratchDir(std::env::temp_dir().join(format!("cu-shots-{}-{n}", std::process::id())))
    }
}

impl Drop for ScratchDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// 目录里的文件名，排好序。目录不存在算空：清空目录时连目录一起删也算清空。
pub fn files_in(dir: &Path) -> Vec<String> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut names: Vec<String> = entries
        .map(|entry| {
            entry
                .expect("读目录项")
                .file_name()
                .to_string_lossy()
                .into_owned()
        })
        .collect();
    names.sort();
    names
}

/// 在 `within` 内反复检查，条件成立返回 true。
pub fn wait_for(within: Duration, mut condition: impl FnMut() -> bool) -> bool {
    let deadline = Instant::now() + within;
    loop {
        if condition() {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(Duration::from_millis(2));
    }
}

/// 在截图目录里放一个文件，当作残留或正在用的截图。返回它的路径。
pub fn plant_screenshot(dir: &Path) -> PathBuf {
    std::fs::create_dir_all(dir).expect("建截图目录");
    let path = dir.join("window-1-1.jpg");
    std::fs::write(&path, fake_jpeg(1, 1)).expect("写截图");
    path
}

/// 命中测试时系统回什么：不配就照旧在窗口树里找（见 `FakeSystem::hit_override`）。
#[derive(Clone)]
pub enum FakeHit {
    /// 系统命中检测返回这个节点：它不在窗口树里（如「打开」面板底部一个隐藏的附属窗口里的弹出按钮，
    /// 压在「取消」上，实机的命中检测返回它）。
    Node(FakeNode),
    /// 系统层已经归类成「这一点没有可用元素」：`element_at_position` 直接回 `Ok(None)`。
    /// 企业微信会议卡片上的按钮不在 AX 树上，就是这个样子（接口约定见 `System::element_at_position`）。
    Nothing,
    /// 模拟实机拿到的原始结果：AX 返回码 `code`，命中元素属于 `hit_pid`（`None` = 没拿到元素或
    /// 读不出进程号）。与实机走同一条归类规则 `classify_hit`：用命中元素时照旧在树里找，
    /// 没有可用元素回 `Ok(None)`，超时与缺权限原样回错误。
    Code { code: i32, hit_pid: Option<i32> },
}

/// 假系统。默认两项权限都有、没有应用、没有父进程关系。
pub struct FakeSystem {
    /// 命中测试的结果。`None`（默认）照旧在窗口树里找；用 `Arc` 是为了能在读完状态之后再改。
    pub hit_override: Arc<Mutex<Option<FakeHit>>>,
    /// 直接给定「含住这一点的窗口」（从前往后），任何一点都回它；`None`（默认）按各应用窗口的位置算。
    /// 给「请求的窗口不在这一点上」（如不在当前屏幕上）这类按位置造不出来的情形用。
    pub windows_at_point_override: Arc<Mutex<Option<Vec<WindowAtPoint>>>>,
    pub os_version: String,
    pub can_capture: bool,
    pub permissions: PermissionsStatus,
    pub apps: Vec<FakeApp>,
    /// 子进程号 → 父进程号。
    pub parents: HashMap<i32, i32>,
    /// 最近一次截图请求的长边上限，用来核对默认值。
    pub last_max_edge: Arc<Mutex<Option<u32>>>,
    /// 截过几张图，`fake_jpeg` 的第二个参数用它，每张内容都不同。
    pub capture_count: Arc<Mutex<u32>>,
    /// 截图文件放在哪。默认在 `_scratch` 下面，还不存在，由被测代码建。
    pub screenshot_dir: PathBuf,
    _scratch: ScratchDir,
    /// 发起启动之后过多久进程才起来。`launch_app` 本身不等它，和真实系统的 `open` 一样。
    pub launch_delay: Duration,
    /// 发起过启动的应用：进程号 → 发起的时刻。进程、窗口什么时候出现都从这个时刻算。
    pub launched: Arc<Mutex<HashMap<i32, Instant>>>,
    /// `launch_app` 被调用过几次。
    pub launch_calls: Arc<Mutex<usize>>,
    /// `frontmost_app` 被调用过几次：后台监视结束后它就不再增加。
    pub front_reads: Arc<Mutex<usize>>,
    /// 截一张图要多久。不看 `deadline`：模拟截图返回时已过截止的情况。
    pub capture_delay: Duration,
    /// 最近一次启动、截图收到的截止时刻，用来核对它不晚于请求截止。
    pub last_launch_deadline: Arc<Mutex<Option<Instant>>>,
    pub last_capture_deadline: Arc<Mutex<Option<Instant>>>,
    pub last_window_root_deadline: Arc<Mutex<Option<Instant>>>,
    /// `window_root` 被调用过几次。raise 要先取窗口根节点，激活路径上不该在
    /// 「应用没在运行」「窗口不存在」时调它。
    pub window_root_calls: Arc<Mutex<usize>>,
    /// 窗口还在、但取不到它的根节点：模拟 raise 降级的那条路径（应用正在建树、
    /// 窗口树刚被拆除）。打开后 `window_root` 一律回 `WindowUnavailable`，
    /// 窗口本身仍然可查——用来验「取根失败不影响激活」。
    pub root_unavailable: bool,
    /// 收到过 `restore_window` 的窗口号，按顺序。
    pub restored_windows: Arc<Mutex<Vec<u32>>>,
    /// 最近一次命中测试问的屏幕坐标。
    pub last_hit_point: Arc<Mutex<Option<Point>>>,
    /// 截图时报「缺屏幕录制权限」，而 `permissions` 仍说已授权：模拟运行中被撤销授权。
    pub capture_permission_missing: bool,
    /// `note_screenshot_permission_missing` 被调用过几次（服务层该调的时候要调）。
    pub screenshot_permission_missing_notes: Arc<Mutex<usize>>,
    /// 是否要求重启。真实系统由「运行中才授权」或「运行中撤销」置位；
    /// 测试里既可以经记录点置位，也可以用 `requiring_restart` 一开始就要求。
    pub restart_required: Arc<Mutex<bool>>,
    /// 窗口标题的当前值：`windows()` 返回的标题以这里为准。
    /// 动作节点经 `changes_window_title` 往这里写，模拟「系统报错但界面动了」。
    pub window_titles: Arc<Mutex<HashMap<u32, String>>>,
    /// 「取消最小化」之后再回读几次仍然是最小化。真实系统里恢复是异步的，
    /// 写完立刻读到的还是「仍最小化」；0 表示一读完就是已恢复，`usize::MAX` 表示永远不恢复。
    pub restore_lag_reads: usize,
    /// 每个窗口在恢复之后被 `windows()` 读过几次，用来判断 `restore_lag_reads` 走到哪一步。
    pub restore_reads: Arc<Mutex<HashMap<u32, usize>>>,
    /// 系统处于安全输入状态（`IsSecureEventInputEnabled`）：这时任何键盘写都不做。
    pub secure_input: bool,
    /// `windows(pid)` 被调用过几次：等窗口恢复时不该每轮枚举全部窗口。
    pub windows_calls: Arc<Mutex<usize>>,
    /// `window_minimized(pid, window_id)` 被调用过几次：等恢复要问的是它。
    pub window_minimized_calls: Arc<Mutex<usize>>,
    /// 模拟实机现象：**窗口最小化时单窗口查询拿不到它**，只能靠全量枚举找到。
    /// 打开后 `window_minimized_single` 对最小化窗口返回 `None`，逼服务层走退回路径。
    pub single_window_blind: bool,
    /// 收到过 `activate_app` 的进程号，按顺序。
    pub activated_pids: Arc<Mutex<Vec<i32>>>,
    /// 当前的系统前台应用包名。
    pub frontmost: Arc<Mutex<Option<String>>>,
    /// 激活请求是否真的生效。为假时模拟「系统拒绝了激活」，前台永远不变成目标。
    pub activate_takes_effect: bool,
    /// 激活请求发出后，回读几次前台才反映出来。0 表示下一次回读就是目标。
    pub activate_lag_reads: usize,
    /// 激活之后回读过几次前台。
    pub activation_reads: Arc<Mutex<usize>>,
    /// 已发出、还没反映到前台上的激活目标。
    pub pending_activation: Arc<Mutex<Option<String>>>,
    /// 模拟 NSWorkspace 的前台缓存滞后：为 `Some` 时 `frontmost_app` 一直回这个包名，只有
    /// `frontmost_app_now`（同步问系统）看得到真实的前台。实机上这份缓存要等主线程的 run loop
    /// 收到通知才更新，冷启动的应用跳上来后要几十毫秒才读得到。
    pub stale_workspace_front: Option<String>,
    /// 每次列运行中的应用要多久（`running_apps`，`running_app` 也经过它）。实机上冷启动的目标
    /// 跳上来的那一刻，遍历 NSWorkspace 的应用列表要 46～76 毫秒。
    pub running_apps_delay: Duration,
    /// 同步查询认不出包名的应用：前台是它时 `frontmost_app_now` 只给进程号、包名为空。
    /// 实机上冷启动的进程会在 LaunchServices 登记好之前就成为前台，这时只查得到进程号。
    pub nameless_front: Arc<Mutex<Option<String>>>,
    /// 恢复与激活的**先后顺序**。两个动作各有自己的记录，但「先恢复再激活」这个
    /// 要求只能靠一条按时间排的流水验证——分开断言两个列表时，反过来写也照样全绿。
    pub events: Arc<Mutex<Vec<String>>>,
    /// 用户最近一次**外部**键鼠输入过了多少秒（`user_input_recent` 的判据来源）。
    /// 默认 `f64::INFINITY`：用户一直没碰过键盘鼠标。
    pub idle: Arc<Mutex<f64>>,
    /// 用户最近一次**外部鼠标**输入（移动、拖动、按下抬起、滚轮）过了多少秒（`user_mouse_recent` 的判据来源）。
    /// 默认 `f64::INFINITY`。鼠标输入也是键鼠输入：`with_mouse_idle` 与 `UserHands` 的鼠标输入会连带刷新 `idle`，
    /// 反过来只动 `idle`（`with_idle`，用户在敲键盘）不碰它。
    pub mouse_idle: Arc<Mutex<f64>>,
    /// 鼠标键此刻是不是按着（`mouse_button_down` 的判据来源）。默认没按着。
    pub mouse_button_down: Arc<Mutex<bool>>,
    /// 每个进程最后一次被用户操作的时刻（`last_app_interaction` 的判据来源）。
    /// 测试直接喂时刻（`with_app_interaction`），或经 `user_input` 按真实规则（`input_target`）记下。
    pub app_interactions: Arc<Mutex<HashMap<i32, Instant>>>,
    /// `post_text` **尝试过**的流水，含失败。用来证明「真的走到了第 3 层键盘退路」，
    /// 以及反证「AX 还能写的时候压根没试键盘」——只看 `posted_texts` 的话，
    /// 「投递失败后换了别的路」与「压根没投递」都可能是空的。
    pub text_attempts: Arc<Mutex<Vec<(i32, String)>>>,
    /// `post_text` 真的投出去的流水。
    pub posted_texts: Arc<Mutex<Vec<(i32, String)>>>,
    /// `post_key` 真的投出去的流水。
    pub posted_keys: Arc<Mutex<Vec<(i32, KeyName, Vec<KeyModifier>)>>>,
    /// 定向投的回车、Tab、空格、退格（不带修饰键）落进焦点元素。默认不落：修复前实机上新建的
    /// 文档窗口就是这样（键投进进程却被丢掉），现在代表投了键回读没变的情形。
    named_keys_land: bool,
    /// `post_key_global` 真的投出去的流水。与 `posted_keys` 分开记：这是两条不同性质的
    /// 通道，混在一起就验不出「组合键到底走了哪条」。
    pub posted_global_keys: Arc<Mutex<Vec<(KeyName, Vec<KeyModifier>)>>>,
    /// `move_mouse` **尝试过**的流水（含失败）：合成光标移动的落点，屏幕坐标。
    pub moved_mouse: Arc<Mutex<Vec<Point>>>,
    /// `warp_cursor` **尝试过**的流水（含失败）：光标瞬移的落点，屏幕坐标。瞬移不发事件，与 `moved_mouse` 分开记。
    pub warped_cursor: Arc<Mutex<Vec<Point>>>,
    /// `warp_cursor` 一律失败。
    pub warp_cursor_fails: bool,
    /// `cursor_position` 读不到（`None`）。
    pub cursor_unreadable: bool,
    /// `drag_mouse` **尝试过**的流水（含失败），只记起止。步数与间隔在平台层，假系统看不到。
    pub dragged_mouse: Arc<Mutex<Vec<(Point, Point)>>>,
    /// `scroll_wheel` **尝试过**的流水（含失败）：（落点、dx、dy）。
    pub wheeled: Arc<Mutex<Vec<(Point, i32, i32)>>>,
    /// 移动光标一律失败。
    pub move_mouse_fails: bool,
    /// 拖拽一律失败：模拟投递途中出错（真机上是补发抬起后回错误的那条路）。
    pub drag_mouse_fails: bool,
    /// 合成滚轮一律失败。
    pub scroll_wheel_fails: bool,
    /// 投递文字一律失败：模拟应用拒收键盘输入（Chromium 系、进程刚退出）。
    pub post_text_fails: bool,
    /// 投递按键一律失败。
    pub post_key_fails: bool,
    /// `menu_bar_root` 被调用过几次：不该取菜单栏时它要留 0。
    pub menu_bar_calls: Arc<Mutex<usize>>,
    /// 应用此刻的键盘焦点元素（`AXFocusedUIElement`）。`None` 表示应用没有焦点元素。
    ///
    /// 与 `info().focused` 分开：那一份是「这一轮遍历里认领到的第一个」，会随遍历用掉；
    /// 这一份是**现在**问系统得到的答案，可以在运行中随时挪走，用来验判据问的是不是此刻。
    pub focus: Arc<Mutex<Option<FakeNode>>>,
    /// 取窗口根节点时返回的错误，优先于 `root_unavailable`。用 `Arc` 是因为它要在
    /// `app.state` 建表之后才设置（建表本身也要取根节点），并且要按失败种类分别验。
    pub window_root_error: Arc<Mutex<Option<SystemError>>>,

    // ---------- 后台原始投递与自动短抢前台 ----------
    /// 投出去的原始点击，连同投递那一刻的前台包名。
    pub raw_clicks: Arc<Mutex<Vec<(RawClick, Option<String>)>>>,
    /// 原始点击一律失败。
    pub raw_click_fails: bool,
    /// 原始点击之后目标弹出菜单（第 101 层窗口）。
    pub raw_click_opens_menu: bool,
    /// 定向发 Esc 能关掉菜单。默认能。
    pub escape_closes_menu: bool,
    /// 此刻开着第 101 层窗口的进程。
    pub menus_open: Arc<Mutex<HashSet<i32>>>,
    /// 投出去的后台滚轮，连同那一刻的前台包名。
    pub raw_wheels: Arc<Mutex<Vec<(RawWheel, Option<String>)>>>,
    /// 后台滚轮一律失败。
    pub raw_wheel_fails: bool,
    /// 全局投递的文字。
    pub global_texts: Arc<Mutex<Vec<String>>>,
    /// 系统剪贴板里的纯文本。`clipboard_text` 读它。
    pub clipboard: Arc<Mutex<Option<String>>>,
    /// 写进剪贴板的流水，按顺序：粘贴时据此核对「写入 → 按键 → 恢复」的次序。
    pub clipboard_writes: Arc<Mutex<Vec<Option<String>>>>,
    /// 写剪贴板一律失败：模拟剪贴板被别的进程占着。
    pub set_clipboard_fails: bool,
    /// 此刻是不是在暂扣用户输入。
    pub holding: Arc<Mutex<bool>>,
    /// 暂扣与放回的时刻，按顺序：`("hold", 时刻)`、`("release", 时刻)`。
    pub hold_log: Arc<Mutex<Vec<(&'static str, Instant)>>>,
    /// 系统光标的屏幕坐标。`move_mouse` 与 `drag_mouse` 会改它。
    pub cursor: Arc<Mutex<Point>>,
    /// 前台应用开着菜单、弹出框或正在组字。
    pub front_busy: Arc<Mutex<bool>>,
    /// 输入监视记下的切应用信号。
    pub switch_signals: Arc<Mutex<SwitchSignals>>,
    /// 用户最近一次动鼠标的时刻（不是服务层投的移动）。测试在悬停停留中途写它，模拟用户动了鼠标。
    pub user_mouse_moved_at: Arc<Mutex<Option<Instant>>>,
    /// Chromium 内核的进程。
    pub chromium_pids: HashSet<i32>,
    /// 列窗口前做过的准备，按顺序：`(进程号, 是不是真的等了建树)`。
    pub window_prepares: Arc<Mutex<Vec<(i32, bool)>>>,
    /// 已经列过窗口、做过准备的进程（与真实实现的 `prepared` 缓存同一语义）。
    prepared_apps: Arc<Mutex<HashSet<i32>>>,
    /// Chromium 应用在准备之前 AX 树是空的：`windows()` 返回空列表。
    /// 复现「准备只在 `window_root` 里做，列窗口永远走不到那一步」的死循环。
    pub chromium_blind_until_prepared: bool,
    /// 一次拖拽要多久（模拟投递慢到超过暂扣上限）。
    pub drag_delay: Duration,
    /// 原始点击投出去之后还要多久才返回（模拟短抢里点已经投出、暂扣却先到了上限）。
    /// 记账与弹菜单在等之前做完：这一下算已经投出去了。默认不等。
    pub raw_click_delay: Duration,
    /// 窗口根节点收到 `AXRaise` 后，`windows()` 里那个窗口就成了应用的主窗口。默认不会。
    pub raise_makes_main: bool,
    /// 只有定向按键（`post_key`）失败，全局按键照常：模拟「定向发不进去、短抢后能发」。
    pub post_key_directed_fails: bool,
    /// 拖拽进行中用户动了鼠标：`drag_mouse` 中止并返回 `UserInterrupted`。
    pub drag_interrupted_by_user: bool,
    /// 落点上压着别的窗口：`topmost_window_at` 一律回这个窗口号。`None` 时按前台应用的窗口算。
    pub covering_window: Arc<Mutex<Option<u32>>>,
    /// 系统分词的结果（UTF-16 范围）。为空时按「字母数字连成一串」分。
    pub word_ranges: Vec<TextRange>,
    /// 各显示器的范围。默认一块 1920 × 1080。
    pub displays: Vec<Rect>,
    /// 焦点跟着主窗口走：读不是主窗口的窗口时，树里没有焦点元素（应用的键盘焦点在主窗口里）。
    /// 默认关：已有用例里第二个窗口的焦点元素照样读得到。
    pub focus_follows_main: bool,
    /// 激活一个有窗口的应用（短抢时的目标）之后，它的窗口过这么久才升到最上层；之前落点上
    /// 最上层是用户的窗口（`USER_TOP_WINDOW`）。默认 0。
    pub layer_up_lag: Duration,
    /// 还前台（激活没有窗口的用户应用）之后，目标窗口还压在最上层这么久。默认 0。
    pub layer_down_lag: Duration,
    /// 每次激活请求的进程号与时刻。
    pub activation_times: Arc<Mutex<Vec<(i32, Instant)>>>,
    /// 每次真实光标投递（拖拽、光标移动、全局滚轮）那一刻，落点上最上层的窗口。
    pub top_at_delivery: Arc<Mutex<Vec<Option<u32>>>>,
    /// 程序坞图标在屏幕上的范围：对程序坞做 AX 命中测试时，落在里面的点算「点在图标上」。
    pub dock_icons: Vec<Rect>,
    /// 模拟 Windows `SendInput` 原始点击（动真实光标、依赖落点窗口在最上层）。默认关，保持 macOS 既有测试语义。
    pub raw_click_real_cursor: bool,
    /// 模拟平台是否支持后台定向键盘输入（Windows 为 false，macOS 默认 true）。
    pub supports_directed_input: bool,
    /// 用户还要忙几轮：设了就不看 `idle`，每被问一次「最近有没有键鼠输入」减一，减到 0 起一律回「没有」。
    /// 「忙 N 次之后不忙」：不用真实时间就能造出「等了几轮、用户停手」。默认 `None`（照 `idle`）。
    pub busy_rounds: Arc<Mutex<Option<usize>>>,
    /// 每次被问「最近有没有键鼠输入」之后调一次，参数是这次的回答。测试据此在「开始等」「等完那一刻」
    /// 翻转自己的状态（如调用方断开、托盘菜单关上），按假系统被问到了什么驱动。默认没有。
    pub on_input_query: Arc<Mutex<Option<Box<dyn FnMut(bool) + Send>>>>,

    // ---------- 画中画：按窗口取流、真实屏幕上的光标 ----------
    /// 取流与光标的共享状态。服务拿走假系统之后，测试经 `view_handles()` 克隆出来的句柄改窗口状态、看记录。
    pub view: FakeView,
}

/// 假系统里窗口此刻的状态（取流与光标盯窗口时看它）。默认 `Normal`。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FakeWindowState {
    Normal,
    /// 最小化：取流不出新帧，光标隐藏。
    Minimized,
    /// 不在当前桌面：同最小化。
    OffScreen,
    /// 窗口关了：取流结束，光标隐藏，`window_state` 回 `None`。
    Closed,
}

/// 一次 `start_view_capture` 的记录。
#[derive(Debug, Clone, PartialEq)]
pub struct FakeCaptureStart {
    pub window_id: u32,
    pub max_edge: u32,
    pub fps: u32,
    /// 平台按 `stream_size` 算出来的像素尺寸（2 倍屏）。
    pub width: u32,
    pub height: u32,
}

/// 取流与光标在假系统里的状态，全部是共享句柄。
#[derive(Clone, Default)]
pub struct FakeView {
    /// 窗口号 → 状态覆盖；没有的窗口按 `Normal`。
    pub window_states: Arc<Mutex<HashMap<u32, FakeWindowState>>>,
    /// 屏幕上窗口从前往后的窗口号（含光标窗口）。空的时候按各应用窗口的顺序现算。
    pub order: Arc<Mutex<Vec<u32>>>,
    /// 此刻显示着的光标，每个编号一个光标窗口，按光标窗口号从小到大；都没显示时为空。
    pub cursors: Arc<Mutex<Vec<FakeCursor>>>,
    /// 光标的每次显示与隐藏，按顺序：`show:(x,y):above:11:a1.0` 加 `:pulse`，或 `hide`。
    pub overlay_log: Arc<Mutex<Vec<String>>>,
    /// 开始过的取流，按顺序。
    pub captures: Arc<Mutex<Vec<FakeCaptureStart>>>,
    /// 停掉（丢弃）过几路取流。
    pub captures_stopped: Arc<AtomicUsize>,
    /// 出过几帧（所有路合计）。
    pub frames_sent: Arc<AtomicUsize>,
    /// 每路出这么多帧之后取流失败（`CaptureEvent::Failed`）；`None` 一直出帧。
    pub fail_after: Arc<Mutex<Option<usize>>>,
    /// 取流开着、窗口也在屏上，系统就是不交帧（实机遇到过 `replayd` 卡住）。
    /// 打开后每次 `next` 都回 `Idle`。
    pub stall: Arc<AtomicBool>,
    /// 取流开始失败：回这个错误（如编码器起不来）。
    pub start_error: Arc<Mutex<Option<SystemError>>>,
    /// 窗口号 → 用户拖过之后的尺寸（点）。取流与 `window_state` 以它为准；没有的窗口用原来的 frame。
    pub sizes: Arc<Mutex<HashMap<u32, (f64, f64)>>>,
    /// 收到过的图标请求：(包名, 边长)。
    pub icon_requests: Arc<Mutex<Vec<(String, u32)>>>,
    /// 开始过的盯窗口（`view.watch`），按顺序：(进程号, 窗口号)。
    pub watches: Arc<Mutex<Vec<(i32, u32)>>>,
    /// 停掉（丢弃）过几路盯窗口。
    pub watches_stopped: Arc<AtomicUsize>,
    /// 已经退出的进程（`process_alive` 对它们回假），用来模拟发 `cursor.show` 的 FtAi 崩溃、被强退。
    pub exited: Arc<Mutex<Vec<i32>>>,
    /// 按窗口号查过几次窗口状态（`window_state`）：光标跟随每一轮查一次，看它查得多勤。
    pub state_queries: Arc<AtomicUsize>,
}

/// 假系统里光标窗口的窗口号：第一个显示的光标用它，同时显示着的再往后排（9101、9102……），
/// 收回的光标窗口号空出来给之后新显示的用。只有一个光标时它总是这个号。
pub const CURSOR_WINDOW: u32 = 9100;

/// 假系统里一个显示着的光标：平台层给的编号、它的光标窗口号、此刻的样子。
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct FakeCursor {
    pub slot: CursorSlot,
    pub window_id: u32,
    pub overlay: CursorOverlay,
}
/// 假系统里小程序自己的进程号（光标窗口的属主）。
pub const HELPER_PID: i32 = 7700;

impl FakeView {
    /// 改窗口状态：最小化、移到别的桌面、关掉、回来。
    pub fn set_window_state(&self, window_id: u32, state: FakeWindowState) {
        self.window_states.lock().unwrap().insert(window_id, state);
    }

    pub fn window_state_of(&self, window_id: u32) -> FakeWindowState {
        self.window_states
            .lock()
            .unwrap()
            .get(&window_id)
            .copied()
            .unwrap_or(FakeWindowState::Normal)
    }

    /// 用户把窗口拖成 `width`×`height` 点。
    pub fn resize(&self, window_id: u32, width: f64, height: f64) {
        self.sizes
            .lock()
            .unwrap()
            .insert(window_id, (width, height));
    }

    fn size_of(&self, window_id: u32, frame: Rect) -> (f64, f64) {
        self.sizes
            .lock()
            .unwrap()
            .get(&window_id)
            .copied()
            .unwrap_or((frame.width, frame.height))
    }

    /// 把窗口抬到最前（光标窗口留在原处，于是不再紧贴它）。
    pub fn raise_to_front(&self, window_id: u32) {
        let mut order = self.order.lock().unwrap();
        order.retain(|id| *id != window_id);
        order.insert(0, window_id);
    }

    /// 屏幕上窗口从前往后（含光标窗口）。
    pub fn order_now(&self) -> Vec<u32> {
        self.order.lock().unwrap().clone()
    }

    /// 光标此刻的样子（同时显示着几个时取光标窗口号最小的那个）；没显示为 `None`。
    pub fn overlay_now(&self) -> Option<CursorOverlay> {
        self.cursors
            .lock()
            .unwrap()
            .first()
            .map(|cursor| cursor.overlay)
    }

    /// 此刻显示着的全部光标，按光标窗口号从小到大。
    pub fn cursors_now(&self) -> Vec<FakeCursor> {
        self.cursors.lock().unwrap().clone()
    }

    /// 按编号显示或挪动光标：这个编号已有光标窗口就改它的样子，没有就占一个空着的光标窗口号。
    /// 返回它的光标窗口号。
    fn place_cursor(&self, slot: CursorSlot, overlay: CursorOverlay) -> u32 {
        let mut cursors = self.cursors.lock().unwrap();
        if let Some(cursor) = cursors.iter_mut().find(|cursor| cursor.slot == slot) {
            cursor.overlay = overlay;
            return cursor.window_id;
        }
        let window_id = (CURSOR_WINDOW..)
            .find(|id| !cursors.iter().any(|cursor| cursor.window_id == *id))
            .expect("光标窗口号用不完");
        cursors.push(FakeCursor {
            slot,
            window_id,
            overlay,
        });
        cursors.sort_by_key(|cursor| cursor.window_id);
        window_id
    }

    /// 按编号收回光标，返回它原来的光标窗口号；这个编号没显示为 `None`。
    fn remove_cursor(&self, slot: CursorSlot) -> Option<u32> {
        let mut cursors = self.cursors.lock().unwrap();
        let at = cursors.iter().position(|cursor| cursor.slot == slot)?;
        Some(cursors.remove(at).window_id)
    }

    pub fn overlay_log(&self) -> Vec<String> {
        self.overlay_log.lock().unwrap().clone()
    }

    pub fn captures(&self) -> Vec<FakeCaptureStart> {
        self.captures.lock().unwrap().clone()
    }

    pub fn stopped(&self) -> usize {
        self.captures_stopped.load(Ordering::SeqCst)
    }

    pub fn watches(&self) -> Vec<(i32, u32)> {
        self.watches.lock().unwrap().clone()
    }

    pub fn watches_stopped(&self) -> usize {
        self.watches_stopped.load(Ordering::SeqCst)
    }

    /// 进程 `pid` 退出了（崩溃、被强退）。
    pub fn exit_process(&self, pid: i32) {
        self.exited.lock().unwrap().push(pid);
    }

    pub fn state_queries(&self) -> usize {
        self.state_queries.load(Ordering::SeqCst)
    }
}

/// 光标显示与隐藏在 `overlay_log` 里的写法。
pub fn overlay_label(overlay: &CursorOverlay) -> String {
    format!(
        "show:{}:above:{}:a{:.1}{}",
        point_label(overlay.at),
        overlay.above,
        overlay.opacity,
        if overlay.pulse { ":pulse" } else { "" }
    )
}

/// 假的取流：每次 `next` 出一帧（第一帧是关键帧），窗口最小化、不在当前桌面时回 `Idle`，
/// 窗口关了回 `Closed`，窗口被拖了大小回新的解码配置（按共用规则 `stream_size` 算，之后的帧接着出）。
/// 丢弃时记一笔「停了」。
pub struct FakeCapture {
    window_id: u32,
    config: ViewStreamConfig,
    view: FakeView,
    sent: usize,
    /// 开始取流时的窗口尺寸（点），与 `FakeView::sizes` 比较看拖没拖过。
    size: (f64, f64),
    max_edge: u32,
}

impl ViewCapture for FakeCapture {
    fn config(&self) -> ViewStreamConfig {
        self.config.clone()
    }

    fn next(&mut self, timeout: Duration) -> CaptureEvent {
        match self.view.window_state_of(self.window_id) {
            FakeWindowState::Closed => return CaptureEvent::Closed,
            FakeWindowState::Minimized | FakeWindowState::OffScreen => {
                std::thread::sleep(timeout.min(Duration::from_millis(5)));
                return CaptureEvent::Idle;
            }
            FakeWindowState::Normal => {}
        }
        if self.view.stall.load(Ordering::SeqCst) {
            std::thread::sleep(timeout.min(Duration::from_millis(5)));
            return CaptureEvent::Idle;
        }
        if let Some(size) = self
            .view
            .sizes
            .lock()
            .unwrap()
            .get(&self.window_id)
            .copied()
            && size != self.size
        {
            self.size = size;
            let (width, height) = stream_size(size.0 * 2.0, size.1 * 2.0, self.max_edge);
            self.config = ViewStreamConfig {
                width,
                height,
                ..self.config.clone()
            };
            return CaptureEvent::Config(self.config.clone());
        }
        if let Some(limit) = *self.view.fail_after.lock().unwrap()
            && self.sent >= limit
        {
            return CaptureEvent::Failed(SystemError::Other("encoder failed".to_string()));
        }
        // 不让测试里的循环空转：一帧 2 毫秒。
        std::thread::sleep(Duration::from_millis(2));
        let n = self.sent;
        self.sent += 1;
        self.view.frames_sent.fetch_add(1, Ordering::SeqCst);
        CaptureEvent::Frame(ViewFrame {
            data: fake_frame_data(self.window_id, n),
            key: n == 0,
            ts: n as u64 * 33_333,
        })
    }

    fn on_screen(&self) -> bool {
        self.view.window_state_of(self.window_id) == FakeWindowState::Normal
    }
}

impl Drop for FakeCapture {
    fn drop(&mut self) {
        self.view.captures_stopped.fetch_add(1, Ordering::SeqCst);
    }
}

/// 假的盯窗口：窗口在假系统里被标成关掉（或开始时就没有这个窗口）就回真；否则小睡一下回假。
/// 丢弃时记一笔「停了」。
pub struct FakeWatch {
    window_id: u32,
    view: FakeView,
    /// 开始盯时假系统里就没有这个窗口。
    gone: bool,
}

impl WindowWatch for FakeWatch {
    fn wait_closed(&mut self, timeout: Duration) -> bool {
        if self.gone || self.view.window_state_of(self.window_id) == FakeWindowState::Closed {
            return true;
        }
        // 不让服务层的循环空转：最多睡 5 毫秒就回来看客户端断没断。
        std::thread::sleep(timeout.min(Duration::from_millis(5)));
        false
    }
}

impl Drop for FakeWatch {
    fn drop(&mut self) {
        self.view.watches_stopped.fetch_add(1, Ordering::SeqCst);
    }
}

/// 假取流第 `n` 帧的数据（已是 base64 字符集里的字符，内容能看出是哪个窗口的第几帧）。
pub fn fake_frame_data(window_id: u32, n: usize) -> String {
    format!("ZnJhbWU{window_id}x{n}")
}

/// 假取流的编解码器字符串。
pub const FAKE_CODEC: &str = "avc1.640028";

/// 假系统给的图标字节：PNG 文件头加包名与边长，看得出是谁的、多大。
pub fn fake_icon_png(bundle_id: &str, size: u32) -> Vec<u8> {
    let mut bytes = vec![0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];
    bytes.extend_from_slice(format!("{bundle_id}@{size}").as_bytes());
    bytes
}

/// 层级滞后期间压在落点上的「用户的窗口」的窗口号。
pub const USER_TOP_WINDOW: u32 = 9000;

/// 光标一开始的位置，与任何测试窗口都不重合，好验「放回原位」。
pub const CURSOR_HOME: Point = Point { x: 5.0, y: 7.0 };

impl FakeSystem {
    pub fn new() -> FakeSystem {
        let scratch = ScratchDir::new();
        FakeSystem {
            hit_override: Arc::new(Mutex::new(None)),
            windows_at_point_override: Arc::new(Mutex::new(None)),
            capture_count: Arc::new(Mutex::new(0)),
            screenshot_dir: scratch.0.join("shots"),
            _scratch: scratch,
            launched: Arc::new(Mutex::new(HashMap::new())),
            launch_calls: Arc::new(Mutex::new(0)),
            front_reads: Arc::new(Mutex::new(0)),
            os_version: "15.3.1".to_string(),
            can_capture: true,
            permissions: PermissionsStatus {
                accessibility: true,
                screen_recording: true,
                input_monitoring: true,
            },
            apps: Vec::new(),
            parents: HashMap::new(),
            last_max_edge: Arc::new(Mutex::new(None)),
            launch_delay: Duration::ZERO,
            capture_delay: Duration::ZERO,
            last_launch_deadline: Arc::new(Mutex::new(None)),
            last_capture_deadline: Arc::new(Mutex::new(None)),
            last_window_root_deadline: Arc::new(Mutex::new(None)),
            window_root_calls: Arc::new(Mutex::new(0)),
            root_unavailable: false,
            restored_windows: Arc::new(Mutex::new(Vec::new())),
            last_hit_point: Arc::new(Mutex::new(None)),
            capture_permission_missing: false,
            screenshot_permission_missing_notes: Arc::new(Mutex::new(0)),
            restart_required: Arc::new(Mutex::new(false)),
            window_titles: Arc::new(Mutex::new(HashMap::new())),
            restore_lag_reads: 0,
            restore_reads: Arc::new(Mutex::new(HashMap::new())),
            secure_input: false,
            windows_calls: Arc::new(Mutex::new(0)),
            window_minimized_calls: Arc::new(Mutex::new(0)),
            single_window_blind: false,
            activated_pids: Arc::new(Mutex::new(Vec::new())),
            frontmost: Arc::new(Mutex::new(None)),
            activate_takes_effect: true,
            activate_lag_reads: 0,
            activation_reads: Arc::new(Mutex::new(0)),
            pending_activation: Arc::new(Mutex::new(None)),
            stale_workspace_front: None,
            running_apps_delay: Duration::ZERO,
            nameless_front: Arc::new(Mutex::new(None)),
            events: Arc::new(Mutex::new(Vec::new())),
            idle: Arc::new(Mutex::new(f64::INFINITY)),
            mouse_idle: Arc::new(Mutex::new(f64::INFINITY)),
            mouse_button_down: Arc::new(Mutex::new(false)),
            app_interactions: Arc::new(Mutex::new(HashMap::new())),
            text_attempts: Arc::new(Mutex::new(Vec::new())),
            posted_texts: Arc::new(Mutex::new(Vec::new())),
            posted_keys: Arc::new(Mutex::new(Vec::new())),
            named_keys_land: false,
            posted_global_keys: Arc::new(Mutex::new(Vec::new())),
            moved_mouse: Arc::new(Mutex::new(Vec::new())),
            warped_cursor: Arc::new(Mutex::new(Vec::new())),
            warp_cursor_fails: false,
            cursor_unreadable: false,
            dragged_mouse: Arc::new(Mutex::new(Vec::new())),
            wheeled: Arc::new(Mutex::new(Vec::new())),
            move_mouse_fails: false,
            drag_mouse_fails: false,
            scroll_wheel_fails: false,
            post_text_fails: false,
            post_key_fails: false,
            menu_bar_calls: Arc::new(Mutex::new(0)),
            focus: Arc::new(Mutex::new(None)),
            window_root_error: Arc::new(Mutex::new(None)),
            raw_clicks: Arc::new(Mutex::new(Vec::new())),
            raw_click_fails: false,
            raw_click_opens_menu: false,
            escape_closes_menu: true,
            menus_open: Arc::new(Mutex::new(HashSet::new())),
            raw_wheels: Arc::new(Mutex::new(Vec::new())),
            raw_wheel_fails: false,
            global_texts: Arc::new(Mutex::new(Vec::new())),
            clipboard: Arc::new(Mutex::new(None)),
            clipboard_writes: Arc::new(Mutex::new(Vec::new())),
            set_clipboard_fails: false,
            holding: Arc::new(Mutex::new(false)),
            hold_log: Arc::new(Mutex::new(Vec::new())),
            cursor: Arc::new(Mutex::new(CURSOR_HOME)),
            front_busy: Arc::new(Mutex::new(false)),
            switch_signals: Arc::new(Mutex::new(SwitchSignals::default())),
            user_mouse_moved_at: Arc::new(Mutex::new(None)),
            chromium_pids: HashSet::new(),
            window_prepares: Arc::new(Mutex::new(Vec::new())),
            prepared_apps: Arc::new(Mutex::new(HashSet::new())),
            chromium_blind_until_prepared: false,
            drag_delay: Duration::ZERO,
            raw_click_delay: Duration::ZERO,
            raise_makes_main: false,
            post_key_directed_fails: false,
            drag_interrupted_by_user: false,
            covering_window: Arc::new(Mutex::new(None)),
            word_ranges: Vec::new(),
            displays: vec![rect(0.0, 0.0, 1920.0, 1080.0)],
            focus_follows_main: false,
            layer_up_lag: Duration::ZERO,
            layer_down_lag: Duration::ZERO,
            activation_times: Arc::new(Mutex::new(Vec::new())),
            top_at_delivery: Arc::new(Mutex::new(Vec::new())),
            dock_icons: Vec::new(),
            raw_click_real_cursor: false,
            supports_directed_input: true,
            busy_rounds: Arc::new(Mutex::new(None)),
            on_input_query: Arc::new(Mutex::new(None)),
            view: FakeView::default(),
        }
    }

    /// 用户再忙 `rounds` 轮就停手（见 `busy_rounds`）。
    pub fn busy_for_rounds(self, rounds: usize) -> Self {
        *self.busy_rounds.lock().unwrap() = Some(rounds);
        self
    }

    /// 每次被问「最近有没有键鼠输入」之后调 `hook`，参数是这次的回答（见 `on_input_query`）。
    pub fn when_input_queried(self, hook: impl FnMut(bool) + Send + 'static) -> Self {
        *self.on_input_query.lock().unwrap() = Some(Box::new(hook));
        self
    }

    /// 取流与光标的共享句柄：服务拿走假系统之前克隆出来。
    pub fn view_handles(&self) -> FakeView {
        self.view.clone()
    }

    /// 屏幕上窗口从前往后：显式给过就用给的，没给过按各应用窗口的顺序（在运行、窗口已出现的）。
    fn seeded_order(&self) -> std::sync::MutexGuard<'_, Vec<u32>> {
        let mut order = self.view.order.lock().unwrap();
        if order.is_empty() {
            for app in &self.apps {
                if self.current_pid(app).is_none() || !self.windows_ready(app) {
                    continue;
                }
                order.extend(app.windows.iter().map(|window| window.info.window_id));
            }
        }
        order
    }

    /// 系统里有程序坞：它常驻一个铺满整块屏幕、第 20 层的窗口（不接鼠标）。
    pub fn with_dock(self) -> Self {
        self.with_app(dock())
    }

    /// 程序坞图标占的范围：AX 命中测试落在这里面的点算「点在程序坞图标上」。
    pub fn with_dock_icon(mut self, x: f64, y: f64, width: f64, height: f64) -> Self {
        self.dock_icons.push(rect(x, y, width, height));
        self
    }

    /// 模拟输入监视记下一次鼠标左键按下：按在哪个点由测试给，**光标下面是谁由系统判定**——
    /// 与真实输入监视线程走的同一条路（`System::pointer_owner_at`），这里不自己算。
    pub fn press_left_at(&self, point: Point) {
        let owner = self.pointer_owner_at(point);
        self.switch_signals.lock().unwrap().left_down = Some((Instant::now(), owner));
    }

    /// 命中测试在任何一点上都拿不到可用元素（系统层已归类为 `Ok(None)`）。
    pub fn with_nothing_hit(self) -> Self {
        *self.hit_override.lock().unwrap() = Some(FakeHit::Nothing);
        self
    }

    /// 命中测试时系统回返回码 `code`，命中元素属于 `hit_pid`（按 `classify_hit` 归类）。
    pub fn with_hit_code(self, code: i32, hit_pid: Option<i32>) -> Self {
        *self.hit_override.lock().unwrap() = Some(FakeHit::Code { code, hit_pid });
        self
    }

    /// 命中测试时系统返回 `node`（它不在窗口树里，见 `FakeHit::Node`）。
    pub fn with_hit_node(self, node: FakeNode) -> Self {
        *self.hit_override.lock().unwrap() = Some(FakeHit::Node(node));
        self
    }

    /// 任何一点上含住它的窗口都是 `windows`（从前往后），见 `windows_at_point_override`。
    pub fn with_windows_at_point(self, windows: Vec<WindowAtPoint>) -> Self {
        *self.windows_at_point_override.lock().unwrap() = Some(windows);
        self
    }

    /// 落点上压着窗口 `window_id`（别的应用的）。
    pub fn covered_by(self, window_id: u32) -> Self {
        *self.covering_window.lock().unwrap() = Some(window_id);
        self
    }

    /// 系统分词给这几段（`(起点, 长度)`，UTF-16）。
    pub fn with_word_ranges(mut self, ranges: &[(usize, usize)]) -> Self {
        self.word_ranges = ranges
            .iter()
            .map(|&(location, length)| TextRange { location, length })
            .collect();
        self
    }

    /// 激活目标之后，它的窗口过 `up` 才升到最上层；还前台之后，目标窗口还压着 `down`。
    pub fn with_layer_lag(mut self, up: Duration, down: Duration) -> Self {
        self.layer_up_lag = up;
        self.layer_down_lag = down;
        self
    }

    /// 应用此刻在不在前台（直接看前台记录，不触发挂起的激活）。
    fn app_in_front(&self, pid: i32) -> bool {
        let front = self.frontmost.lock().unwrap().clone();
        self.app_by_pid(pid)
            .is_some_and(|app| front.as_deref() == Some(app.bundle_id.as_str()))
    }

    /// 应用的窗口里最上面那个：最近被 raise 的优先，其次主窗口，再其次第一个。
    /// 给了 `point` 就只在包含它的窗口里找。
    fn top_window_of(&self, app: &FakeApp, point: Option<Point>) -> Option<u32> {
        let inside = |window: &&FakeWindow| {
            point.is_none_or(|point| {
                let frame = window.info.frame;
                point.x >= frame.x
                    && point.x < frame.x + frame.width
                    && point.y >= frame.y
                    && point.y < frame.y + frame.height
            })
        };
        let raised = self.events.lock().unwrap().iter().rev().find_map(|event| {
            let id: u32 = event.strip_prefix("raise:")?.parse().ok()?;
            app.windows
                .iter()
                .filter(inside)
                .any(|window| window.info.window_id == id)
                .then_some(id)
        });
        raised
            .or_else(|| {
                app.windows
                    .iter()
                    .filter(inside)
                    .find(|window| window.info.main)
                    .map(|window| window.info.window_id)
            })
            .or_else(|| {
                app.windows
                    .iter()
                    .find(inside)
                    .map(|window| window.info.window_id)
            })
    }

    /// 投递真实光标事件那一刻落点上最上层的窗口，记进 `top_at_delivery`。
    fn note_top_at(&self, point: Point) {
        let top = self.topmost_window_at(point);
        self.top_at_delivery.lock().unwrap().push(top);
    }

    /// 焦点跟着主窗口走。
    pub fn focus_follows_main(mut self) -> Self {
        self.focus_follows_main = true;
        self
    }

    /// 应用此刻的主窗口：配了 `raise_makes_main` 时是最近被 raise 的那个，否则是构造时标的那个。
    fn main_window_of(&self, app: &FakeApp) -> Option<u32> {
        if self.raise_makes_main {
            // 面板 raise 之后只拿焦点，成不了主窗口：不算进来
            let ids: Vec<u32> = app
                .windows
                .iter()
                .filter(|w| !w.panel)
                .map(|w| w.info.window_id)
                .collect();
            let raised = self.events.lock().unwrap().iter().rev().find_map(|event| {
                let id: u32 = event.strip_prefix("raise:")?.parse().ok()?;
                ids.contains(&id).then_some(id)
            });
            if raised.is_some() {
                return raised;
            }
        }
        app.windows
            .iter()
            .find(|window| window.info.main)
            .map(|window| window.info.window_id)
    }

    /// 只有定向按键失败，全局按键照常。
    pub fn with_directed_key_failure(mut self) -> Self {
        self.post_key_directed_fails = true;
        self
    }

    /// 拖拽进行中用户动了鼠标。
    pub fn with_drag_interrupted_by_user(mut self) -> Self {
        self.drag_interrupted_by_user = true;
        self
    }

    /// 系统版本（`hello` 回报、后台原始投递按它判断）。
    pub fn with_os_version(mut self, version: &str) -> Self {
        self.os_version = version.to_string();
        self
    }

    /// 这个进程是 Chromium 内核。
    pub fn with_chromium(mut self, pid: i32) -> Self {
        self.chromium_pids.insert(pid);
        self
    }

    /// Chromium 应用没做准备时 AX 树是空的：`windows()` 返回空列表，只有列窗口前的
    /// 准备做完才读得到（复现「列窗口永远走不到准备那一步」的死循环）。
    pub fn chromium_blind_until_prepared(mut self) -> Self {
        self.chromium_blind_until_prepared = true;
        self
    }

    /// 原始点击之后目标弹出菜单。
    pub fn opening_menu_on_raw_click(mut self) -> Self {
        self.raw_click_opens_menu = true;
        self
    }

    /// 定向发 Esc 关不掉菜单。
    pub fn with_stuck_menu(mut self) -> Self {
        self.escape_closes_menu = false;
        self
    }

    /// raise 之后那个窗口成为主窗口。
    pub fn raising_makes_main(mut self) -> Self {
        self.raise_makes_main = true;
        self
    }

    /// 原始点击一律失败。
    pub fn with_raw_click_failure(mut self) -> Self {
        self.raw_click_fails = true;
        self
    }

    /// 后台滚轮一律失败。
    pub fn with_raw_wheel_failure(mut self) -> Self {
        self.raw_wheel_fails = true;
        self
    }

    /// 读当前前台包名，不触发挂起的激活（给断言用）。
    pub fn front_now(front: &Arc<Mutex<Option<String>>>) -> Option<String> {
        front.lock().unwrap().clone()
    }

    /// 截图写到调用方自己管的目录：假系统丢弃时不动它（见 `ScratchDir`）。
    pub fn with_screenshot_dir(mut self, dir: PathBuf) -> Self {
        self.screenshot_dir = dir;
        self
    }

    /// 用户最近一次键鼠输入是 `seconds` 秒以前。`0.5` 表示用户刚敲过键盘。
    pub fn with_idle(self, seconds: f64) -> Self {
        *self.idle.lock().unwrap() = seconds;
        self
    }

    /// 用户最近一次鼠标输入是 `seconds` 秒以前（连带刷新键鼠的 `idle`）。`0.2` 表示用户刚动过鼠标。
    pub fn with_mouse_idle(self, seconds: f64) -> Self {
        *self.mouse_idle.lock().unwrap() = seconds;
        {
            let mut idle = self.idle.lock().unwrap();
            *idle = idle.min(seconds);
        }
        self
    }

    /// 用户正按着鼠标键（例如拖动到一半）。
    pub fn with_mouse_button_down(self) -> Self {
        *self.mouse_button_down.lock().unwrap() = true;
        self
    }

    /// 光标瞬移一律失败。
    pub fn with_warp_cursor_failure(mut self) -> Self {
        self.warp_cursor_fails = true;
        self
    }

    /// 读不到光标位置。
    pub fn with_cursor_unreadable(mut self) -> Self {
        self.cursor_unreadable = true;
        self
    }

    /// 进程 `pid` 在 `ago` 以前被用户操作过（直接喂时刻，不经 `input_target`）。
    pub fn with_app_interaction(self, pid: i32, ago: Duration) -> Self {
        touch_app(&self.app_interactions, pid, ago);
        self
    }

    /// 用户的手：服务拿走假系统之后，测试经它模拟用户的键鼠输入（见 [`UserHands`]）。
    /// 窗口位置、进程号与程序坞图标取此刻的快照；前台跟着假系统实时变。
    pub fn hands(&self) -> UserHands {
        let mut pids = Vec::new();
        let mut windows = Vec::new();
        for app in &self.apps {
            let Some(pid) = self.current_pid(app) else {
                continue;
            };
            pids.push((app.bundle_id.clone(), pid));
            for window in &app.windows {
                windows.push((
                    window.info.frame,
                    WindowAtPoint {
                        window_id: window.info.window_id,
                        pid,
                        layer: window.layer,
                    },
                ));
            }
        }
        UserHands {
            frontmost: self.frontmost.clone(),
            pids,
            windows,
            dock_icons: self.dock_icons.clone(),
            interactions: self.app_interactions.clone(),
            idle: self.idle.clone(),
            mouse_idle: self.mouse_idle.clone(),
        }
    }

    /// 投递文字一律失败：模拟应用拒收键盘输入。
    pub fn with_post_text_failure(mut self) -> Self {
        self.post_text_fails = true;
        self
    }

    /// 投递按键一律失败。
    pub fn with_post_key_failure(mut self) -> Self {
        self.post_key_fails = true;
        self
    }

    /// 移动光标一律失败。
    pub fn with_move_mouse_failure(mut self) -> Self {
        self.move_mouse_fails = true;
        self
    }

    /// 拖拽一律失败：模拟投递途中出错（平台上会先补发抬起再回错误）。
    pub fn with_drag_mouse_failure(mut self) -> Self {
        self.drag_mouse_fails = true;
        self
    }

    /// 合成滚轮一律失败。
    pub fn with_scroll_wheel_failure(mut self) -> Self {
        self.scroll_wheel_fails = true;
        self
    }

    /// 定向投的回车、Tab、空格、退格落进焦点元素：模拟窗口收得下命名键。
    pub fn named_keys_land(mut self) -> Self {
        self.named_keys_land = true;
        self
    }

    /// 一开始的前台应用是谁（激活前的系统现状）。
    pub fn with_frontmost(self, bundle_id: &str) -> Self {
        *self.frontmost.lock().unwrap() = Some(bundle_id.to_string());
        self
    }

    /// 模拟「系统拒绝了激活」：请求照发，但前台永远不变成目标。
    pub fn rejecting_activation(mut self) -> Self {
        self.activate_takes_effect = false;
        self
    }

    /// 模拟实机现象：窗口最小化时单窗口查询拿不到它（`kCGWindowListOptionIncludingWindow`
    /// 对该状态不可靠）。打开后只有退回全量才读得到，用来覆盖退回分支。
    pub fn blind_single_window(mut self) -> Self {
        self.single_window_blind = true;
        self
    }

    /// 模拟激活异步生效：请求之后的前 `reads` 次回读，前台仍是旧的应用。
    pub fn activating_after_reads(mut self, reads: usize) -> Self {
        self.activate_lag_reads = reads;
        self
    }

    /// NSWorkspace 那一路的前台一直停在 `bundle_id` 上（见 `stale_workspace_front`）。
    pub fn with_stale_workspace_front(mut self, bundle_id: &str) -> Self {
        self.stale_workspace_front = Some(bundle_id.to_string());
        self
    }

    /// 每次列运行中的应用都要 `delay`（见 `running_apps_delay`）。
    pub fn with_slow_running_apps(mut self, delay: Duration) -> Self {
        self.running_apps_delay = delay;
        self
    }

    /// 系统处于安全输入状态（用户正在输入密码一类）：任何键盘写都该拒绝。
    pub fn with_secure_input(mut self) -> Self {
        self.secure_input = true;
        self
    }

    /// 模拟「恢复是异步的」：`restore_window` 之后的前 `reads` 次回读仍然是「最小化」。
    /// 传 `usize::MAX` 表示一直不恢复，用来测「等不到就报错」。
    pub fn restoring_after_reads(mut self, reads: usize) -> Self {
        self.restore_lag_reads = reads;
        self
    }

    /// 一开始就要求重启：模拟进程启动后某个时刻起（如授权被授予或撤销）服务端该退出了。
    pub fn requiring_restart(self) -> Self {
        *self.restart_required.lock().unwrap() = true;
        self
    }

    /// 截图报缺屏幕录制权限，而权限查询仍说已授权（运行中被撤销授权的样子）。
    pub fn with_capture_permission_missing(mut self) -> Self {
        self.capture_permission_missing = true;
        self
    }

    pub fn with_app(mut self, app: FakeApp) -> Self {
        // 把每个窗口的根节点接上 raise 流水：raise 与恢复、激活要按同一条时间线验证。
        for window in &app.windows {
            window.root.link_parents();
            window
                .root
                .record_raises(self.events.clone(), window.info.window_id);
            // 整棵树共用一份焦点认领状态，并记下「这次读取开始时焦点是谁」。
            // 只取第一个：真实系统一次只有一个键盘焦点元素。
            let claim = Arc::new(AtomicBool::new(false));
            let mut focused = None;
            window.root.attach_claim(&claim, &mut focused);
            // 网页里没有应用级焦点（夹具不标 `focused`）时，键盘焦点就是 DOM 焦点：自报焦点的那个。
            if let Some(node) = focused.or_else(|| window.root.first_self_focused()) {
                let mut current = self.focus.lock().unwrap();
                if current.is_none() {
                    *current = Some(node);
                }
            }
        }
        self.apps.push(app);
        self
    }

    pub fn without(mut self, kind: PermissionKind) -> Self {
        match kind {
            PermissionKind::Accessibility => self.permissions.accessibility = false,
            PermissionKind::ScreenRecording => self.permissions.screen_recording = false,
            PermissionKind::InputMonitoring => self.permissions.input_monitoring = false,
        }
        self
    }

    pub fn with_parent(mut self, child: i32, parent: i32) -> Self {
        self.parents.insert(child, parent);
        self
    }

    fn require(&self, kind: PermissionKind) -> Result<(), SystemError> {
        let granted = match kind {
            PermissionKind::Accessibility => self.permissions.accessibility,
            PermissionKind::ScreenRecording => self.permissions.screen_recording,
            PermissionKind::InputMonitoring => self.permissions.input_monitoring,
        };
        if granted {
            Ok(())
        } else {
            Err(SystemError::PermissionMissing(kind))
        }
    }

    fn app_by_pid(&self, pid: i32) -> Option<&FakeApp> {
        self.apps
            .iter()
            .find(|app| self.current_pid(app) == Some(pid))
    }

    /// 应用现在的进程号：本来就在运行的，或者被 `launch_app` 启动过的。
    /// 真实的前台（同步问系统得到的那份），带上进程号。
    fn fresh_front(&self) -> Option<FrontApp> {
        let bundle_id = self.frontmost_bundle()?;
        Some(FrontApp {
            pid: self.pid_of_bundle(&bundle_id),
            bundle_id: Some(bundle_id),
        })
    }

    /// 包名对应的进程号；没在运行的记 -1。
    fn pid_of_bundle(&self, bundle_id: &str) -> i32 {
        self.apps
            .iter()
            .find(|app| app.bundle_id == bundle_id)
            .and_then(|app| self.current_pid(app))
            .unwrap_or(-1)
    }

    fn current_pid(&self, app: &FakeApp) -> Option<i32> {
        app.pid.or_else(|| {
            let launch = app.launch.as_ref()?;
            let elapsed = self.launched.lock().unwrap().get(&launch.pid)?.elapsed();
            let exited = launch
                .exit_after
                .is_some_and(|after| elapsed >= self.launch_delay + after);
            (elapsed >= self.launch_delay && !exited).then_some(launch.pid)
        })
    }

    /// 刚启动的应用，窗口要过 `window_delay` 才出现；本来就在运行的不受影响。
    fn windows_ready(&self, app: &FakeApp) -> bool {
        let Some(launch) = &app.launch else {
            return true;
        };
        let launched = self.launched.lock().unwrap();
        match (launched.get(&launch.pid), launch.window_delay) {
            (Some(at), Some(delay)) => at.elapsed() >= self.launch_delay + delay,
            _ => false,
        }
    }

    fn window_by_id(&self, window_id: u32) -> Option<&FakeWindow> {
        self.apps
            .iter()
            .flat_map(|app| &app.windows)
            .find(|window| window.info.window_id == window_id)
    }
}

impl System for FakeSystem {
    type Node = FakeNode;

    fn os_version(&self) -> String {
        self.os_version.clone()
    }

    fn can_capture_window(&self) -> bool {
        self.can_capture
    }

    fn permissions(&self) -> PermissionsStatus {
        self.permissions
    }

    fn request_permission(&self, kind: PermissionKind) -> PermissionsRequestResult {
        PermissionsRequestResult {
            prompted: false,
            opened_settings: false,
            granted: self.require(kind).is_ok(),
        }
    }

    fn running_apps(&self) -> Vec<RunningApp> {
        std::thread::sleep(self.running_apps_delay);
        self.apps
            .iter()
            .filter_map(|app| {
                Some(RunningApp {
                    bundle_id: app.bundle_id.clone(),
                    name: app.name.clone(),
                    pid: self.current_pid(app)?,
                })
            })
            .collect()
    }

    fn installed_apps(&self) -> Vec<InstalledApp> {
        self.apps
            .iter()
            .filter(|app| app.installed)
            .map(|app| InstalledApp {
                bundle_id: app.bundle_id.clone(),
                name: app.name.clone(),
                path: PathBuf::from(format!("/Applications/{}.app", app.name)),
            })
            .collect()
    }

    fn parent_pid(&self, pid: i32) -> Option<i32> {
        self.parents.get(&pid).copied()
    }

    fn launch_app(&self, bundle_id: &str, deadline: Instant) -> Result<(), SystemError> {
        *self.last_launch_deadline.lock().unwrap() = Some(deadline);
        *self.launch_calls.lock().unwrap() += 1;
        let Some(app) = self.apps.iter().find(|app| app.bundle_id == bundle_id) else {
            return Err(SystemError::AppNotFound);
        };
        let Some(launch) = &app.launch else {
            return Err(SystemError::Other("假系统不模拟启动".to_string()));
        };
        self.launched
            .lock()
            .unwrap()
            .insert(launch.pid, Instant::now());
        Ok(())
    }

    /// 列窗口前的准备：与真实实现同一套「第一次才等」的语义。
    ///
    /// Chromium 应用准备之前 AX 树是空的（见 `chromium_blind_until_prepared`），
    /// 这里记下每次真正做的准备，测试据此看「第二次有没有重复等」。
    fn prepare_app_for_windows(&self, pid: i32, _deadline: Instant) {
        if self.prepared_apps.lock().unwrap().contains(&pid) {
            return;
        }
        let chromium = self.chromium_pids.contains(&pid);
        // 非 Chromium 不开开关、不等建树；这里仍记一条，测试据此区分「没等」。
        self.window_prepares.lock().unwrap().push((pid, chromium));
        self.prepared_apps.lock().unwrap().insert(pid);
    }

    fn windows_raw(&self, pid: i32) -> Result<Vec<WindowInfo>, SystemError> {
        *self.windows_calls.lock().unwrap() += 1;
        self.require(PermissionKind::Accessibility)?;
        // 复现死循环：Chromium 应用没做准备时 AX 树是空的，窗口列表也读不出来。
        if self.chromium_blind_until_prepared
            && self.chromium_pids.contains(&pid)
            && !self.prepared_apps.lock().unwrap().contains(&pid)
        {
            return Ok(Vec::new());
        }
        let app = self
            .app_by_pid(pid)
            .ok_or_else(|| SystemError::Other(format!("没有进程 {pid}")))?;
        if !self.windows_ready(app) {
            return match app
                .launch
                .as_ref()
                .and_then(|l| l.window_read_error.clone())
            {
                Some(error) => Err(error),
                None => Ok(Vec::new()),
            };
        }
        // raise 让窗口成为主窗口：取这个应用最近一次被 raise 的窗口。
        let raised_main = if self.raise_makes_main {
            let ids: Vec<u32> = app.windows.iter().map(|w| w.info.window_id).collect();
            self.events.lock().unwrap().iter().rev().find_map(|event| {
                let id: u32 = event.strip_prefix("raise:")?.parse().ok()?;
                ids.contains(&id).then_some(id)
            })
        } else {
            None
        };
        let titles = self.window_titles.lock().unwrap();
        let restored = self.restored_windows.lock().unwrap();
        let mut reads = self.restore_reads.lock().unwrap();
        Ok(app
            .windows
            .iter()
            .map(|window| {
                let mut info = window.info.clone();
                if let Some(raised) = raised_main {
                    // 面板 raise 之后成为焦点窗口，主窗口不变；普通窗口两者都变成它
                    let raised_panel = app
                        .windows
                        .iter()
                        .any(|w| w.info.window_id == raised && w.panel);
                    if raised_panel {
                        info.focused = info.window_id == raised;
                    } else {
                        info.main = info.window_id == raised;
                        info.focused = info.main;
                    }
                }
                if let Some(title) = titles.get(&info.window_id) {
                    info.title = Some(title.clone());
                }
                // 恢复是异步的：恢复之后的前几次回读仍然报「最小化」，之后才是已恢复。
                // 没恢复过的窗口不受影响，保持构造时给的状态。
                if info.minimized && restored.contains(&info.window_id) {
                    let read = reads.entry(info.window_id).or_insert(0);
                    if *read < self.restore_lag_reads {
                        *read += 1;
                    } else {
                        info.minimized = false;
                    }
                }
                info
            })
            .collect())
    }

    /// 等窗口恢复时每轮问这一个窗口：单独记次数，也照样按 `restore_lag_reads`
    /// 模拟「恢复是异步的」。不经过 `windows()`，这样测试才看得出服务层有没有每轮枚举窗口。
    fn window_minimized_single(
        &self,
        pid: i32,
        window_id: u32,
    ) -> Result<Option<bool>, SystemError> {
        *self.window_minimized_calls.lock().unwrap() += 1;
        self.require(PermissionKind::Accessibility)?;
        let Some(window) = self.app_by_pid(pid).and_then(|app| {
            app.windows
                .iter()
                .find(|window| window.info.window_id == window_id)
        }) else {
            return Ok(None);
        };
        let mut minimized = window.info.minimized;
        if minimized && self.restored_windows.lock().unwrap().contains(&window_id) {
            let mut reads = self.restore_reads.lock().unwrap();
            let read = reads.entry(window_id).or_insert(0);
            if *read < self.restore_lag_reads {
                *read += 1;
            } else {
                minimized = false;
            }
        }
        // 实机现象：最小化的窗口用单窗口查询拿不到，只有全量枚举能读到。
        if self.single_window_blind && minimized {
            return Ok(None);
        }
        Ok(Some(minimized))
    }

    fn window_root(
        &self,
        pid: i32,
        window_id: u32,
        deadline: Instant,
    ) -> Result<FakeNode, SystemError> {
        *self.window_root_calls.lock().unwrap() += 1;
        *self.last_window_root_deadline.lock().unwrap() = Some(deadline);
        self.require(PermissionKind::Accessibility)?;
        let window = self
            .app_by_pid(pid)
            .and_then(|app| {
                app.windows
                    .iter()
                    .find(|window| window.info.window_id == window_id)
            })
            .ok_or(SystemError::WindowUnavailable)?;
        let remaining = deadline.saturating_duration_since(Instant::now());
        std::thread::sleep(window.root_delay.min(remaining));
        // 每取一次树就是新的一次读取：焦点认领重新开始。真实实现每次取根都新建一个
        // `FocusTarget`，第二次 `app.state` 照样能认出焦点元素，而同一棵树旧节点的
        // `info().focused` 仍是 false。
        window.root.reset_claim();
        if self.focus_follows_main
            && self
                .app_by_pid(pid)
                .and_then(|app| self.main_window_of(app))
                != Some(window_id)
        {
            window.root.suppress_focus();
        }
        // Chromium 后台：应用级焦点读不到，树里没有 `focused` 的节点（自报焦点照常）。
        if self.chromium_pids.contains(&pid) && !self.app_in_front(pid) {
            window.root.suppress_focus();
        }
        // 按失败种类分别造：取根超时、缺权限、窗口读不到。
        if let Some(error) = self.window_root_error.lock().unwrap().clone() {
            return Err(error);
        }
        // 窗口在、根节点取不到：raise 的降级路径。判断放在等待之后，好模拟
        // 「等满了时限才失败」——Chromium 系应用等建树就是这个形状，
        // 服务层必须凭常识别在超时之后接着去激活。
        if self.root_unavailable {
            return Err(SystemError::WindowUnavailable);
        }
        Ok(window.root.clone())
    }

    fn capture_window(
        &self,
        window_id: u32,
        max_edge: u32,
        deadline: Instant,
    ) -> Result<CapturedImage, SystemError> {
        *self.last_capture_deadline.lock().unwrap() = Some(deadline);
        // 运行中被撤销：权限查询还是缓存里的「已授权」，截图才报缺权限。
        if self.capture_permission_missing {
            return Err(SystemError::PermissionMissing(
                PermissionKind::ScreenRecording,
            ));
        }
        self.require(PermissionKind::ScreenRecording)?;
        *self.last_max_edge.lock().unwrap() = Some(max_edge);
        std::thread::sleep(self.capture_delay);
        let window = self
            .window_by_id(window_id)
            .ok_or(SystemError::WindowUnavailable)?;
        // 模拟 2 倍屏：原始像素是点的两倍，再按长边上限等比缩小。
        let native_width = window.info.frame.width * 2.0;
        let native_height = window.info.frame.height * 2.0;
        let shrink = (max_edge as f64 / native_width.max(native_height)).min(1.0);
        let mut count = self.capture_count.lock().unwrap();
        *count += 1;
        Ok(CapturedImage {
            jpeg: fake_jpeg(window_id, *count),
            width: (native_width * shrink).round() as u32,
            height: (native_height * shrink).round() as u32,
        })
    }

    fn screenshot_dir(&self) -> PathBuf {
        self.screenshot_dir.clone()
    }

    fn restore_window(&self, pid: i32, window_id: u32) -> Result<(), SystemError> {
        self.require(PermissionKind::Accessibility)?;
        let window = self
            .app_by_pid(pid)
            .and_then(|app| {
                app.windows
                    .iter()
                    .find(|window| window.info.window_id == window_id)
            })
            .ok_or(SystemError::WindowUnavailable)?;
        self.restored_windows
            .lock()
            .unwrap()
            .push(window.info.window_id);
        self.events
            .lock()
            .unwrap()
            .push(format!("restore:{window_id}"));
        // 真机实现写完立刻回读 AXMinimized，读到的还是「最小化」就返回错误。
        // 恢复是异步的：这个错误不代表恢复失败，服务层要等系统把窗口恢复完再判定。
        if self.restore_lag_reads > 0 {
            return Err(SystemError::Other("window is still minimized".to_string()));
        }
        Ok(())
    }

    fn activate_app(&self, pid: i32) -> Result<(), SystemError> {
        self.require(PermissionKind::Accessibility)?;
        let bundle = self
            .app_by_pid(pid)
            .map(|app| app.bundle_id.clone())
            .ok_or(SystemError::WindowUnavailable)?;
        self.activated_pids.lock().unwrap().push(pid);
        self.activation_times
            .lock()
            .unwrap()
            .push((pid, Instant::now()));
        self.events.lock().unwrap().push(format!("activate:{pid}"));
        // 请求发出后前台不会立刻变：先挂起，回读够 `activate_lag_reads` 次才生效。
        // `activate_takes_effect` 为假时模拟「系统拒绝了」——回读永远停在旧的前台应用。
        *self.activation_reads.lock().unwrap() = 0;
        if self.activate_takes_effect {
            *self.pending_activation.lock().unwrap() = Some(bundle);
        }
        Ok(())
    }

    fn frontmost_bundle(&self) -> Option<String> {
        let mut reads = self.activation_reads.lock().unwrap();
        // 先把挂起的目标取出来再判断：`if let Some(x) = mutex.lock()...` 里的临时锁
        // 会在整个 if 块期间一直持有，块内再锁同一把就会自己把自己锁死。
        let pending = self.pending_activation.lock().unwrap().clone();
        if let Some(pending) = pending {
            if *reads >= self.activate_lag_reads {
                *self.frontmost.lock().unwrap() = Some(pending);
                *self.pending_activation.lock().unwrap() = None;
            }
            *reads += 1;
        }
        self.frontmost.lock().unwrap().clone()
    }

    /// 与 `frontmost_bundle` 同一份前台，带上进程号。测试直接改 `frontmost` 就是前台变了。
    /// 设了 `stale_workspace_front` 时一直回那份过时的前台。
    fn frontmost_app(&self) -> Option<FrontApp> {
        *self.front_reads.lock().unwrap() += 1;
        if let Some(stale) = &self.stale_workspace_front {
            return Some(FrontApp {
                pid: self.pid_of_bundle(stale),
                bundle_id: Some(stale.clone()),
            });
        }
        self.fresh_front()
    }

    /// 同步问系统的前台：不受 `stale_workspace_front` 影响；前台是 `nameless_front` 时包名为空。
    fn frontmost_app_now(&self) -> Option<FrontApp> {
        *self.front_reads.lock().unwrap() += 1;
        let mut front = self.fresh_front()?;
        let nameless = self.nameless_front.lock().unwrap().clone();
        if nameless.is_some() && front.bundle_id == nameless {
            front.bundle_id = None;
        }
        Some(front)
    }

    fn element_at_position(
        &self,
        pid: i32,
        point: Point,
        _deadline: Instant,
    ) -> Result<Option<FakeNode>, SystemError> {
        *self.last_hit_point.lock().unwrap() = Some(point);
        self.require(PermissionKind::Accessibility)?;
        let app = self.app_by_pid(pid).ok_or(SystemError::WindowUnavailable)?;
        // 配了命中结果就先按它：实机的返回码与假系统走同一条归类规则（`classify_hit`）。
        let hit_override = self.hit_override.lock().unwrap().clone();
        match hit_override {
            None => {}
            Some(FakeHit::Node(node)) => return Ok(Some(node)),
            Some(FakeHit::Nothing) => return Ok(None),
            Some(FakeHit::Code { code, hit_pid }) => match classify_hit(code, hit_pid, pid) {
                Ok(true) => {}
                Ok(false) => return Ok(None),
                Err(error) => return Err(SystemError::Ax(error)),
            },
        }
        for window in &app.windows {
            let Some(path) = hit_path(&window.root, point) else {
                continue;
            };
            // 沿命中路径从下往上找最近的有 AX 动作的节点：命中处是按钮里的文字时，动作落在按钮上。
            let actionable = path
                .iter()
                .rev()
                .find(|node| !node.info().unwrap_or_default().actions.is_empty());
            return Ok(Some(
                actionable
                    .unwrap_or_else(|| path.last().expect("路径非空"))
                    .clone(),
            ));
        }
        Ok(None)
    }

    fn needs_restart(&self) -> bool {
        *self.restart_required.lock().unwrap()
    }

    fn secure_input_active(&self) -> bool {
        self.secure_input
    }

    /// 记录被要求重启：真实系统在这里标记待重启，假系统两件事都做，测试才看得出服务有没有调。
    fn note_screenshot_permission_missing(&self) {
        *self.screenshot_permission_missing_notes.lock().unwrap() += 1;
        *self.restart_required.lock().unwrap() = true;
    }

    /// 投递文字。**尝试**与**成功**分开记：服务层先试键盘、失败再退 AX 时，
    /// 只有 `text_attempts` 能证明它真的先试过键盘。
    fn post_text(&self, pid: i32, text: &str) -> Result<(), SystemError> {
        self.text_attempts
            .lock()
            .unwrap()
            .push((pid, text.to_string()));
        if self.app_by_pid(pid).is_none() {
            return Err(SystemError::Other(format!("no process {pid}")));
        }
        if self.post_text_fails {
            return Err(SystemError::Other(
                "the app refused keyboard input".to_string(),
            ));
        }
        self.posted_texts
            .lock()
            .unwrap()
            .push((pid, text.to_string()));
        // 定向投递的字进进程内的焦点元素（值读得到、没配 `ignores_keyboard` 才落得进去）。
        if let Some(node) = self.focus.lock().unwrap().clone() {
            node.take_typed_text(text);
        }
        // 成功投递也进同一条时间线：「先 raise 再投递」只能靠它验。
        self.events
            .lock()
            .unwrap()
            .push(format!("post_text:{pid}:{text}"));
        Ok(())
    }

    fn post_key(
        &self,
        pid: i32,
        key: KeyName,
        modifiers: &[KeyModifier],
    ) -> Result<(), SystemError> {
        if self.app_by_pid(pid).is_none() {
            return Err(SystemError::Other(format!("no process {pid}")));
        }
        if self.post_key_fails || self.post_key_directed_fails {
            return Err(SystemError::Other(
                "the app refused keyboard input".to_string(),
            ));
        }
        self.posted_keys
            .lock()
            .unwrap()
            .push((pid, key, modifiers.to_vec()));
        // 配了落地时，命名键在焦点元素里生效（只认按选区编辑文字的假节点）。
        if self.named_keys_land && modifiers.is_empty() {
            if let Some(node) = self.focus.lock().unwrap().clone() {
                let mut data = node.0.lock().unwrap();
                if data.text_model {
                    data.take_named_key(key);
                }
            }
        }
        // 定向发 Esc 关掉这个进程弹出的菜单（配了关不掉就留着）。
        if key == KeyName::Escape && modifiers.is_empty() && self.escape_closes_menu {
            self.menus_open.lock().unwrap().remove(&pid);
        }
        self.events.lock().unwrap().push(format!(
            "post_key:{pid}:{}{}",
            key_label(key),
            modifiers
                .iter()
                .map(|modifier| format!("+{}", modifier_label(*modifier)))
                .collect::<String>()
        ));
        Ok(())
    }

    fn post_key_global(&self, key: KeyName, modifiers: &[KeyModifier]) -> Result<(), SystemError> {
        if self.post_key_fails {
            return Err(SystemError::Other(
                "the app refused keyboard input".to_string(),
            ));
        }
        self.posted_global_keys
            .lock()
            .unwrap()
            .push((key, modifiers.to_vec()));
        self.events.lock().unwrap().push(format!(
            "post_key_global:{}{}",
            key_label(key),
            modifiers
                .iter()
                .map(|modifier| format!("+{}", modifier_label(*modifier)))
                .collect::<String>()
        ));
        Ok(())
    }

    /// 移动光标。**尝试**记进 `moved_mouse`，成功才进 `events` 时间线。
    fn move_mouse(&self, point: Point) -> Result<(), SystemError> {
        self.moved_mouse.lock().unwrap().push(point);
        self.note_top_at(point);
        if self.move_mouse_fails {
            return Err(SystemError::Other(
                "the cursor could not be moved".to_string(),
            ));
        }
        *self.cursor.lock().unwrap() = point;
        self.events
            .lock()
            .unwrap()
            .push(format!("move_mouse:{}", point_label(point)));
        Ok(())
    }

    /// 光标瞬移。**尝试**记进 `warped_cursor`，成功才挪光标、进 `events` 时间线。
    fn warp_cursor(&self, point: Point) -> Result<(), SystemError> {
        self.warped_cursor.lock().unwrap().push(point);
        if self.warp_cursor_fails {
            return Err(SystemError::Other(
                "the cursor could not be warped".to_string(),
            ));
        }
        *self.cursor.lock().unwrap() = point;
        self.events
            .lock()
            .unwrap()
            .push(format!("warp_cursor:{}", point_label(point)));
        Ok(())
    }

    /// 左键拖拽。步数与间隔在平台层（假系统看不到），这里只记起止。
    fn drag_mouse(&self, from: Point, to: Point) -> Result<(), SystemError> {
        self.dragged_mouse.lock().unwrap().push((from, to));
        self.note_top_at(from);
        std::thread::sleep(self.drag_delay);
        if self.drag_interrupted_by_user {
            return Err(SystemError::UserInterrupted);
        }
        if self.drag_mouse_fails {
            return Err(SystemError::Other(
                "the drag could not be delivered".to_string(),
            ));
        }
        *self.cursor.lock().unwrap() = to;
        self.events.lock().unwrap().push(format!(
            "drag_mouse:{}->{}",
            point_label(from),
            point_label(to)
        ));
        Ok(())
    }

    /// 合成滚轮（dx 列、dy 行，正值向下 / 向右）。
    fn scroll_wheel(&self, point: Point, dx: i32, dy: i32) -> Result<(), SystemError> {
        self.wheeled.lock().unwrap().push((point, dx, dy));
        self.note_top_at(point);
        if self.scroll_wheel_fails {
            return Err(SystemError::Other(
                "the wheel event could not be delivered".to_string(),
            ));
        }
        self.events
            .lock()
            .unwrap()
            .push(format!("scroll_wheel:{} {dx} {dy}", point_label(point)));
        Ok(())
    }

    /// 判据换成「最近有没有外部输入」之后，假系统的开关仍然是 `idle`：
    /// 小于窗口就表示用户刚动过，`f64::INFINITY` 表示一直没动。
    fn user_input_recent(&self) -> bool {
        // 设了「还忙几轮」就按它答，否则照旧看 `idle`。两样都没设时与原来完全一样。
        let recent = match self.busy_rounds.lock().unwrap().as_mut() {
            Some(left) => {
                let busy = *left > 0;
                *left = left.saturating_sub(1);
                busy
            }
            None => *self.idle.lock().unwrap() < cu_helper::system::USER_ACTIVE_SECONDS,
        };
        if let Some(hook) = self.on_input_query.lock().unwrap().as_mut() {
            hook(recent);
        }
        recent
    }

    fn user_mouse_recent(&self) -> bool {
        *self.mouse_idle.lock().unwrap() < cu_helper::system::USER_ACTIVE_SECONDS
    }

    fn mouse_button_down(&self) -> bool {
        *self.mouse_button_down.lock().unwrap()
    }

    fn last_app_interaction(&self, pid: i32) -> Option<Instant> {
        self.app_interactions.lock().unwrap().get(&pid).copied()
    }

    /// 现在问一次应用「键盘焦点在谁身上」。
    ///
    /// 不复用 `info().focused`：那一份在一次遍历里只认第一次，`app.state` 建表之后
    /// 再读必然是 false。这里返回的可以随时被 `focus_on` / `blur` 改掉，
    /// 用来验判据问的是「此刻」而不是「建表那一刻」。
    fn focused_element(
        &self,
        pid: i32,
        _deadline: Instant,
    ) -> Result<Option<FakeNode>, SystemError> {
        self.require(PermissionKind::Accessibility)?;
        // 应用不在就当作没有焦点元素：调用方按「没有可打字的目标」处理。
        if self.app_by_pid(pid).is_none() {
            return Ok(None);
        }
        // 11-04 实测：Chromium 内核的应用不在前台时，应用级 `AXFocusedUIElement` 一律没有值。
        if self.chromium_pids.contains(&pid) && !self.app_in_front(pid) {
            return Ok(None);
        }
        Ok(self.focus.lock().unwrap().clone())
    }

    fn menu_bar_root(&self, pid: i32, _deadline: Instant) -> Result<FakeNode, SystemError> {
        *self.menu_bar_calls.lock().unwrap() += 1;
        // 与 raise 一样先记账：系统后面拒绝也算「取过菜单栏」，顺序断言才有依据。
        self.events.lock().unwrap().push(format!("menu_bar:{pid}"));
        self.require(PermissionKind::Accessibility)?;
        self.app_by_pid(pid)
            .and_then(|app| app.menu_bar.clone())
            .ok_or(SystemError::WindowUnavailable)
    }

    fn is_chromium(&self, pid: i32) -> bool {
        self.chromium_pids.contains(&pid)
    }

    /// 原始点击：记下投递那一刻的前台，落点处的节点按配置挪插入点，配了就弹出菜单。
    fn post_raw_click(&self, click: RawClick) -> Result<(), SystemError> {
        if self.raw_click_fails {
            return Err(SystemError::Other(
                "the raw click could not be delivered".to_string(),
            ));
        }
        let app = self
            .app_by_pid(click.pid)
            .ok_or_else(|| SystemError::Other(format!("no process {}", click.pid)))?;
        let front = self.frontmost.lock().unwrap().clone();
        self.raw_clicks.lock().unwrap().push((click, front));
        self.events.lock().unwrap().push(raw_click_label(&click));
        if let Some(window) = app
            .windows
            .iter()
            .find(|window| window.info.window_id == click.window_id)
            && let Some(path) = hit_path(&window.root, click.point)
        {
            path.last().expect("路径非空").take_raw_click(click.command);
        }
        if self.raw_click_opens_menu {
            self.menus_open.lock().unwrap().insert(click.pid);
        }
        std::thread::sleep(self.raw_click_delay);
        Ok(())
    }

    fn raw_click_uses_real_cursor(&self) -> bool {
        self.raw_click_real_cursor
    }

    fn supports_directed_input(&self) -> bool {
        self.supports_directed_input
    }

    fn post_raw_wheel(&self, wheel: RawWheel) -> Result<(), SystemError> {
        if self.raw_wheel_fails {
            return Err(SystemError::Other(
                "the raw wheel event could not be delivered".to_string(),
            ));
        }
        let front = self.frontmost.lock().unwrap().clone();
        self.raw_wheels.lock().unwrap().push((wheel, front));
        self.events.lock().unwrap().push(format!(
            "raw_wheel:{}:{}:{} {} {}",
            wheel.pid,
            wheel.window_id,
            point_label(wheel.point),
            wheel.dx,
            wheel.dy
        ));
        Ok(())
    }

    /// 全局投递的字只进前台应用：前台是焦点元素所在的应用时才落进焦点元素。
    /// `post_text_fails` 只管定向投递：全局投递是真按键，应用拒收定向事件时照样收得到。
    fn post_text_global(&self, text: &str) -> Result<(), SystemError> {
        self.global_texts.lock().unwrap().push(text.to_string());
        self.events
            .lock()
            .unwrap()
            .push(format!("post_text_global:{text}"));
        let front = self.frontmost.lock().unwrap().clone();
        let focus = self.focus.lock().unwrap().clone();
        if let (Some(front), Some(node)) = (front, focus) {
            let in_front_app = self
                .apps
                .iter()
                .filter(|app| app.bundle_id == front)
                .flat_map(|app| &app.windows)
                .any(|window| window.root.contains(&node));
            if in_front_app {
                node.take_typed_text(text);
            }
        }
        Ok(())
    }

    fn clipboard_text(&self) -> Option<String> {
        self.clipboard.lock().unwrap().clone()
    }

    fn set_clipboard_text(&self, text: &str) -> Result<(), SystemError> {
        if self.set_clipboard_fails {
            return Err(SystemError::Other("the clipboard is busy".to_string()));
        }
        self.clipboard_writes
            .lock()
            .unwrap()
            .push(Some(text.to_string()));
        *self.clipboard.lock().unwrap() = Some(text.to_string());
        self.events
            .lock()
            .unwrap()
            .push(format!("set_clipboard:{text}"));
        Ok(())
    }

    fn hold_input(&self) -> Result<(), SystemError> {
        self.require(PermissionKind::InputMonitoring)?;
        *self.holding.lock().unwrap() = true;
        self.hold_log.lock().unwrap().push(("hold", Instant::now()));
        self.events.lock().unwrap().push("hold".to_string());
        Ok(())
    }

    fn release_input(&self) {
        let mut holding = self.holding.lock().unwrap();
        if !*holding {
            return;
        }
        *holding = false;
        self.hold_log
            .lock()
            .unwrap()
            .push(("release", Instant::now()));
        self.events.lock().unwrap().push("release".to_string());
    }

    fn cursor_position(&self) -> Option<Point> {
        if self.cursor_unreadable {
            return None;
        }
        Some(*self.cursor.lock().unwrap())
    }

    fn menu_window_open(&self, pid: i32) -> bool {
        self.menus_open.lock().unwrap().contains(&pid)
    }

    fn front_app_busy(&self) -> bool {
        *self.front_busy.lock().unwrap()
    }

    fn switch_signals(&self) -> SwitchSignals {
        *self.switch_signals.lock().unwrap()
    }

    /// 落点上最上层的窗口：
    /// - 压着别的窗口（`covered_by`）时一律回它；
    /// - 刚激活了有窗口的应用、还没过 `layer_up_lag`：回用户的窗口 `USER_TOP_WINDOW`；
    /// - 刚还了前台（激活没有窗口的应用）、还没过 `layer_down_lag`：上一个被激活的应用的窗口
    ///   仍压着，不论问哪一点都回它（服务层核对哪一点都看得到「还没退下去」）；
    /// - 其余在前台应用的窗口里找包含这一点的：最近 raise 过的优先，其次主窗口。
    ///   前台应用没有窗口（备忘录夹具）就是 `None`。
    ///
    /// 光标窗口从不出现在结果里：真实平台取到的事实含光标窗口，经 `without_cursor_windows` 去掉之后才用。
    /// 排除光标窗口由 `without_cursor_windows` 的纯函数测试与实机覆盖，假系统不复现，直接给去掉之后的结果。
    fn topmost_window_at(&self, point: Point) -> Option<u32> {
        if let Some(window_id) = *self.covering_window.lock().unwrap() {
            return Some(window_id);
        }
        let log = self.activation_times.lock().unwrap().clone();
        if let Some(&(pid, at)) = log.last() {
            let now = Instant::now();
            let has_windows = self
                .app_by_pid(pid)
                .is_some_and(|app| !app.windows.is_empty());
            if has_windows && now < at + self.layer_up_lag {
                return Some(USER_TOP_WINDOW);
            }
            if !has_windows && now < at + self.layer_down_lag {
                let lingering = log
                    .iter()
                    .rev()
                    .nth(1)
                    .and_then(|&(previous, _)| self.app_by_pid(previous))
                    .and_then(|app| self.top_window_of(app, None));
                if lingering.is_some() {
                    return lingering;
                }
            }
        }
        let front = self.frontmost.lock().unwrap().clone()?;
        let app = self.apps.iter().find(|app| app.bundle_id == front)?;
        self.top_window_of(app, Some(point))
    }

    // ---------- 画中画 ----------

    fn start_view_capture(
        &self,
        window_id: u32,
        max_edge: u32,
        fps: u32,
    ) -> Result<Box<dyn ViewCapture>, SystemError> {
        if self.capture_permission_missing {
            return Err(SystemError::PermissionMissing(
                PermissionKind::ScreenRecording,
            ));
        }
        self.require(PermissionKind::ScreenRecording)?;
        if let Some(error) = self.view.start_error.lock().unwrap().clone() {
            return Err(error);
        }
        let window = self
            .window_by_id(window_id)
            .ok_or(SystemError::WindowUnavailable)?;
        if self.view.window_state_of(window_id) == FakeWindowState::Closed {
            return Err(SystemError::WindowUnavailable);
        }
        // 2 倍屏：像素是点的两倍，再按共用规则算取流尺寸。
        let size = self.view.size_of(window_id, window.info.frame);
        let (width, height) = stream_size(size.0 * 2.0, size.1 * 2.0, max_edge);
        self.view.captures.lock().unwrap().push(FakeCaptureStart {
            window_id,
            max_edge,
            fps,
            width,
            height,
        });
        Ok(Box::new(FakeCapture {
            window_id,
            config: ViewStreamConfig {
                codec: FAKE_CODEC.to_string(),
                width,
                height,
                // 与真实小程序一致：固定出 Annex B（关键帧前带 SPS/PPS），配置里不给 avcC。
                description: None,
            },
            view: self.view.clone(),
            sent: 0,
            size,
            max_edge,
        }))
    }

    fn watch_window(&self, pid: i32, window_id: u32) -> Box<dyn WindowWatch> {
        self.view.watches.lock().unwrap().push((pid, window_id));
        Box::new(FakeWatch {
            window_id,
            view: self.view.clone(),
            gone: self.window_by_id(window_id).is_none(),
        })
    }

    fn show_cursor_overlay(
        &self,
        slot: CursorSlot,
        overlay: CursorOverlay,
    ) -> Result<(), SystemError> {
        self.view
            .overlay_log
            .lock()
            .unwrap()
            .push(overlay_label(&overlay));
        let cursor_window = self.view.place_cursor(slot, overlay);
        // 照平台的做法放层级：这个编号的光标窗口挪到 `above` 的正前面，别的光标窗口不动。
        let mut order = self.seeded_order();
        order.retain(|id| *id != cursor_window);
        let at = order
            .iter()
            .position(|id| *id == overlay.above)
            .unwrap_or(0);
        order.insert(at, cursor_window);
        Ok(())
    }

    /// 只收这个编号的光标窗口，别的照旧；这个编号没显示时什么都不做。
    fn hide_cursor_overlay(&self, slot: CursorSlot) {
        let Some(cursor_window) = self.view.remove_cursor(slot) else {
            return;
        };
        self.view
            .overlay_log
            .lock()
            .unwrap()
            .push("hide".to_string());
        self.view
            .order
            .lock()
            .unwrap()
            .retain(|id| *id != cursor_window);
    }

    fn cursor_windows(&self) -> Vec<u32> {
        self.view
            .cursors_now()
            .into_iter()
            .map(|cursor| cursor.window_id)
            .collect()
    }

    fn window_state(&self, window_id: u32) -> Option<WindowInfo> {
        self.view.state_queries.fetch_add(1, Ordering::SeqCst);
        let window = self.window_by_id(window_id)?;
        let mut info = window.info.clone();
        let (width, height) = self.view.size_of(window_id, info.frame);
        info.frame.width = width;
        info.frame.height = height;
        match self.view.window_state_of(window_id) {
            FakeWindowState::Closed => return None,
            FakeWindowState::Minimized => info.minimized = true,
            FakeWindowState::OffScreen => info.on_screen = false,
            FakeWindowState::Normal => {}
        }
        Some(info)
    }

    /// 按屏幕上的次序（`FakeView::order`，含光标窗口）取紧贴在它前面的那个；关掉、最小化、不在当前桌面的窗口
    /// 不在屏上，不算。
    fn window_above(&self, window_id: u32) -> Option<u32> {
        let on_screen: Vec<u32> = self
            .seeded_order()
            .iter()
            .copied()
            .filter(|id| self.view.window_state_of(*id) == FakeWindowState::Normal)
            .collect();
        let at = on_screen.iter().position(|id| *id == window_id)?;
        at.checked_sub(1).map(|above| on_screen[above])
    }

    fn window_app(&self, window_id: u32) -> Option<RunningApp> {
        if self.view.window_state_of(window_id) == FakeWindowState::Closed {
            return None;
        }
        self.apps.iter().find_map(|app| {
            let pid = self.current_pid(app)?;
            app.windows
                .iter()
                .any(|window| window.info.window_id == window_id)
                .then(|| RunningApp {
                    bundle_id: app.bundle_id.clone(),
                    name: app.name.clone(),
                    pid,
                })
        })
    }

    fn process_alive(&self, pid: i32) -> bool {
        !self.view.exited.lock().unwrap().contains(&pid)
    }

    fn app_icon_png(&self, bundle_id: &str, size: u32) -> Result<Vec<u8>, SystemError> {
        self.view
            .icon_requests
            .lock()
            .unwrap()
            .push((bundle_id.to_string(), size));
        let app = self
            .apps
            .iter()
            .find(|app| app.bundle_id.eq_ignore_ascii_case(bundle_id))
            .ok_or(SystemError::AppNotFound)?;
        Ok(fake_icon_png(&app.bundle_id, size))
    }

    /// 含住这一点的窗口，从前往后：层号大的在前（同一层保持应用、窗口的原有顺序）。
    /// 只看在运行、窗口已经出现、没有最小化的应用。
    fn windows_at_point(&self, point: Point) -> Vec<WindowAtPoint> {
        if let Some(windows) = self.windows_at_point_override.lock().unwrap().clone() {
            return windows;
        }
        let mut found = Vec::new();
        for app in &self.apps {
            let Some(pid) = self.current_pid(app) else {
                continue;
            };
            if !self.windows_ready(app) {
                continue;
            }
            for window in &app.windows {
                let frame = window.info.frame;
                let inside = point.x >= frame.x
                    && point.x < frame.x + frame.width
                    && point.y >= frame.y
                    && point.y < frame.y + frame.height;
                if inside {
                    found.push(WindowAtPoint {
                        window_id: window.info.window_id,
                        pid,
                        layer: window.layer,
                    });
                }
            }
        }
        found.sort_by_key(|window| std::cmp::Reverse(window.layer));
        // 不插光标窗口：真实平台取到的事实含光标窗口，经 `without_cursor_windows` 去掉之后才用。
        // 排除光标窗口由 `without_cursor_windows` 的纯函数测试与实机覆盖，假系统不复现，直接给去掉之后的结果。
        found
    }

    /// 对程序坞做 AX 命中测试：点落在某个图标上就是点在了程序坞图标上。
    fn dock_icon_at(&self, point: Point) -> bool {
        self.dock_icons.iter().any(|icon| {
            point.x >= icon.x
                && point.x < icon.x + icon.width
                && point.y >= icon.y
                && point.y < icon.y + icon.height
        })
    }

    /// 配了分词结果就按它找；没配就按「字母数字连成一串」分（够 ASCII 用例用）。
    fn word_range(&self, text: &str, index: usize) -> Option<TextRange> {
        if !self.word_ranges.is_empty() {
            return self
                .word_ranges
                .iter()
                .find(|range| range.location <= index && index < range.location + range.length)
                .copied();
        }
        let units: Vec<(usize, char)> = text
            .chars()
            .scan(0, |offset, c| {
                let at = *offset;
                *offset += c.len_utf16();
                Some((at, c))
            })
            .collect();
        let at = units
            .iter()
            .position(|&(offset, c)| offset <= index && index < offset + c.len_utf16())?;
        if !units[at].1.is_alphanumeric() {
            return Some(TextRange {
                location: units[at].0,
                length: units[at].1.len_utf16(),
            });
        }
        let mut start = at;
        while start > 0 && units[start - 1].1.is_alphanumeric() {
            start -= 1;
        }
        let mut end = at;
        while end + 1 < units.len() && units[end + 1].1.is_alphanumeric() {
            end += 1;
        }
        let location = units[start].0;
        let last = units[end];
        Some(TextRange {
            location,
            length: last.0 + last.1.len_utf16() - location,
        })
    }

    fn displays(&self) -> Vec<Rect> {
        self.displays.clone()
    }

    fn user_moved_mouse_since(&self, since: Instant) -> bool {
        self.user_mouse_moved_at
            .lock()
            .unwrap()
            .is_some_and(|at| at >= since)
    }
}

/// 假系统流水里原始点击的写法：`raw_click:501:11:(110,220):x1:cmd`，不带 Cmd 写 `plain`。
pub fn raw_click_label(click: &RawClick) -> String {
    format!(
        "raw_click:{}:{}:{}:x{}:{}",
        click.pid,
        click.window_id,
        point_label(click.point),
        click.count,
        if click.command { "cmd" } else { "plain" }
    )
}

/// 假系统流水里的坐标写法：`(12,34)`。`f64` 的 `Display` 会把 `12.0` 印成 `12`。
pub fn point_label(point: Point) -> String {
    format!("({},{})", point.x, point.y)
}

/// 假系统流水里的键名写法（`return`、`escape`、`a` 这类）。
fn key_label(key: KeyName) -> String {
    match key {
        KeyName::Char(c) => c.to_string(),
        KeyName::Return => "return".to_string(),
        KeyName::Tab => "tab".to_string(),
        KeyName::Escape => "escape".to_string(),
        KeyName::Delete => "delete".to_string(),
        KeyName::Space => "space".to_string(),
        KeyName::Left => "left".to_string(),
        KeyName::Right => "right".to_string(),
        KeyName::Up => "up".to_string(),
        KeyName::Down => "down".to_string(),
    }
}

/// 假系统流水里的修饰键写法。
fn modifier_label(modifier: KeyModifier) -> &'static str {
    match modifier {
        KeyModifier::Cmd => "cmd",
        KeyModifier::Shift => "shift",
        KeyModifier::Alt => "alt",
        KeyModifier::Ctrl => "ctrl",
    }
}

/// 从 `node` 往下找包含 `point`（屏幕坐标）的最深节点，返回从 `node` 到它的路径。
/// 节点位置取不到（`frame` 为 `None`）时当它不占地方，也不再看它的子树。
fn hit_path(node: &FakeNode, point: Point) -> Option<Vec<FakeNode>> {
    let info = node.info().ok()?;
    let frame = info.frame?;
    let inside = point.x >= frame.x
        && point.x < frame.x + frame.width
        && point.y >= frame.y
        && point.y < frame.y + frame.height;
    if !inside {
        return None;
    }
    for child in node.children().ok()? {
        if let Some(mut path) = hit_path(&child, point) {
            path.insert(0, node.clone());
            return Some(path);
        }
    }
    Some(vec![node.clone()])
}

// ---------- 限额 ----------

/// 测试用限额：闲置时长缩短到 1 秒、等用户停下的上限缩到 300 毫秒，其余与默认值一致。
/// 不用 `Limits::default()`：默认值本身是被测对象。
pub fn test_limits() -> Limits {
    Limits {
        request_timeout: Duration::from_secs(10),
        launch_wait: Duration::from_secs(5),
        launch_watch: Duration::from_secs(90),
        focus_poll: Duration::from_millis(100),
        launch_front_check: Duration::from_millis(1),
        focus_watch_after_window: Duration::from_secs(3),
        focus_max_restores: 5,
        focus_watch_after_action: Duration::from_secs(3),
        focus_watch_after_launch: Duration::from_secs(10),
        // 等用户停下的上限缩到 300 毫秒：默认 8 秒会让每个「用户正在操作」的用例都白等 8 秒。
        // 默认值本身由 `short_grab.rs` 的用例对 `Limits::default()` 单独锁住。
        user_wait: Duration::from_millis(300),
        // 用户停手满多久才算停：与默认值一致（5 秒）。要等它过去的用例自己缩短（见 `yield_user.rs`）。
        user_quiet: Duration::from_secs(5),
        foreground_hold: Duration::from_secs(2),
        background_raw: true,
        ax_call_timeout: Duration::from_secs(1),
        max_nodes: 3_000,
        max_traversal: Duration::from_secs(3),
        idle_timeout: Duration::from_secs(1),
        // 光标静止降透明度与默认一致（2 秒）；要等它到点的用例自己缩短（见 `cursor_overlay.rs`）。
        cursor_idle_fade: Duration::from_secs(2),
        // 光标盯目标窗口缩到 10 毫秒：用例里等「立刻跟上」不用等满实机的间隔。
        cursor_follow_poll: Duration::from_millis(10),
        // 光标藏着时同样缩短：等「窗口回来后光标再出现」不用等满实机的半秒。
        cursor_hidden_poll: Duration::from_millis(20),
        // 等界面稳定的间隔缩到 10 毫秒、上限缩短，免得做过动作之后的每次读状态都多等；
        // 要看等待本身的用例自己给（见 `state_changes.rs`）。
        settle_poll: Duration::from_millis(10),
        settle_wait: Duration::from_millis(300),
        settle_loading_wait: Duration::from_millis(600),
        settle_capture_reserve: Duration::from_millis(200),
        // 等第一帧的时限与默认一致（5 秒）；要等它到点的用例自己缩短（见 `view_stream.rs`）。
        view_first_frame: Duration::from_secs(5),
    }
}

/// 自己给限额的服务。
pub fn service_with_limits(system: FakeSystem, limits: Limits) -> Service<FakeSystem> {
    Service::new(system, limits, PeerCheck::SameUser)
}

// ---------- JSON-RPC 收发 ----------

/// 测试里默认的调用方：没有登记父进程，不会被当成 FtAi 的子孙。
pub const PEER: Peer = Peer {
    pid: 4242,
    uid: 501,
};

pub fn service(system: FakeSystem) -> Service<FakeSystem> {
    Service::new(system, test_limits(), PeerCheck::SameUser)
}

/// 拼一行请求（不含换行）。
pub fn request_line(id: Value, method: &str, params: Option<Value>) -> String {
    let mut request = json!({ "jsonrpc": "2.0", "id": id, "method": method });
    if let Some(params) = params {
        request["params"] = params;
    }
    request.to_string()
}

/// 把服务回的一行解析成 JSON，并核对它只占一行。
pub fn parse_reply(reply: &str) -> Value {
    assert!(!reply.contains('\n'), "一个回复只能占一行：{reply}");
    serde_json::from_str(reply).unwrap_or_else(|e| panic!("回复不是合法 JSON（{e}）：{reply}"))
}

pub fn call(service: &Service<FakeSystem>, method: &str, params: Option<Value>) -> Value {
    call_as(service, PEER, method, params)
}

pub fn call_as(
    service: &Service<FakeSystem>,
    peer: Peer,
    method: &str,
    params: Option<Value>,
) -> Value {
    let line = request_line(json!(1), method, params);
    let reply = service
        .handle_line(&line, peer)
        .expect("带 id 的请求必须有回复");
    parse_reply(&reply)
}

/// 取成功回复的结果；是错误就让测试失败并打印回复。
pub fn result_of<T: DeserializeOwned>(reply: &Value) -> T {
    assert!(reply.get("error").is_none(), "期望成功，实际：{reply}");
    serde_json::from_value(reply["result"].clone())
        .unwrap_or_else(|e| panic!("结果形状不对（{e}）：{reply}"))
}

/// 取业务错误的错误码；不是业务错误就让测试失败并打印回复。
pub fn business_code(reply: &Value) -> String {
    assert_eq!(
        reply["error"]["code"], -32000,
        "期望业务错误，实际：{reply}"
    );
    reply["error"]["data"]["code"]
        .as_str()
        .unwrap_or_else(|| panic!("业务错误要有 data.code：{reply}"))
        .to_string()
}

/// 取协议层错误码。
pub fn rpc_code(reply: &Value) -> i64 {
    reply["error"]["code"]
        .as_i64()
        .unwrap_or_else(|| panic!("期望错误回复，实际：{reply}"))
}

/// `text` 里有没有 `number` 这个独立的数字（前后不紧挨别的数字）。
pub fn has_number(text: &str, number: usize) -> bool {
    let chars: Vec<char> = text.chars().collect();
    let target: Vec<char> = number.to_string().chars().collect();
    (0..chars.len()).any(|start| {
        let end = start + target.len();
        end <= chars.len()
            && chars[start..end] == target[..]
            && (start == 0 || !chars[start - 1].is_ascii_digit())
            && (end == chars.len() || !chars[end].is_ascii_digit())
    })
}

/// 输入监视看到的用户输入。服务拿走假系统之后，测试经它模拟「用户在某处按键、按鼠标、滚动、移动」。
///
/// 算在哪个进程头上**由系统的规则判定**：光标下面是谁走 `pointer_owner`（与 `System::pointer_owner_at`
/// 同一条规则），这次输入算在谁头上走 `input_target`，与真实输入监视同一条路，这里不自己算。
#[derive(Clone)]
pub struct UserHands {
    frontmost: Arc<Mutex<Option<String>>>,
    pids: Vec<(String, i32)>,
    /// 各窗口的位置与身份，按假系统里应用、窗口的顺序（从前往后）。
    windows: Vec<(Rect, WindowAtPoint)>,
    dock_icons: Vec<Rect>,
    interactions: Arc<Mutex<HashMap<i32, Instant>>>,
    idle: Arc<Mutex<f64>>,
    mouse_idle: Arc<Mutex<f64>>,
}

impl UserHands {
    /// 用户此刻的一次输入：`kind` 是哪类输入，`at` 是光标位置（屏幕坐标），`on_menu_bar` 是光标在不在菜单栏上。
    pub fn input(&self, kind: InputKind, at: Point, on_menu_bar: bool) {
        self.input_ago(kind, at, on_menu_bar, Duration::ZERO);
    }

    /// 用户停手：键鼠与鼠标的「最近一次外部输入」都挪回很久以前（实机上两样一起变老）。
    pub fn stop(&self) {
        *self.idle.lock().unwrap() = f64::INFINITY;
        *self.mouse_idle.lock().unwrap() = f64::INFINITY;
    }

    /// 用户在 `ago` 以前的一次输入。
    ///
    /// 不论算不算在某个应用头上，全局的「最近有外部输入」（`idle`）都随之刷新：假系统里它不随时间变老，
    /// 之后一直算「用户刚动过」。
    pub fn input_ago(&self, kind: InputKind, at: Point, on_menu_bar: bool, ago: Duration) {
        let front = self.frontmost.lock().unwrap().clone();
        let front_pid = front.and_then(|bundle_id| {
            self.pids
                .iter()
                .find(|(own, _)| own.eq_ignore_ascii_case(&bundle_id))
                .map(|(_, pid)| *pid)
        });
        // 不插光标窗口：真实平台取到的事实含光标窗口，经 `without_cursor_windows` 去掉之后才判给谁。
        // 排除光标窗口由 `without_cursor_windows` 的纯函数测试与实机覆盖，假系统不复现，直接给去掉之后的结果。
        let under: Vec<WindowAtPoint> = self
            .windows
            .iter()
            .filter(|(frame, _)| rect_contains(frame, at))
            .map(|(_, window)| *window)
            .collect();
        let on_dock_icon = self.dock_icons.iter().any(|icon| rect_contains(icon, at));
        let pointer = pointer_owner(&under, on_dock_icon);
        if let Some(pid) = input_target(kind, front_pid, pointer, on_menu_bar) {
            touch_app(&self.interactions, pid, ago);
        }
        let mut idle = self.idle.lock().unwrap();
        *idle = idle.min(ago.as_secs_f64());
        if kind != InputKind::Key {
            let mut mouse_idle = self.mouse_idle.lock().unwrap();
            *mouse_idle = mouse_idle.min(ago.as_secs_f64());
        }
    }
}

fn rect_contains(frame: &Rect, point: Point) -> bool {
    point.x >= frame.x
        && point.x < frame.x + frame.width
        && point.y >= frame.y
        && point.y < frame.y + frame.height
}

/// 记下进程 `pid` 在 `ago` 以前被用户操作过。可以在服务跑起来之后用克隆出来的 `app_interactions` 调。
pub fn touch_app(interactions: &Arc<Mutex<HashMap<i32, Instant>>>, pid: i32, ago: Duration) {
    let at = Instant::now()
        .checked_sub(ago)
        .expect("系统开机时间短于要倒推的时长");
    interactions.lock().unwrap().insert(pid, at);
}

/// 直接写到进程的 stderr：测试通过时 cargo 也照样显示（`eprintln!` 会被测试框架捕获）。
pub fn note(message: &str) {
    use std::io::Write;
    let _ = writeln!(std::io::stderr(), "【注】{message}");
}

// ---------- 后台投递与短抢前台共用 ----------

/// 用户正在用的前台应用：备忘录。短抢前台做完要把前台还给它。
pub const NOTES: &str = "com.apple.Notes";
pub const NOTES_PID: i32 = 777;
/// 文本编辑的进程号（`textedit()` 与下面两个夹具一致）。
pub const TEXTEDIT_PID: i32 = 501;

/// 用户的前台应用，没有窗口：只为让假系统认得它的进程号，好把前台还给它。
pub fn notes() -> FakeApp {
    app(NOTES, "备忘录", NOTES_PID, Vec::new())
}

/// 程序坞的进程号。
pub const DOCK_PID: i32 = 9001;
/// 程序坞那个铺满屏幕的窗口号。
pub const DOCK_WINDOW: u32 = 9002;
/// 程序坞铺屏窗口所在的层（`CGWindowLayer`）。它不接鼠标，却总是第一个含住屏幕上的点。
pub const DOCK_LAYER: i64 = 20;

/// 程序坞：一个铺满整块屏幕、第 20 层的窗口。
pub fn dock() -> FakeApp {
    let display = rect(0.0, 0.0, 1920.0, 1080.0);
    app(
        "com.apple.dock",
        "程序坞",
        DOCK_PID,
        vec![FakeWindow {
            info: WindowInfo {
                window_id: DOCK_WINDOW,
                title: None,
                main: false,
                focused: false,
                minimized: false,
                on_screen: true,
                frame: display,
            },
            root: n("AXWindow").frame(0.0, 0.0, 1920.0, 1080.0).build(),
            root_delay: Duration::ZERO,
            layer: DOCK_LAYER,
            panel: false,
        }],
    )
}

/// 文本编辑在后台（一个主窗口 `DOC_WINDOW`，内容是 `root`），用户正在用备忘录。
pub fn textedit_behind_notes(root: FakeNode) -> FakeSystem {
    FakeSystem::new()
        .with_app(app(
            TEXTEDIT,
            "文本编辑",
            TEXTEDIT_PID,
            vec![window(DOC_WINDOW, true, root)],
        ))
        .with_app(notes())
        .with_frontmost(NOTES)
}

/// 文本编辑本来就在前台。
pub fn textedit_in_front(root: FakeNode) -> FakeSystem {
    FakeSystem::new()
        .with_app(app(
            TEXTEDIT,
            "文本编辑",
            TEXTEDIT_PID,
            vec![window(DOC_WINDOW, true, root)],
        ))
        .with_app(notes())
        .with_frontmost(TEXTEDIT)
}

/// 读文本编辑 `DOC_WINDOW` 的状态。
pub fn read_state(service: &Service<FakeSystem>) -> cu_protocol::AppStateResult {
    read_state_of(service, DOC_WINDOW)
}

pub fn read_state_of(service: &Service<FakeSystem>, window_id: u32) -> cu_protocol::AppStateResult {
    result_of(&call(
        service,
        "app.state",
        Some(json!({ "bundle_id": TEXTEDIT, "window_id": window_id })),
    ))
}

/// 编号表里第一个这个角色的元素的编号。
pub fn index_by_role(state: &cu_protocol::AppStateResult, role: &str) -> u32 {
    state
        .elements
        .iter()
        .find(|element| element.role == role)
        .unwrap_or_else(|| panic!("编号表里没有 {role}：{:?}", state.elements))
        .index
}

/// 对文本编辑的 `DOC_WINDOW` 做一个动作：`extra` 合进 `bundle_id` 与 `window_id`。
pub fn act(service: &Service<FakeSystem>, method: &str, extra: Value) -> Value {
    act_on(service, method, DOC_WINDOW, extra)
}

pub fn act_on(service: &Service<FakeSystem>, method: &str, window_id: u32, extra: Value) -> Value {
    let mut params = json!({ "bundle_id": TEXTEDIT, "window_id": window_id });
    if let (Some(params), Value::Object(extra)) = (params.as_object_mut(), extra) {
        params.extend(extra);
    }
    call(service, method, Some(params))
}

/// 成功回复里的结果字段（线上 JSON），断言新字段时直接看线上形状。
pub fn wire(reply: &Value) -> &Value {
    assert!(reply.get("error").is_none(), "期望成功，实际：{reply}");
    &reply["result"]
}

/// 文本编辑窗口里的一次原始点击。
pub fn raw(window_id: u32, x: f64, y: f64, count: u32, command: bool) -> RawClick {
    RawClick {
        pid: TEXTEDIT_PID,
        window_id,
        point: Point { x, y },
        count,
        command,
    }
}

/// 流水里与短抢前台有关的几类：暂扣、放回、激活、各种投递、光标移动。raise 等别的不看。
pub fn grab_flow(events: &Arc<Mutex<Vec<String>>>) -> Vec<String> {
    events
        .lock()
        .unwrap()
        .iter()
        .filter(|event| {
            [
                "hold",
                "release",
                "activate:",
                "raw_click:",
                "raw_wheel:",
                "post_",
                "drag_mouse:",
                "move_mouse:",
                "scroll_wheel:",
            ]
            .iter()
            .any(|prefix| event.starts_with(prefix))
        })
        .cloned()
        .collect()
}

/// `move_mouse` 回到光标原位那一条流水。
pub fn cursor_home_event() -> String {
    format!("move_mouse:{}", point_label(CURSOR_HOME))
}
