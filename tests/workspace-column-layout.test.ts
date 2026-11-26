import { test, expect } from "vitest";
import {
  APP_INSET_HORIZONTAL_MAX,
  APP_SHELL_RESERVED_WIDTH,
  APP_NAVIGATION_RAIL_WIDTH,
  contextualSidebarWidthFromStored,
  navigationSidebarWidthLimitFor,
  CHANGE_PANEL_MAX_WIDTH_RATIO,
  CHANGE_PANEL_MIN_WIDTH,
  CHAT_PANE_MIN_WIDTH,
  NAVIGATION_SIDEBAR_DEFAULT_WIDTH,
  requiredWorkspaceWidth,
  windowWidthForChangePanel,
  resolveChangePanelAutoCollapse,
  CHANGE_PANEL_AUTO_RESTORE_HYSTERESIS,
  resolveWorkspaceColumnLayout,
} from "@/lib/app-layout";

/**
 * 右栏列宽的行为约定，重点在「按场景抬高最小宽度」这条：
 * 抬的是下限，不是用户偏好——离开该场景必须自动回到偏好宽度。
 */

/** 一个宽到足以让偏好比例、下限、上限互不干扰的工作区。 */
const WIDE = 2000;
/** 功能标签声明的 minWidth（如 AIQA 新建审查的 350）。 */
const RAISED_MIN_WIDTH = 350;

test("默认下限是 280，抬高后按新下限兜底", () => {
  // 偏好比例 0.1 在 2000px 下只有 200px，会被下限顶起来。
  const base = resolveWorkspaceColumnLayout(WIDE, true, 0.1);
  expect(base.changePanelMinWidth).toBe(CHANGE_PANEL_MIN_WIDTH);
  expect(base.changePanelWidth).toBe(CHANGE_PANEL_MIN_WIDTH);

  const raised = resolveWorkspaceColumnLayout(WIDE, true, 0.1, false, RAISED_MIN_WIDTH);
  expect(raised.changePanelMinWidth).toBe(RAISED_MIN_WIDTH);
  expect(raised.changePanelWidth).toBe(RAISED_MIN_WIDTH);
});

test("偏好宽度已经大于下限时，抬高下限不动渲染宽度", () => {
  // 0.35 × 2000 = 700，远高于两档下限，两次结果必须一致。
  const base = resolveWorkspaceColumnLayout(WIDE, true, 0.35);
  const raised = resolveWorkspaceColumnLayout(WIDE, true, 0.35, false, RAISED_MIN_WIDTH);
  expect(base.changePanelWidth).toBe(700);
  expect(raised.changePanelWidth).toBe(700);
});

test("离开该场景后宽度回到偏好档，抬高下限没有留下痕迹", () => {
  // 同一个偏好比例先后按两档下限求解：这正是切入/切出标签的两帧。
  const inside = resolveWorkspaceColumnLayout(WIDE, true, 0.1, false, RAISED_MIN_WIDTH);
  const outside = resolveWorkspaceColumnLayout(WIDE, true, 0.1);
  expect(inside.changePanelWidth).toBe(RAISED_MIN_WIDTH);
  expect(outside.changePanelWidth).toBe(CHANGE_PANEL_MIN_WIDTH);
});

test("窗口放不下抬高后的下限时，下限被上限反向压低而不是超过它", () => {
  // 聊天区留 520 后只剩 300，放不下 350。
  const width = CHAT_PANE_MIN_WIDTH + 300;
  const layout = resolveWorkspaceColumnLayout(width, true, 0.5, false, RAISED_MIN_WIDTH);
  expect(layout.changePanelMaxWidth).toBe(300);
  // min > max 会让 useColResize 的守卫直接禁掉拖拽，必须压到 max 以内。
  expect(layout.changePanelMinWidth <= layout.changePanelMaxWidth).toBeTruthy();
  expect(layout.changePanelMinWidth).toBe(300);
  expect(layout.changePanelWidth).toBe(300);
});

test("面板收起时不受下限影响，右栏宽度为 0", () => {
  const layout = resolveWorkspaceColumnLayout(WIDE, false, 0.35, false, RAISED_MIN_WIDTH);
  expect(layout.changePanelWidth).toBe(0);
  expect(layout.changePanelMinWidth).toBe(0);
  expect(layout.chatWidth).toBe(WIDE);
});

test("导航栏收起阈值与列宽下限同源，两处一起抬", () => {
  expect(requiredWorkspaceWidth(true)).toBe(CHAT_PANE_MIN_WIDTH + CHANGE_PANEL_MIN_WIDTH);
  expect(requiredWorkspaceWidth(true, false, RAISED_MIN_WIDTH)).toBe(CHAT_PANE_MIN_WIDTH + RAISED_MIN_WIDTH);
  // 面板收起时右栏不占宽，下限不该被算进去。
  expect(requiredWorkspaceWidth(false, false, RAISED_MIN_WIDTH)).toBe(CHAT_PANE_MIN_WIDTH);
  // 完整视图里主视图与标签轮流占满工作区，取两者下限中较大的那个。
  expect(requiredWorkspaceWidth(true, true, RAISED_MIN_WIDTH))
    .toBe(Math.max(CHAT_PANE_MIN_WIDTH, RAISED_MIN_WIDTH));
});

