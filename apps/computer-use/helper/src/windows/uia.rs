//! Windows UI Automation（UIA）无障碍树后端（参考 `mediar-ai/terminator`）：
//!
//! - 通过 COM MTA（`COINIT_MULTITHREADED`）初始化 `CUIAutomation`，安全跨线程持有 `IUIAutomationElement`；
//! - 将 Windows UIA `ControlType` 与 `Pattern` 映射为协议与 `service.rs` 统一的规范角色和动作名
//!   （`AXButton` / `AXTextField` / `AXScrollBar` / `AXPress` / `AXShowMenu` 等），无缝复用
//!   `snapshot.rs` 裁剪、编号与 `service.rs` 分层执行逻辑；
//! - 对 Chromium / Electron 窗口先发送 `WM_GETOBJECT(OBJID_CLIENT)` 唤醒无障碍树；
//! - 遇到自绘控件（如未接 AccessKit 的 GPUI 软件、企微自绘卡片、Canvas）时，`element_at_position`
//!   返回 `Ok(None)`，由 `service.rs` 自动衔接视觉截图 + 原始坐标点击回退。

use crate::system::{AxError, AxNode, NodeInfo, SystemError, TextRange, ax_code};
use crate::windows::apps::{
    hwnd_from_id, is_chromium, point_to_win, primary_hwnd_for_pid, rect_to_protocol,
};
use cu_protocol::{Point, Rect};
use std::cell::Cell;
use std::time::{Duration, Instant};
use windows::Win32::Foundation::{HWND, LPARAM, RPC_E_CHANGED_MODE, S_FALSE, S_OK, WPARAM};
use windows::Win32::System::Com::{
    CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx, CoUninitialize,
};
use windows::Win32::UI::Accessibility::{
    CUIAutomation, ExpandCollapseState_Expanded, IUIAutomation, IUIAutomationElement,
    IUIAutomationExpandCollapsePattern, IUIAutomationInvokePattern, IUIAutomationRangeValuePattern,
    IUIAutomationScrollPattern, IUIAutomationSelectionItemPattern, IUIAutomationTextPattern,
    IUIAutomationTogglePattern, IUIAutomationTreeWalker, IUIAutomationValuePattern,
    ToggleState_Indeterminate, ToggleState_On, UIA_ButtonControlTypeId, UIA_CONTROLTYPE_ID,
    UIA_CheckBoxControlTypeId, UIA_ComboBoxControlTypeId, UIA_DataGridControlTypeId,
    UIA_DataItemControlTypeId, UIA_DocumentControlTypeId, UIA_EditControlTypeId,
    UIA_ExpandCollapsePatternId, UIA_GroupControlTypeId, UIA_HeaderControlTypeId,
    UIA_HeaderItemControlTypeId, UIA_HyperlinkControlTypeId, UIA_ImageControlTypeId,
    UIA_InvokePatternId, UIA_ListControlTypeId, UIA_ListItemControlTypeId,
    UIA_MenuBarControlTypeId, UIA_MenuControlTypeId, UIA_MenuItemControlTypeId,
    UIA_PaneControlTypeId, UIA_RadioButtonControlTypeId, UIA_RangeValuePatternId,
    UIA_ScrollBarControlTypeId, UIA_ScrollPatternId, UIA_SelectionItemPatternId,
    UIA_SliderControlTypeId, UIA_TabControlTypeId, UIA_TabItemControlTypeId,
    UIA_TableControlTypeId, UIA_TextControlTypeId, UIA_TextPatternId, UIA_TogglePatternId,
    UIA_ToolBarControlTypeId, UIA_TreeControlTypeId, UIA_TreeItemControlTypeId, UIA_ValuePatternId,
    UIA_WindowControlTypeId,
};
use windows::Win32::UI::WindowsAndMessaging::{
    IsWindow, OBJID_CLIENT, SMTO_ABORTIFHUNG, SendMessageTimeoutW, WM_GETOBJECT,
};
use windows::core::{BSTR, HRESULT};

