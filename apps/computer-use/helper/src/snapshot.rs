//! 把一个窗口的 AX 树裁剪、编号成编号表，以及在编号表里搜索。与平台无关。
//!
//! 为什么要裁剪：原型实测访达一个窗口的完整 AX 树约 2.7 万 token，
//! 大部分是没有文字、没有动作的中间分组层，对模型没有用。

use crate::system::{AxError, AxNode, NodeInfo, SHEET_ROLE};
use cu_protocol::{
    Element, ElementChange, MAX_LISTED_CHANGES, Rect, StateChanges, Truncation, truncate_value,
};
use std::collections::{HashMap, VecDeque};
use std::time::{Duration, Instant};

/// 一次遍历的上限，先到哪个算哪个。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TraversalLimits {
    /// 最多访问的节点数（含被裁掉的分组层与窗口本身以外的全部节点）。
    pub max_nodes: usize,
    /// 最长遍历时间。
    pub max_duration: Duration,
}

/// 一次 `app.state` 得到的编号表。
#[derive(Debug, Clone, PartialEq)]
pub struct ElementTable {
    /// 整个窗口（裁剪后）的元素，编号从 1 起连续。
    /// 只收可操作的元素（有动作或值可写）、带文字的元素（标题、值、说明任一非空）与有焦点的元素；
    /// 其余节点不编号，它下面的节点上提一层（深度减一）。
    pub elements: Vec<Element>,
    /// 有键盘焦点的元素的编号。
    pub focused: Option<u32>,
    /// 焦点元素里选中的文字。
    pub selected_text: Option<String>,
    /// 遍历被截断的原因。
    pub truncated: Option<Truncation>,
    /// 可滚动的容器只读了看得见的那部分时，滚出可视区、没读的子元素个数（见 [`AxNode::hidden_children`]）。
    pub hidden_items: usize,
}

/// 遍历以 `window` 为根的 AX 树，裁剪、编号。
///
/// - 窗口节点本身不进编号表，它的 frame 作为原点，元素位置换算成窗口内的点；
/// - 值截到 `MAX_VALUE_CHARS` 个字符；
/// - 节点数或时间到上限就停，`truncated` 写明原因；
/// - 单个节点读失败就跳过它（及其子树），不让整次遍历失败；只有窗口节点读失败才返回错误。
pub fn build_table<N: AxNode>(
    window: &N,
    limits: &TraversalLimits,
) -> Result<ElementTable, AxError> {
    // 只取数据的调用方不需要元素引用：遍历与裁剪规则只有 `build_snapshot` 一份实现。
    Ok(build_snapshot(window, limits)?.table)
}

/// 一次 `app.state` 的结果：编号表，加上每个编号对应的 AX 元素引用。
///
/// 为什么要有引用：动作要落到 `app.state` 当时读到的那个元素上，而不是按编号重新走一遍树。
/// `nodes` 与 `table.elements` 一一对应（`nodes[i]` 是编号 `i + 1`）；没被编号的节点不留引用。
/// 只要数据的调用方用 `build_table`。
///
/// 为什么不给 `ElementTable` 加一个引用字段：它是与平台无关的数据结构，带上节点类型就得整体泛型化，
/// 而现有按数据用它的调用方与测试不必知道节点类型。这个包装放在服务层能看见的位置更合适。
pub struct Snapshot<N: AxNode> {
    pub table: ElementTable,
    pub nodes: Vec<N>,
    /// 读这张表时窗口在屏幕上的原点。动作前核对位置要用它把表里的窗口内坐标换回屏幕坐标：
    /// 之后窗口可能被挪走，那时再问系统要原点会把整张表都算成过期。
    pub origin: Option<(f64, f64)>,
    /// 遍历时见过加载迹象（进度条、忙碌转圈，见 [`LOADING_ROLES`]）：等界面稳定时据此多等一段。
    /// 转圈通常没有文字、没有动作，不进编号表，所以在遍历时记，不从编号表里找。
    pub loading: bool,
    /// 窗口上挂着的弹窗（sheet）在编号表里各占哪一段（下标，从 0 起），外层在前。它们画在窗口内容上面，
    /// 编号却排在最前，按坐标对元素时要单独看（见 service 的 `table_element_over`）。
    pub sheets: Vec<std::ops::Range<usize>>,
}

/// 算作「还在加载」的角色：进度条与忙碌转圈。
pub const LOADING_ROLES: [&str; 2] = ["AXProgressIndicator", "AXBusyIndicator"];

