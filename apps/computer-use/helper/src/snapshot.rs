//! 把一个窗口的 AX 树裁剪、编号成编号表，以及在编号表里搜索。与平台无关。
//!
//! 为什么要裁剪：原型实测访达一个窗口的完整 AX 树约 2.7 万 token，
//! 大部分是没有文字、没有动作的中间分组层，对模型没有用。

use crate::system::{AxError, AxNode, NodeInfo};
use cu_protocol::{Element, Rect, Truncation, truncate_value};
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
}

/// 遍历并编号，同时留下每个编号的元素引用。裁剪规则与 `build_table` 相同。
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
    };
    let mut nodes: Vec<N> = Vec::new();
    // 第一个自报 `AXFocused` 的元素（编号与选中文字）。应用级焦点读不到时（Chromium 内核的应用
    // 在后台）编号表里没有 `focused` 的元素，才拿它当焦点；读得到时它不起作用（访达侧栏的每个
    // 格子都报自己有焦点）。
    let mut self_focused: Option<(u32, Option<String>)> = None;

    // 用显式栈做先序遍历：网页内容的 AX 树可能很深，递归会有栈溢出的风险。
    // 栈里放（节点，它若被编号时的深度）；子节点倒序压栈，弹出时就是原来的顺序。
    let mut stack: Vec<(N, u32)> = window
        .children()?
        .into_iter()
        .rev()
        .map(|n| (n, 0))
        .collect();
    let mut visited = 0usize;
    while let Some((node, depth)) = stack.pop() {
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
        // 先取子节点再把节点本身收进 `nodes`：`children` 借的是这个节点，
        // 一旦把它移走就借不到了。
        let children = node.children().ok();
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
            stack.extend(children.into_iter().rev().map(|child| (child, child_depth)));
        }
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
    })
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