const MAX_ANCESTORS: usize = 32;
const CHROMIUM_WAKE_WAIT: Duration = Duration::from_millis(300);

thread_local! {
    /// 当前线程由 `ComGuard` 活跃持有的嵌套深度。
    static THREAD_COM_GUARD_DEPTH: Cell<usize> = const { Cell::new(0) };
    /// 当前线程是否已由 `ensure_com_init()` 初始化过（避免同一线程反复累加 COM 引用计数）。
    static THREAD_COM_LAZY_READY: Cell<bool> = const { Cell::new(false) };
}

/// 线程级 COM MTA（`COINIT_MULTITHREADED`）RAII 守卫：
/// 仅当 `CoInitializeEx` 返回 `S_OK` / `S_FALSE` 时在 `Drop` 里配对调用 `CoUninitialize`；
/// 若线程已被外部按 STA 初始化（`RPC_E_CHANGED_MODE`），继续复用既有套间且不调用 `CoUninitialize`。
pub struct ComGuard {
    should_uninit: bool,
}

impl ComGuard {
    pub fn init_mta() -> Result<Self, SystemError> {
        let hr: HRESULT = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
        if hr == S_OK || hr == S_FALSE {
            THREAD_COM_GUARD_DEPTH.with(|depth| depth.set(depth.get() + 1));
            Ok(Self {
                should_uninit: true,
            })
        } else if hr == RPC_E_CHANGED_MODE {
            Ok(Self {
                should_uninit: false,
            })
        } else {
            Err(SystemError::Other(format!("CoInitializeEx failed: {hr:?}")))
        }
    }
}

impl Drop for ComGuard {
    fn drop(&mut self) {
        if self.should_uninit {
            THREAD_COM_GUARD_DEPTH.with(|depth| depth.set(depth.get().saturating_sub(1)));
            // SAFETY: 与 `CoInitializeEx` 返回 `S_OK` / `S_FALSE` 的成功调用严格配对。
            unsafe { CoUninitialize() };
        }
    }
}

/// 确保当前线程已初始化 COM（若已被外层 `ComGuard` 或本线程先前调用初始化，则直接跳过不累加引用计数）。
fn ensure_com_init() -> Result<(), SystemError> {
    if THREAD_COM_GUARD_DEPTH.with(Cell::get) > 0 || THREAD_COM_LAZY_READY.with(Cell::get) {
        return Ok(());
    }
    let hr: HRESULT = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
    if hr == S_OK || hr == S_FALSE || hr == RPC_E_CHANGED_MODE {
        THREAD_COM_LAZY_READY.with(|ready| ready.set(true));
        Ok(())
    } else {
        Err(SystemError::Other(format!("CoInitializeEx failed: {hr:?}")))
    }
}

fn create_uia() -> Result<IUIAutomation, SystemError> {
    ensure_com_init()?;
    unsafe { CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER) }
        .map_err(|e| SystemError::Other(format!("CoCreateInstance(CUIAutomation) failed: {e}")))
}

/// 跨线程持有的 UIA 元素节点。
/// Windows UIA 的 COM 代理是自由线程（free-threaded / MTA）安全的，参考 `terminator` 的 `ThreadSafeWinUIElement`。
pub struct WinNode {
    element: IUIAutomationElement,
    automation: IUIAutomation,
    walker: IUIAutomationTreeWalker,
}

// SAFETY: `CUIAutomation` 创建的 UIA COM 代理对象本身支持跨 MTA 线程调用，
// 且 `Service` 对编号表里的所有 `WinNode` 操作均全局串行。
unsafe impl Send for WinNode {}
unsafe impl Sync for WinNode {}

impl WinNode {
    fn new(
        element: IUIAutomationElement,
        automation: IUIAutomation,
        walker: IUIAutomationTreeWalker,
    ) -> Self {
        Self {
            element,
            automation,
            walker,
        }
    }

    fn spawn(&self, element: IUIAutomationElement) -> Self {
        Self {
            element,
            automation: self.automation.clone(),
            walker: self.walker.clone(),
        }
    }