/// 遍历并编号，同时留下每个编号的元素引用。裁剪规则与 `build_table` 相同。
///
/// 窗口上挂着弹窗时先读弹窗、再读窗口自己的内容：弹窗开着时能操作的只有它，AX 树里它却排在最后，内容多的窗口
/// 列出的前几十个全是被它挡住的，「确定」这类按钮列不出来；读到节点数、时长上限时甚至根本读不到它。
pub fn build_snapshot<N: AxNode>(
    window: &N,
    limits: &TraversalLimits,
) -> Result<Snapshot<N>, AxError> {
    let started = Instant::now();
    let window_info = window.info()?;
    // 元素位置换算成窗口内的点；窗口自己取不到位置时只能原样给屏幕坐标。
    let origin = window_info.frame.map(|frame| (frame.x, frame.y));

    let mut table = ElementTable {
        elements: Vec::new(),
        focused: None,
        selected_text: None,
        truncated: None,
        hidden_items: 0,
    };
    let mut nodes: Vec<N> = Vec::new();
    // 第一个自报 `AXFocused` 的元素（编号与选中文字）。应用级焦点读不到时（Chromium 内核的应用
    // 在后台）编号表里没有 `focused` 的元素，才拿它当焦点；读得到时它不起作用（访达侧栏的每个
    // 格子都报自己有焦点）。
    let mut self_focused: Option<(u32, Option<String>)> = None;

    // 用显式栈做先序遍历：网页内容的 AX 树可能很深，递归会有栈溢出的风险。
    // 栈里放（节点，它若被编号时的深度）；子节点倒序压栈，弹出时就是原来的顺序。
    let mut stack: Vec<(N, u32)> = sheets_first(window.children()?)
        .into_iter()
        .rev()
        .map(|n| (n, 0))
        .collect();
    let mut visited = 0usize;
    let mut loading = false;
    let mut sheets: Vec<std::ops::Range<usize>> = Vec::new();
    // 还没读完的弹窗：读完它那棵子树时栈的高度，与它在 `sheets` 里的位置。
    let mut open_sheets: Vec<(usize, usize)> = Vec::new();
    while let Some((node, depth)) = stack.pop() {
        while let Some(&(floor, sheet)) = open_sheets.last()
            && stack.len() < floor
        {
            sheets[sheet].end = table.elements.len();
            open_sheets.pop();
        }
        // 先判上限再读节点：每读一个节点都可能跨进程问对方应用，慢应用要靠这里及时停下。
        if visited >= limits.max_nodes {
            table.truncated = Some(Truncation::NodeLimit);
            break;
        }
        if started.elapsed() >= limits.max_duration {
            table.truncated = Some(Truncation::TimeLimit);
            break;
        }
        visited += 1;

        // 读失败（元素已失效、对方超时）就跳过它和它的子树，不让整次遍历失败。
        let Ok(info) = node.info() else {
            continue;
        };
        if LOADING_ROLES.contains(&info.role.as_str()) {
            loading = true;
        }
        if info.focused && table.selected_text.is_none() {
            table.selected_text = info
                .selected_text
                .as_deref()
                .filter(|text| !text.is_empty())
                .map(truncate_value);
        }

        let kept = keeps(&info);
        let child_depth = if kept {
            // 没文字、不可操作、没焦点的节点不编号，子节点上提到它的位置（深度不加）。
            depth + 1
        } else {
            depth
        };
        let is_sheet = info.role == SHEET_ROLE;
        if is_sheet {
            open_sheets.push((stack.len(), sheets.len()));
            sheets.push(table.elements.len()..table.elements.len());
        }
        // 先取子节点再把节点本身收进 `nodes`：`children` 借的是这个节点，
        // 一旦把它移走就借不到了。容器报了看得见的那部分就只读那部分（见
        // `system::visible_subset`）：滚出可视区的行不读、不编号。
        let children = node.visible_children().ok();
        // 略过的行累加起来：编号表与查找结果据此告诉模型还有几行没读、要用先滚动。
        if children.is_some() {
            table.hidden_items += node.hidden_children();
        }
        if kept {
            let index = table.elements.len() as u32 + 1;
            if info.focused && table.focused.is_none() {
                table.focused = Some(index);
            }
            if info.self_focused && self_focused.is_none() {
                let selected = info
                    .selected_text
                    .as_deref()
                    .filter(|text| !text.is_empty())
                    .map(truncate_value);
                self_focused = Some((index, selected));
            }
            table.elements.push(element_of(index, depth, info, origin));
            // `nodes[i]` 对应编号 `i + 1`：两边按同一顺序压入，长度自然一致。
            nodes.push(node);
        }
        if let Some(children) = children {
            // 弹窗上还能再挂弹窗，同样先读里层的。
            let children = if is_sheet {
                sheets_first(children)
            } else {
                children
            };
            stack.extend(children.into_iter().rev().map(|child| (child, child_depth)));
        }
    }
    for (_, sheet) in open_sheets {
        sheets[sheet].end = table.elements.len();
    }
    if table.focused.is_none()
        && let Some((index, selected)) = self_focused
    {
        table.focused = Some(index);
        if let Some(element) = table.elements.get_mut(index as usize - 1) {
            element.focused = true;
        }
        if table.selected_text.is_none() {
            table.selected_text = selected;
        }
    }
    Ok(Snapshot {
        table,
        nodes,
        origin,
        loading,
        sheets,
    })
}