test("传入低于全局下限的值不会把右栏压得更窄", () => {
  const layout = resolveWorkspaceColumnLayout(WIDE, true, 0.1, false, 120);
  expect(layout.changePanelMinWidth).toBe(CHANGE_PANEL_MIN_WIDTH);
  expect(requiredWorkspaceWidth(true, false, 120)).toBe(CHAT_PANE_MIN_WIDTH + CHANGE_PANEL_MIN_WIDTH);
});

test("拖拽上限取「比例档」与「聊天区保底」中更小的一个", () => {
  // 宽工作区：比例档先触发，聊天区仍剩得比保底多。
  const wide = resolveWorkspaceColumnLayout(WIDE, true, 0.9);
  expect(wide.changePanelMaxWidth).toBe(WIDE * CHANGE_PANEL_MAX_WIDTH_RATIO);
  expect(wide.changePanelWidth).toBe(wide.changePanelMaxWidth);
  expect(wide.chatWidth > CHAT_PANE_MIN_WIDTH).toBeTruthy();

  // 窄工作区：聊天区保底先触发，拖到底聊天区正好等于保底、不会更少。
  const narrow = CHAT_PANE_MIN_WIDTH + 600;
  const layout = resolveWorkspaceColumnLayout(narrow, true, 0.9);
  expect(layout.changePanelMaxWidth).toBe(600);
  expect(layout.chatWidth).toBe(CHAT_PANE_MIN_WIDTH);
});

test("默认窗口下右栏能拖到约 500px", () => {
  // 默认窗口宽度取自 apps/electron/main/window-manager.ts，导航栏为默认宽度（对齐 Codex 的 288）、未收起。
  // 这一档是实际最常见的形态：右栏上限完全由聊天区保底决定，回归时最先在这里体现。
  const workspace = 1280 - NAVIGATION_SIDEBAR_DEFAULT_WIDTH - APP_SHELL_RESERVED_WIDTH;
  const layout = resolveWorkspaceColumnLayout(workspace, true, 0.9);
  expect(layout.changePanelMaxWidth).toBe(workspace - CHAT_PANE_MIN_WIDTH);
  expect(layout.changePanelMaxWidth > 490).toBeTruthy();
});

test("升级后保留左栏总宽度，折叠和无侧栏页面不需要重写偏好", () => {
  expect(contextualSidebarWidthFromStored(null)).toBe(288);
  expect(contextualSidebarWidthFromStored("300") + APP_NAVIGATION_RAIL_WIDTH).toBe(300);
  expect(contextualSidebarWidthFromStored("420") + APP_NAVIGATION_RAIL_WIDTH).toBe(420);
  expect(contextualSidebarWidthFromStored("476") + APP_NAVIGATION_RAIL_WIDTH).toBe(476);
  expect(contextualSidebarWidthFromStored("invalid")).toBe(288);
  expect(contextualSidebarWidthFromStored("100")).toBe(238);
});

test("上下文侧栏上限扣除常驻导航轨道，窗口恢复不会污染保存宽度", () => {
  const legacy = navigationSidebarWidthLimitFor(1000, 600, APP_INSET_HORIZONTAL_MAX);
  const next = navigationSidebarWidthLimitFor(1000, 600, APP_SHELL_RESERVED_WIDTH);
    expect(legacy - next).toBe(APP_SHELL_RESERVED_WIDTH - APP_INSET_HORIZONTAL_MAX);
    expect(navigationSidebarWidthLimitFor(750, 600, APP_SHELL_RESERVED_WIDTH)).toBe(238);
    expect(navigationSidebarWidthLimitFor(1600, 600, APP_SHELL_RESERVED_WIDTH)).toBe(468);
  // 偏好不被窗口测量改写，另由 react-shell-layout.test.ts 的真实控制器覆盖。
});

/**
 * 窗口放不下右栏时自动收起它，而不是把它压到最小宽度以下。
 *
 * 收起只由窗口真的变窄触发；可用宽度按窗口计（左栏收起时的工作区），这样展开左栏
 * 不会被误读成「窗口变窄」。若没有这一层，窗口变窄时右栏会走到列宽计算里
 * 「下限被上限反向压低」的兜底，被压扁到看不清内容。兜底本身没错，缺的是上游这一层。
 */