    fn process_id(&self) -> Option<i32> {
        unsafe { self.element.CurrentProcessId() }.ok()
    }
}

impl AxNode for WinNode {
    fn info(&self) -> Result<NodeInfo, AxError> {
        let control_type = unsafe { self.element.CurrentControlType() }.map_err(map_com_err)?;
        let (role, subrole) = map_control_type(control_type, &self.element);

        let title = unsafe { self.element.CurrentName() }
            .ok()
            .map(|b| b.to_string())
            .filter(|s| !s.is_empty());
        let description = unsafe { self.element.CurrentHelpText() }
            .ok()
            .map(|b| b.to_string())
            .filter(|s| !s.is_empty());
        let enabled = unsafe { self.element.CurrentIsEnabled() }
            .map(|b| b.as_bool())
            .unwrap_or(true);
        let has_focus = unsafe { self.element.CurrentHasKeyboardFocus() }
            .map(|b| b.as_bool())
            .unwrap_or(false);
        let frame = unsafe { self.element.CurrentBoundingRectangle() }
            .ok()
            .filter(|r| r.right >= r.left && r.bottom >= r.top)
            .map(rect_to_protocol);

        let mut actions = Vec::new();
        let mut value: Option<String> = None;
        let mut value_settable = false;
        let mut selected = false;
        let mut expanded: Option<bool> = None;
        let mut selected_text: Option<String> = None;

        // 1. Invoke / Toggle / SelectionItem / ExpandCollapse -> 映射为 AXPress / AXShowMenu。
        if unsafe {
            self.element
                .GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId)
        }
        .is_ok()
        {
            push_unique(&mut actions, "AXPress");
        }
        if let Ok(toggle) = unsafe {
            self.element
                .GetCurrentPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId)
        } {
            push_unique(&mut actions, "AXPress");
            if let Ok(state) = unsafe { toggle.CurrentToggleState() } {
                value = Some(match state {
                    s if s == ToggleState_On => "1".to_string(),
                    s if s == ToggleState_Indeterminate => "2".to_string(),
                    _ => "0".to_string(),
                });
            }
        }
        if let Ok(sel) = unsafe {
            self.element
                .GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(
                    UIA_SelectionItemPatternId,
                )
        } {
            push_unique(&mut actions, "AXPress");
            selected = unsafe { sel.CurrentIsSelected() }
                .map(|b| b.as_bool())
                .unwrap_or(false);
        }
        if let Ok(exp) = unsafe {
            self.element
                .GetCurrentPatternAs::<IUIAutomationExpandCollapsePattern>(
                    UIA_ExpandCollapsePatternId,
                )
        } {
            push_unique(&mut actions, "AXPress");
            if role == "AXPopUpButton" || role == "AXMenuItem" {
                push_unique(&mut actions, "AXShowMenu");
            }
            if let Ok(state) = unsafe { exp.CurrentExpandCollapseState() } {
                expanded = Some(state == ExpandCollapseState_Expanded);
            }
        }

        // 2. ValuePattern -> 文本框/组合框的值与可写标志。
        if let Ok(val_pat) = unsafe {
            self.element
                .GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)
        } {
            if let Ok(v) = unsafe { val_pat.CurrentValue() } {
                let s = v.to_string();
                if !s.is_empty() || value.is_none() {
                    value = Some(s);
                }
            }
            let read_only = unsafe { val_pat.CurrentIsReadOnly() }
                .map(|b| b.as_bool())
                .unwrap_or(true);
            if !read_only {
                value_settable = true;
            }
        }

        // 3. RangeValuePattern -> 滚动条与滑块的 0..1 归一化位置。
        if let Ok(range) = unsafe {
            self.element
                .GetCurrentPatternAs::<IUIAutomationRangeValuePattern>(UIA_RangeValuePatternId)
        } {
            let cur = unsafe { range.CurrentValue() }.ok();
            let min = unsafe { range.CurrentMinimum() }.ok();
            let max = unsafe { range.CurrentMaximum() }.ok();
            if let (Some(c), Some(lo), Some(hi)) = (cur, min, max)
                && hi > lo
            {
                let norm = ((c - lo) / (hi - lo)).clamp(0.0, 1.0);
                value = Some(format!("{norm:.4}"));
            }
            if !unsafe { range.CurrentIsReadOnly() }
                .map(|b| b.as_bool())
                .unwrap_or(true)
            {
                value_settable = true;
            }
        }

        // 4. TextPattern -> 读焦点元素的选中文字（供 `app.state` 回报 `selected_text`）。
        if has_focus
            && let Ok(text_pat) = unsafe {
                self.element
                    .GetCurrentPatternAs::<IUIAutomationTextPattern>(UIA_TextPatternId)
            }
            && let Ok(ranges) = unsafe { text_pat.GetSelection() }
            && unsafe { ranges.Length() }.unwrap_or(0) > 0
            && let Ok(first) = unsafe { ranges.GetElement(0) }
            && let Ok(sel_str) = unsafe { first.GetText(512) }
        {
            let s = sel_str.to_string();
            if !s.is_empty() {
                selected_text = Some(s);
            }
        }

        Ok(NodeInfo {
            role,
            subrole,
            title,
            value,
            description,
            enabled,
            focused: has_focus,
            selected,
            actions,
            value_settable,
            frame,
            selected_text,
            expanded,
            self_focused: has_focus,
        })
    }

    fn children(&self) -> Result<Vec<Self>, AxError> {
        let mut out = Vec::new();
        let Ok(mut cur) = (unsafe { self.walker.GetFirstChildElement(&self.element) }) else {
            return Ok(out);
        };
        loop {
            out.push(self.spawn(cur.clone()));
            match unsafe { self.walker.GetNextSiblingElement(&cur) } {
                Ok(next) => cur = next,
                Err(_) => break,
            }
        }
        Ok(out)
    }

    fn perform_action(&self, action: &str) -> Result<(), AxError> {
        match action {
            "AXPress" | "AXConfirm" => {
                if let Ok(invoke) = unsafe {
                    self.element
                        .GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId)
                } {
                    return unsafe { invoke.Invoke() }.map_err(map_com_err);
                }
                if let Ok(toggle) = unsafe {
                    self.element
                        .GetCurrentPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId)
                } {
                    return unsafe { toggle.Toggle() }.map_err(map_com_err);
                }
                if let Ok(sel) = unsafe {
                    self.element
                        .GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(
                            UIA_SelectionItemPatternId,
                        )
                } {
                    return unsafe { sel.Select() }.map_err(map_com_err);
                }
                if let Ok(exp) = unsafe {
                    self.element
                        .GetCurrentPatternAs::<IUIAutomationExpandCollapsePattern>(
                            UIA_ExpandCollapsePatternId,
                        )
                } {
                    let expanded = unsafe { exp.CurrentExpandCollapseState() }
                        .is_ok_and(|s| s == ExpandCollapseState_Expanded);
                    return if expanded {
                        unsafe { exp.Collapse() }.map_err(map_com_err)
                    } else {
                        unsafe { exp.Expand() }.map_err(map_com_err)
                    };
                }
                Err(AxError::Other(ax_code::ACTION_UNSUPPORTED))
            }
            "AXShowMenu" => {
                if let Ok(exp) = unsafe {
                    self.element
                        .GetCurrentPatternAs::<IUIAutomationExpandCollapsePattern>(
                            UIA_ExpandCollapsePatternId,
                        )
                } {
                    return unsafe { exp.Expand() }.map_err(map_com_err);
                }
                Err(AxError::Other(ax_code::ACTION_UNSUPPORTED))
            }
            "AXRaise" => {
                let hwnd =
                    unsafe { self.element.CurrentNativeWindowHandle() }.map_err(map_com_err)?;
                if hwnd.0.is_null() {
                    return Err(AxError::Other(ax_code::ACTION_UNSUPPORTED));
                }
                crate::windows::input::raise_hwnd(hwnd).map_err(|_| AxError::Invalid)
            }
            _ => Err(AxError::Other(ax_code::ACTION_UNSUPPORTED)),
        }
    }

    fn is_same(&self, other: &Self) -> bool {
        unsafe {
            self.automation
                .CompareElements(&self.element, &other.element)
        }
        .is_ok_and(|b| b.as_bool())
    }

    fn set_value(&self, value: &str) -> Result<(), AxError> {
        let pat = unsafe {
            self.element
                .GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)
        }
        .map_err(|_| AxError::Other(ax_code::ATTRIBUTE_UNSUPPORTED))?;
        let bstr = BSTR::from(value);
        unsafe { pat.SetValue(&bstr) }.map_err(map_com_err)
    }

    fn set_selected_text(&self, _text: &str) -> Result<(), AxError> {
        // UIA 原生不提供直接写 `SelectedText` 的通用接口，返回属性不支持让 `service.rs` 退到 `set_value` 或键入。
        Err(AxError::Other(ax_code::ATTRIBUTE_UNSUPPORTED))
    }

    fn set_scroll_position(&self, position: f64) -> Result<(), AxError> {
        let clamped = position.clamp(0.0, 1.0);
        if let Ok(range) = unsafe {
            self.element
                .GetCurrentPatternAs::<IUIAutomationRangeValuePattern>(UIA_RangeValuePatternId)
        } {
            let min = unsafe { range.CurrentMinimum() }.map_err(map_com_err)?;
            let max = unsafe { range.CurrentMaximum() }.map_err(map_com_err)?;
            let target = min + (max - min) * clamped;
            return unsafe { range.SetValue(target) }.map_err(map_com_err);
        }
        if let Ok(scroll) = unsafe {
            self.element
                .GetCurrentPatternAs::<IUIAutomationScrollPattern>(UIA_ScrollPatternId)
        } {
            let pct = clamped * 100.0;
            let horiz_ok =
                unsafe { scroll.CurrentHorizontallyScrollable() }.is_ok_and(|b| b.as_bool());
            let vert_ok =
                unsafe { scroll.CurrentVerticallyScrollable() }.is_ok_and(|b| b.as_bool());
            let h = if horiz_ok && !vert_ok { pct } else { -1.0 };
            let v = if vert_ok { pct } else { -1.0 };
            return unsafe { scroll.SetScrollPercent(h, v) }.map_err(map_com_err);
        }
        Err(AxError::Other(ax_code::ATTRIBUTE_UNSUPPORTED))
    }

    fn parent(&self) -> Option<Self> {
        unsafe { self.walker.GetParentElement(&self.element) }
            .ok()
            .map(|el| self.spawn(el))
    }

    fn set_focused(&self) -> Result<(), AxError> {
        unsafe { self.element.SetFocus() }.map_err(map_com_err)
    }

    fn char_index_at(&self, _point: Point) -> Result<usize, AxError> {
        Err(AxError::Other(ax_code::ATTRIBUTE_UNSUPPORTED))
    }

    fn selection(&self) -> Result<Option<TextRange>, AxError> {
        Err(AxError::Other(ax_code::ATTRIBUTE_UNSUPPORTED))
    }

    fn set_selection(&self, _range: TextRange) -> Result<(), AxError> {
        Err(AxError::Other(ax_code::ATTRIBUTE_UNSUPPORTED))
    }

    fn bounds_for_range(&self, _range: TextRange) -> Result<Rect, AxError> {
        Err(AxError::Other(ax_code::ATTRIBUTE_UNSUPPORTED))
    }
}