/// 把弹窗（sheet）排到最前，其余保持原来的顺序。
fn sheets_first<N: AxNode>(children: Vec<N>) -> Vec<N> {
    let (mut sheets, rest): (Vec<N>, Vec<N>) = children.into_iter().partition(AxNode::is_sheet);
    sheets.extend(rest);
    sheets
}

/// 两次读到的界面是不是一样（等界面稳定用）：元素的文字、状态、层级与顺序都一样就算一样，
/// 不看位置：动画、滚动条之类只让位置抖动，等它停下没有意义，也可能永远停不下。
pub fn same_state(before: &ElementTable, after: &ElementTable) -> bool {
    before.selected_text == after.selected_text
        && before.elements.len() == after.elements.len()
        && before
            .elements
            .iter()
            .zip(&after.elements)
            .all(|(a, b)| without_frame(a) == without_frame(b))
}

fn without_frame(element: &Element) -> Element {
    Element {
        frame: None,
        ..element.clone()
    }
}

/// 认同一个元素用的键：角色、子角色、标题、说明（编号每次读都重排，不能用编号认）。
fn identity(element: &Element) -> (&str, Option<&str>, Option<&str>, Option<&str>) {
    (
        element.role.as_str(),
        element.subrole.as_deref(),
        element.title.as_deref(),
        element.description.as_deref(),
    )
}

/// 这几项变了算「变化」；只挪了位置不算。
fn state_differs(before: &Element, after: &Element) -> bool {
    before.value != after.value
        || before.enabled != after.enabled
        || before.selected != after.selected
        || before.focused != after.focused
}

/// 相对上一次读状态的变化。先按元素引用对上（两次读到的是同一个界面元素），对不上的再按 [`identity`]
/// 对上，同一个键出现多次的按出现顺序一一对上；都对不上的，这次有的是新增、上次有的是消失。
/// 三类各自的个数是全部的；列出来的合计最多 [`MAX_LISTED_CHANGES`] 条，先列变化（最能说明上一个动作的效果），
/// 再列新增、消失。
///
/// 为什么先按引用：文字元素的内容在值里，名字基本为空，只按角色和名字对就只能按顺序配对；列表顶部插入或
/// 滚动一行，后面的行全被错配成「变化」，名额被噪声占满。`before_nodes`、`after_nodes` 与两份元素一一对应，
/// 给不全（长度对不上）时只按名字对。
pub fn diff_elements<N: AxNode>(
    before: &[Element],
    before_nodes: &[N],
    after: &[Element],
    after_nodes: &[N],
) -> StateChanges {
    // 每个这次的元素对上的上次元素的位置；没对上为 None。
    let mut pair: Vec<Option<usize>> = vec![None; after.len()];
    let mut matched = vec![false; before.len()];
    if before_nodes.len() == before.len() && after_nodes.len() == after.len() {
        // 按引用：先按哈希分桶，桶里再用 `is_same` 确认（哈希可能撞上）。
        let mut buckets: HashMap<u64, Vec<usize>> = HashMap::new();
        for (i, node) in before_nodes.iter().enumerate() {
            if let Some(hash) = node.identity_hash() {
                buckets.entry(hash).or_default().push(i);
            }
        }
        for (k, node) in after_nodes.iter().enumerate() {
            let Some(candidates) = node.identity_hash().and_then(|hash| buckets.get(&hash)) else {
                continue;
            };
            if let Some(&i) = candidates
                .iter()
                .find(|&&i| !matched[i] && before_nodes[i].is_same(node))
            {
                matched[i] = true;
                pair[k] = Some(i);
            }
        }
    }
    // 剩下的按角色与名字、按出现顺序对。
    let mut pending: HashMap<_, VecDeque<usize>> = HashMap::new();
    for (i, element) in before.iter().enumerate() {
        if !matched[i] {
            pending.entry(identity(element)).or_default().push_back(i);
        }
    }
    for (k, element) in after.iter().enumerate() {
        if pair[k].is_some() {
            continue;
        }
        if let Some(i) = pending
            .get_mut(&identity(element))
            .and_then(VecDeque::pop_front)
        {
            matched[i] = true;
            pair[k] = Some(i);
        }
    }
    let mut added = Vec::new();
    let mut changed = Vec::new();
    for (k, element) in after.iter().enumerate() {
        match pair[k] {
            Some(i) => {
                if state_differs(&before[i], element) {
                    changed.push(ElementChange {
                        before: before[i].clone(),
                        after: element.clone(),
                    });
                }
            }
            None => added.push(element.clone()),
        }
    }
    let removed: Vec<Element> = before
        .iter()
        .zip(&matched)
        .filter(|(_, matched)| !**matched)
        .map(|(element, _)| element.clone())
        .collect();

    let (added_count, removed_count, changed_count) = (added.len(), removed.len(), changed.len());
    let mut room = MAX_LISTED_CHANGES;
    let changed = take_listed(changed, &mut room);
    let added = take_listed(added, &mut room);
    let removed = take_listed(removed, &mut room);
    StateChanges {
        added_count,
        removed_count,
        changed_count,
        added,
        removed,
        changed,
    }
}

