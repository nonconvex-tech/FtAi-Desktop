import { test, expect } from "vitest";
import {
  navigationSidebarWidthLimitFor,
  CHANGE_PANEL_CHAT_RESERVE,
  CHANGE_PANEL_MIN_WIDTH,
  changePanelWidth,
} from "@/lib/app-layout";

/**
 * 右栏宽度的行为约定，重点在「按场景抬高最小宽度」这条：
 * 抬的是下限，不是用户偏好——离开该场景必须自动回到偏好宽度。
 * 比例的含义照 Codex：在最窄与最宽之间的位置，0 = 最窄、1 = 最宽。
 */

/** 一个宽到足以让偏好比例、下限、上限互不干扰的工作区。 */
const WIDE = 2000;
/** 功能标签声明的 minWidth（如 AIQA 新建审查的 350）。 */
const RAISED_MIN_WIDTH = 350;

test("默认下限是 320，抬高后按新下限兜底，离开后回到偏好宽度", () => {
  expect(changePanelWidth(WIDE, 0, RAISED_MIN_WIDTH)).toBe(RAISED_MIN_WIDTH);
  expect(changePanelWidth(WIDE, 0)).toBe(CHANGE_PANEL_MIN_WIDTH);
});

test("偏好宽度已经大于下限时，抬高下限不动宽度", () => {
  // 0.25 在 2000px 下是 320 + 0.25 × (1648 − 320) = 652，远高于两档下限，两次结果必须一致。
  expect(changePanelWidth(WIDE, 0.25)).toBe(652);
  expect(changePanelWidth(WIDE, 0.25, RAISED_MIN_WIDTH)).toBe(652);
});

test("窗口放不下抬高后的下限时，下限被上限反向压低而不是超过它", () => {
  // 给对话区留 352 后只剩 330，放不下 350。
  expect(changePanelWidth(CHANGE_PANEL_CHAT_RESERVE + 330, 0.5, RAISED_MIN_WIDTH)).toBe(330);
});

test("传入低于全局下限的值不会把右栏压得更窄", () => {
  expect(changePanelWidth(WIDE, 0, 120)).toBe(CHANGE_PANEL_MIN_WIDTH);
});

test("拖到最宽时对话区正好留 352（照 Codex），宽窄工作区都一样", () => {
  for (const width of [WIDE, 1000]) expect(changePanelWidth(width, 1)).toBe(width - CHANGE_PANEL_CHAT_RESERVE);
});

test("工作区比 320 还窄时右栏不超出工作区", () => {
  expect(changePanelWidth(300, 1)).toBe(300);
  expect(changePanelWidth(0, 1)).toBe(0);
});

test("统一侧栏上限给窗口其余部分保留 240（夹在 220～468）", () => {
  expect(navigationSidebarWidthLimitFor(1000)).toBe(468);
  expect(navigationSidebarWidthLimitFor(700)).toBe(700 - 240);
  expect(navigationSidebarWidthLimitFor(400)).toBe(220);
  // 偏好不被窗口测量改写，另由 react-shell-layout.test.ts 的真实控制器覆盖。
});