/// 触发 Chromium / Electron 窗口惰性构建 UIA 树（发 `WM_GETOBJECT` 探针，限时避免卡死）。
pub fn wake_chromium_tree(hwnd: HWND, pid: i32, deadline: Instant) {
    if !is_chromium(pid) || Instant::now() >= deadline {
        return;
    }
    let mut result = 0usize;
    let _ = unsafe {
        SendMessageTimeoutW(
            hwnd,
            WM_GETOBJECT,
            WPARAM(0),
            LPARAM(OBJID_CLIENT.0 as isize),
            SMTO_ABORTIFHUNG,
            250,
            Some(&mut result),
        )
    };
    let wait = CHROMIUM_WAKE_WAIT.min(deadline.saturating_duration_since(Instant::now()));
    if !wait.is_zero() {
        std::thread::sleep(wait);
    }
}

/// 获取指定窗口的 UIA 根节点。
pub fn window_root(pid: i32, window_id: u32, deadline: Instant) -> Result<WinNode, SystemError> {
    let hwnd = hwnd_from_id(window_id);
    if !unsafe { IsWindow(Some(hwnd)) }.as_bool() {
        return Err(SystemError::WindowUnavailable);
    }
    let automation = create_uia()?;
    let walker = unsafe { automation.ControlViewWalker() }
        .map_err(|e| SystemError::Other(format!("ControlViewWalker failed: {e}")))?;

    let el = unsafe { automation.ElementFromHandle(hwnd) }
        .map_err(|_| SystemError::WindowUnavailable)?;
    let node = WinNode::new(el, automation, walker);

    // Chromium 系窗口首次读到空子树时唤醒无障碍开关再重取一次。
    if is_chromium(pid) && node.children().is_ok_and(|c| c.is_empty()) && Instant::now() < deadline
    {
        wake_chromium_tree(hwnd, pid, deadline);
    }
    Ok(node)
}

