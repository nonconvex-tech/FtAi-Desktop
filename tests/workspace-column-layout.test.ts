import { test, expect } from "vitest";
import {
  APP_SHELL_RESERVED_WIDTH,
  APP_NAVIGATION_RAIL_WIDTH,
  contextualSidebarWidthFromStored,
  navigationSidebarWidthLimitFor,
  CHANGE_PANEL_CHAT_RESERVE,
  CHANGE_PANEL_MIN_WIDTH,
  NAVIGATION_SIDEBAR_DEFAULT_WIDTH,
  resolveWorkspaceColumnLayout,
} from "@/lib/app-layout";

/**
 * 右栏列宽的行为约定，重点在「按场景抬高最小宽度」这条：
 * 抬的是下限，不是用户偏好——离开该场景必须自动回到偏好宽度。
 * 比例的含义照 Codex：在最窄与最宽之间的位置，0 = 最窄、1 = 最宽。
 */

/** 一个宽到足以让偏好比例、下限、上限互不干扰的工作区。 */
const WIDE = 2000;
/** 功能标签声明的 minWidth（如 AIQA 新建审查的 350）。 */
const RAISED_MIN_WIDTH = 350;

test("默认下限是 320，抬高后按新下限兜底", () => {
  const base = resolveWorkspaceColumnLayout(WIDE, true, 0);
  expect(base.changePanelMinWidth).toBe(CHANGE_PANEL_MIN_WIDTH);
  expect(base.changePanelWidth).toBe(CHANGE_PANEL_MIN_WIDTH);

  const raised = resolveWorkspaceColumnLayout(WIDE, true, 0, false, RAISED_MIN_WIDTH);
  expect(raised.changePanelMinWidth).toBe(RAISED_MIN_WIDTH);
  expect(raised.changePanelWidth).toBe(RAISED_MIN_WIDTH);
});

test("偏好宽度已经大于下限时，抬高下限不动渲染宽度", () => {
  // 0.25 在 2000px 下是 320 + 0.25 × (1648 − 320) = 652，远高于两档下限，两次结果必须一致。
  const base = resolveWorkspaceColumnLayout(WIDE, true, 0.25);
  const raised = resolveWorkspaceColumnLayout(WIDE, true, 0.25, false, RAISED_MIN_WIDTH);
  expect(base.changePanelWidth).toBe(652);
  expect(raised.changePanelWidth).toBe(652);
});

test("离开该场景后宽度回到偏好档，抬高下限没有留下痕迹", () => {
  // 同一个偏好比例先后按两档下限求解：这正是切入/切出标签的两帧。
  const inside = resolveWorkspaceColumnLayout(WIDE, true, 0, false, RAISED_MIN_WIDTH);
  const outside = resolveWorkspaceColumnLayout(WIDE, true, 0);
  expect(inside.changePanelWidth).toBe(RAISED_MIN_WIDTH);
  expect(outside.changePanelWidth).toBe(CHANGE_PANEL_MIN_WIDTH);
});

test("窗口放不下抬高后的下限时，下限被上限反向压低而不是超过它", () => {
  // 给对话区留 352 后只剩 330，放不下 350。
  const width = CHANGE_PANEL_CHAT_RESERVE + 330;
  const layout = resolveWorkspaceColumnLayout(width, true, 0.5, false, RAISED_MIN_WIDTH);
  expect(layout.changePanelMaxWidth).toBe(330);
  // min > max 会让 useColResize 的守卫直接禁掉拖拽，必须压到 max 以内。
  expect(layout.changePanelMinWidth <= layout.changePanelMaxWidth).toBeTruthy();
  expect(layout.changePanelMinWidth).toBe(330);
  expect(layout.changePanelWidth).toBe(330);
});

test("面板收起时不受下限影响，右栏宽度为 0", () => {
  const layout = resolveWorkspaceColumnLayout(WIDE, false, 0.35, false, RAISED_MIN_WIDTH);
  expect(layout.changePanelWidth).toBe(0);
  expect(layout.changePanelMinWidth).toBe(0);
  expect(layout.chatWidth).toBe(WIDE);
});

test("传入低于全局下限的值不会把右栏压得更窄", () => {
  const layout = resolveWorkspaceColumnLayout(WIDE, true, 0, false, 120);
  expect(layout.changePanelMinWidth).toBe(CHANGE_PANEL_MIN_WIDTH);
});

test("拖到最宽时对话区正好留 352（照 Codex），宽窄工作区都一样", () => {
  for (const width of [WIDE, 1000]) {
    const layout = resolveWorkspaceColumnLayout(width, true, 1);
    expect(layout.changePanelMaxWidth).toBe(width - CHANGE_PANEL_CHAT_RESERVE);
    expect(layout.changePanelWidth).toBe(layout.changePanelMaxWidth);
    expect(layout.chatWidth).toBe(CHANGE_PANEL_CHAT_RESERVE);
  }
});

test("工作区比 320 还窄时右栏不超出工作区", () => {
  const layout = resolveWorkspaceColumnLayout(300, true, 1);
  expect(layout.changePanelMaxWidth).toBe(300);
  expect(layout.changePanelWidth).toBe(300);
  expect(layout.chatWidth).toBe(0);
});

test("默认窗口下右栏能拖到 584px", () => {
  // 默认窗口宽度取自 apps/electron/main/window-manager.ts，导航栏为默认宽度（对齐 Codex 的 288）、未收起。
  // 这一档是实际最常见的形态，回归时最先在这里体现。
  const workspace = 1280 - NAVIGATION_SIDEBAR_DEFAULT_WIDTH - APP_SHELL_RESERVED_WIDTH;
  const layout = resolveWorkspaceColumnLayout(workspace, true, 1);
  expect(layout.changePanelMaxWidth).toBe(584);
});

test("升级后保留左栏总宽度，折叠和无侧栏页面不需要重写偏好", () => {
  expect(contextualSidebarWidthFromStored(null)).toBe(288);
  expect(contextualSidebarWidthFromStored("300") + APP_NAVIGATION_RAIL_WIDTH).toBe(300);
  expect(contextualSidebarWidthFromStored("420") + APP_NAVIGATION_RAIL_WIDTH).toBe(420);
  expect(contextualSidebarWidthFromStored("476") + APP_NAVIGATION_RAIL_WIDTH).toBe(476);
  expect(contextualSidebarWidthFromStored("invalid")).toBe(288);
  expect(contextualSidebarWidthFromStored("100")).toBe(238);
});

test("上下文侧栏上限扣除常驻导航轨道（照 Codex：连同图标栏不超过窗口宽度减 240）", () => {
  expect(navigationSidebarWidthLimitFor(1000)).toBe(468);
  expect(navigationSidebarWidthLimitFor(700)).toBe(700 - 240 - APP_NAVIGATION_RAIL_WIDTH);
  expect(navigationSidebarWidthLimitFor(400)).toBe(238);
  // 偏好不被窗口测量改写，另由 react-shell-layout.test.ts 的真实控制器覆盖。
});