/// 节点要不要进编号表：带文字（标题、值、说明任一非空）、可操作或有焦点（含自报的焦点）。
///
/// - 「可操作」= 有 AX 动作或值可写（见 `value_settable`）：空文本框通常一个动作都没有，
///   只能靠值可写认出来；
/// - 有焦点的节点无论如何都留：模型要知道键盘输入会落到哪里。
fn keeps(info: &NodeInfo) -> bool {
    let has_text = [&info.title, &info.value, &info.description]
        .into_iter()
        .any(|text| text.as_deref().is_some_and(|text| !text.is_empty()));
    let operable = !info.actions.is_empty() || value_settable(info);
    has_text || operable || info.focused || info.self_focused
}

/// 节点的「值可写」算不算数。分组（`AXGroup`）的不算：Chromium 系应用把所有分组都报成值可写，
/// 照单全收会让网页里成片的空分组都被保留、标成可写，摘要被它们挤满。
/// 其他角色（文本框、滚动条、滚动区域等）照实。
fn value_settable(info: &NodeInfo) -> bool {
    info.value_settable && info.role != "AXGroup"
}

fn element_of(index: u32, depth: u32, info: NodeInfo, origin: Option<(f64, f64)>) -> Element {
    // 文字一律截到 MAX_VALUE_CHARS 个字符：标题、说明在网页里也可能是整段文字。
    let text = |value: Option<String>| {
        value
            .filter(|text| !text.is_empty())
            .map(|text| truncate_value(&text))
    };
    let frame = info.frame.map(|frame| match origin {
        Some((x, y)) => Rect {
            x: frame.x - x,
            y: frame.y - y,
            ..frame
        },
        None => frame,
    });
    // 含 NaN / ±inf 的 frame 整个丢掉：系统「天气」的 AX 树里 0×0 的 AXGroup 会报这种位置，
    // 原样交给协议后 `serde_json` 把它们写成 `null`，插件反序列化整条回复都失败。
    // 判定放在换算之后：减窗口原点本身也可能算出非有限值，要拦的是最终交给协议的那组数。
    // 0×0 但四个值都有限的矩形是合法的，不能一起丢。
    let frame = frame.filter(|frame| {
        frame.x.is_finite()
            && frame.y.is_finite()
            && frame.width.is_finite()
            && frame.height.is_finite()
    });
    // 下面构造时字段会被逐个移走，先算好。
    let settable = value_settable(&info);
    Element {
        index,
        role: info.role,
        subrole: info.subrole.filter(|subrole| !subrole.is_empty()),
        title: text(info.title),
        value: text(info.value),
        description: text(info.description),
        enabled: info.enabled,
        focused: info.focused,
        selected: info.selected,
        actions: info.actions,
        value_settable: settable,
        frame,
        depth,
    }
}

impl ElementTable {
    /// 在编号表里搜：`role` 整串相等；`text` 在标题、值、说明里找包含它的（不区分大小写）；
    /// 两个都给时都要满足。按编号顺序返回最多 `limit` 个，编号沿用表里的，不另编。
    pub fn find(&self, role: Option<&str>, text: Option<&str>, limit: usize) -> Vec<Element> {
        // 不区分大小写：两边都转小写再做子串匹配（按 Unicode 规则，不只 ASCII）。
        let needle = text.map(str::to_lowercase);
        let matches_text = |element: &Element| match &needle {
            None => true,
            Some(needle) => [&element.title, &element.value, &element.description]
                .into_iter()
                .flatten()
                .any(|text| text.to_lowercase().contains(needle.as_str())),
        };
        self.elements
            .iter()
            .filter(|element| role.is_none_or(|role| element.role == role))
            .filter(|element| matches_text(element))
            .take(limit)
            .cloned()
            .collect()
    }
}

/// 按剩下的名额截断一个列表，并扣掉用掉的名额。
fn take_listed<T>(mut list: Vec<T>, room: &mut usize) -> Vec<T> {
    list.truncate(*room);
    *room -= list.len();
    list
}