/// 按屏幕坐标命中测试：沿祖先链找最近的可执行动作节点；
/// 遇到自绘控件（无可用节点或属于其他进程）返回 `Ok(None)`，交给 `service.rs` 走坐标点击回退。
pub fn element_at_position(
    pid: i32,
    point: Point,
    deadline: Instant,
) -> Result<Option<WinNode>, SystemError> {
    if Instant::now() >= deadline {
        return Err(SystemError::Ax(AxError::Timeout));
    }
    let automation = create_uia()?;
    let walker = unsafe { automation.ControlViewWalker() }
        .map_err(|e| SystemError::Other(format!("ControlViewWalker failed: {e}")))?;
    let pt = point_to_win(point);
    let Ok(hit) = (unsafe { automation.ElementFromPoint(pt) }) else {
        return Ok(None);
    };
    let hit_node = WinNode::new(hit, automation, walker);
    if hit_node.process_id() != Some(pid) {
        return Ok(None);
    }

    // 与 macOS 一致：从命中节点往上找最近的有动作或可写值的祖先，找不到就返回命中节点本身。
    let mut cur = hit_node;
    let first = cur.spawn(cur.element.clone());
    for _ in 0..MAX_ANCESTORS {
        if let Ok(info) = cur.info() {
            if info.role == "AXWindow" {
                break;
            }
            if !info.actions.is_empty() || info.value_settable {
                return Ok(Some(cur));
            }
        }
        let Some(parent) = cur.parent() else {
            break;
        };
        if parent.process_id() != Some(pid) {
            break;
        }
        cur = parent;
    }
    Ok(Some(first))
}