test("工作区被窗口挤到放不下右栏时自动收起，并记为自动收起", () => {
  const required = requiredWorkspaceWidth(true);
  const open = { open: true, autoCollapsed: false };
  expect(resolveChangePanelAutoCollapse(required - 1, required, open, false, true))
    .toEqual({ open: false, autoCollapsed: true });
});

test("宽度不够但并非窗口变窄时不收起——那是刚点开右栏、撑宽还没落定", () => {
  // 撑宽是异步的：点开的那一刻工作区还没撑开，此时照收不误就会把点击当场推翻，
  // 表现成「点一下加宽、第二下才展开」。撑不动也维持展开，让内容挤一挤。
  const required = requiredWorkspaceWidth(true);
  const open = { open: true, autoCollapsed: false };
  expect(resolveChangePanelAutoCollapse(required - 1, required, open, false, false)).toEqual(open);
});

test("自动收起后要越过滞回余量才恢复，临界宽度上不来回折叠", () => {
  const required = requiredWorkspaceWidth(true);
  const collapsed = { open: false, autoCollapsed: true };
  expect(resolveChangePanelAutoCollapse(required, required, collapsed)).toEqual(collapsed);
  expect(resolveChangePanelAutoCollapse(
    required + CHANGE_PANEL_AUTO_RESTORE_HYSTERESIS,
    required,
    collapsed,
  )).toEqual({ open: true, autoCollapsed: false });
});

test("用户手动关掉的右栏不因窗口变宽被弹回来", () => {
  const required = requiredWorkspaceWidth(true);
  const closed = { open: false, autoCollapsed: false };
  expect(resolveChangePanelAutoCollapse(WIDE, required, closed)).toEqual(closed);
});

test("右栏开着且宽度够时清掉自动收起标记，之后手动关不会被弹回", () => {
  const required = requiredWorkspaceWidth(true);
  expect(resolveChangePanelAutoCollapse(WIDE, required, { open: true, autoCollapsed: true }))
    .toEqual({ open: true, autoCollapsed: false });
});

test("还没量到工作区宽度时不做判断，避免启动那一帧把右栏收掉", () => {
  const required = requiredWorkspaceWidth(true);
  const open = { open: true, autoCollapsed: false };
  expect(resolveChangePanelAutoCollapse(0, required, open, false, true)).toEqual(open);
  expect(resolveChangePanelAutoCollapse(Number.NaN, required, open, false, true)).toEqual(open);
});

test("右栏能显示的最窄工作区里，宽度仍然给得起最小宽度", () => {
  // 有了上游的自动收起，「下限被上限压低」只剩兜底意义：能显示就一定放得下 280。
  const required = requiredWorkspaceWidth(true);
  const layout = resolveWorkspaceColumnLayout(required, true, 0.1);
  expect(layout.changePanelMinWidth).toBe(CHANGE_PANEL_MIN_WIDTH);
  expect(layout.changePanelWidth).toBeGreaterThanOrEqual(CHANGE_PANEL_MIN_WIDTH);
});

test("依次弹、左栏优先：左栏还在自动收起态时右栏不抢先恢复", () => {
  // 两侧都被窗口挤走后重新拉宽，先回来的必须是左栏；右栏等左栏落位后再说。
  const required = requiredWorkspaceWidth(true);
  const collapsed = { open: false, autoCollapsed: true };
  const wide = required + CHANGE_PANEL_AUTO_RESTORE_HYSTERESIS;
  expect(resolveChangePanelAutoCollapse(wide, required, collapsed, true)).toEqual(collapsed);
  expect(resolveChangePanelAutoCollapse(wide, required, collapsed, false))
    .toEqual({ open: true, autoCollapsed: false });
});

test("撑宽目标留出恢复余量，不卡在临界宽度上", () => {
  // 撑宽到「刚好够」会在第一次点击就被判回：win.setSize 设的是窗口尺寸，而判据读的是
  // 根元素宽度，两者差几像素或舍一下位，workspaceWidth 就比需求少 1，右栏当场又被收起，
  // 于是要点两次。目标必须越过恢复阈值，留够余量。
  const required = requiredWorkspaceWidth(true);
  const nonWorkspace = 64;
  const target = windowWidthForChangePanel(required, nonWorkspace);
  expect(target).toBeGreaterThanOrEqual(required + nonWorkspace + CHANGE_PANEL_AUTO_RESTORE_HYSTERESIS);

  const open = { open: true, autoCollapsed: false };
  // 用 shrinking=true 逼出真实判定，否则非收缩分支恒不收起，这条断言就成了摆设
  expect(resolveChangePanelAutoCollapse(target - nonWorkspace, required, open, false, true)).toEqual(open);
  // 到手宽度比目标少几像素也必须站得住，这正是「点两次」的那道坎
  expect(resolveChangePanelAutoCollapse(target - nonWorkspace - 8, required, open, false, true)).toEqual(open);
});