/// 查询当前系统焦点元素（若属于目标进程则返回）。
pub fn focused_element(pid: i32, deadline: Instant) -> Result<Option<WinNode>, SystemError> {
    if Instant::now() >= deadline {
        return Err(SystemError::Ax(AxError::Timeout));
    }
    let automation = create_uia()?;
    let walker = unsafe { automation.ControlViewWalker() }
        .map_err(|e| SystemError::Other(format!("ControlViewWalker failed: {e}")))?;
    let Ok(el) = (unsafe { automation.GetFocusedElement() }) else {
        return Ok(None);
    };
    let node = WinNode::new(el, automation, walker);
    if node.process_id() == Some(pid) {
        Ok(Some(node))
    } else {
        Ok(None)
    }
}

/// 查找目标进程主窗口里的菜单栏（`UIA_MenuBarControlTypeId`）。
pub fn menu_bar_root(pid: i32, deadline: Instant) -> Result<WinNode, SystemError> {
    let hwnd = primary_hwnd_for_pid(pid).ok_or(SystemError::WindowUnavailable)?;
    let root = window_root(pid, crate::windows::apps::id_from_hwnd(hwnd), deadline)?;
    // 先在顶层子节点与二级子节点里找 MenuBar（Win32/WPF/Electron 菜单栏大多位于前两层）。
    for child in root.children().unwrap_or_default() {
        if child.info().is_ok_and(|i| i.role == "AXMenuBar") {
            return Ok(child);
        }
        for grand in child.children().unwrap_or_default() {
            if grand.info().is_ok_and(|i| i.role == "AXMenuBar") {
                return Ok(grand);
            }
        }
    }
    Err(SystemError::WindowUnavailable)
}

fn map_control_type(
    ct: UIA_CONTROLTYPE_ID,
    element: &IUIAutomationElement,
) -> (String, Option<String>) {
    let role = match ct {
        x if x == UIA_ButtonControlTypeId => "AXButton",
        x if x == UIA_EditControlTypeId => "AXTextField",
        x if x == UIA_DocumentControlTypeId => {
            let framework = unsafe { element.CurrentFrameworkId() }
                .ok()
                .map(|b| b.to_string())
                .unwrap_or_default();
            if framework.eq_ignore_ascii_case("Chrome")
                || framework.eq_ignore_ascii_case("Edge")
                || framework.eq_ignore_ascii_case("Gecko")
            {
                "AXWebArea"
            } else {
                "AXTextArea"
            }
        }
        x if x == UIA_CheckBoxControlTypeId => "AXCheckBox",
        x if x == UIA_RadioButtonControlTypeId => "AXRadioButton",
        x if x == UIA_ComboBoxControlTypeId => "AXPopUpButton",
        x if x == UIA_HyperlinkControlTypeId => "AXLink",
        x if x == UIA_ImageControlTypeId => "AXImage",
        x if x == UIA_ListControlTypeId => "AXList",
        x if x == UIA_ListItemControlTypeId => "AXRow",
        x if x == UIA_MenuBarControlTypeId => "AXMenuBar",
        x if x == UIA_MenuControlTypeId => "AXMenu",
        x if x == UIA_MenuItemControlTypeId => "AXMenuItem",
        x if x == UIA_ScrollBarControlTypeId => "AXScrollBar",
        x if x == UIA_SliderControlTypeId => "AXSlider",
        x if x == UIA_TabControlTypeId => "AXTabGroup",
        x if x == UIA_TabItemControlTypeId => "AXRadioButton",
        x if x == UIA_TextControlTypeId => "AXStaticText",
        x if x == UIA_ToolBarControlTypeId => "AXToolbar",
        x if x == UIA_TreeControlTypeId => "AXOutline",
        x if x == UIA_TreeItemControlTypeId => "AXRow",
        x if x == UIA_TableControlTypeId || x == UIA_DataGridControlTypeId => "AXTable",
        x if x == UIA_DataItemControlTypeId => "AXRow",
        x if x == UIA_HeaderControlTypeId || x == UIA_HeaderItemControlTypeId => "AXColumn",
        x if x == UIA_WindowControlTypeId => "AXWindow",
        x if x == UIA_PaneControlTypeId || x == UIA_GroupControlTypeId => "AXGroup",
        _ => "AXGroup",
    };
    (role.to_string(), None)
}

fn push_unique(actions: &mut Vec<String>, action: &str) {
    if !actions.iter().any(|existing| existing == action) {
        actions.push(action.to_string());
    }
}

fn map_com_err(err: windows::core::Error) -> AxError {
    let code = err.code().0;
    // UIA_E_ELEMENTNOTAVAILABLE (0x80040201) 或 E_INVALIDARG
    if code == 0x8004_0201u32 as i32 {
        AxError::Invalid
    } else if code == 0x8004_0202u32 as i32 {
        AxError::Timeout
    } else {
        AxError::Other(code)
    }
}
