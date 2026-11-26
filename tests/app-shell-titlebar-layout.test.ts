import { readFileSync } from "node:fs";
import { test, expect } from "vitest";
import {
  MAIN_WINDOW_TITLEBAR_BUTTON_TOP,
  resolveMainWindowTitlebarControlTop,
} from "@/services/window-chrome.service.ts";
import {
  clampDockHeight,
  resolveDockHeightBounds,
  resolveDockHeightForKey,
} from "@/lib/bottom-dock-height.ts";

test("自选页不再接入共享右栏覆盖层", () => {
  // 架构守卫：自选页在自身内部维护左右分栏，共享右栏覆盖层（watchlistPanelOverlay）已被拆除，
  // 不得再把它接回 AppShell。
  const appShellSource = readFileSync(
    new URL("../packages/client/app/src/client/components/react/AppShell.tsx", import.meta.url),
    "utf8",
  );
  expect(appShellSource).not.toContain("watchlistPanelOverlay");
});

test("底部 dock 高度上下限：小窗口优先保面板可操作且绝不越出工作区", () => {
  // 常规：min 取配置值，max 取 60% 与「留足聊天区」中的较小者
  expect(resolveDockHeightBounds({
    workspaceHeight: 1000, configuredMin: 120, chatMin: 240, maxRatio: 0.6,
  })).toEqual({ min: 120, max: 600 });
  // 聊天区下限更紧时 max 由 workspace - chatMin 决定
  expect(resolveDockHeightBounds({
    workspaceHeight: 500, configuredMin: 120, chatMin: 240, maxRatio: 0.6,
  })).toEqual({ min: 120, max: 260 });
  // 两边下限都放不下：max 抬到 min，面板仍可操作
  expect(resolveDockHeightBounds({
    workspaceHeight: 300, configuredMin: 120, chatMin: 240, maxRatio: 0.6,
  })).toEqual({ min: 120, max: 120 });
  // 工作区比配置下限还矮：min 被压到工作区高度，不越界
  expect(resolveDockHeightBounds({
    workspaceHeight: 80, configuredMin: 120, chatMin: 240, maxRatio: 0.6,
  })).toEqual({ min: 80, max: 80 });
  // 比例越界钳到 [0, 1]
  expect(resolveDockHeightBounds({
    workspaceHeight: 1000, configuredMin: 120, chatMin: 100, maxRatio: 1.5,
  })).toEqual({ min: 120, max: 900 });
  expect(resolveDockHeightBounds({
    workspaceHeight: 1000, configuredMin: 120, chatMin: 100, maxRatio: -1,
  })).toEqual({ min: 120, max: 120 });
});

test("底部 dock 高度钳制到上下限并取整", () => {
  const bounds = { min: 120, max: 600 };
  expect(clampDockHeight(50, bounds)).toBe(120);
  expect(clampDockHeight(900, bounds)).toBe(600);
  expect(clampDockHeight(333.4, bounds)).toBe(333);
  expect(clampDockHeight(333.6, bounds)).toBe(334);
});

test("分隔条键盘步进：方向键按步长增减，Home/End 直达边界，其余按键不接管", () => {
  const bounds = { min: 120, max: 600 };
  expect(resolveDockHeightForKey("ArrowUp", 300, 16, bounds)).toBe(316);
  expect(resolveDockHeightForKey("ArrowDown", 300, 16, bounds)).toBe(284);
  expect(resolveDockHeightForKey("Home", 300, 16, bounds)).toBe(120);
  expect(resolveDockHeightForKey("End", 300, 16, bounds)).toBe(600);
  expect(resolveDockHeightForKey("Tab", 300, 16, bounds)).toBeUndefined();
  expect(resolveDockHeightForKey("Enter", 300, 16, bounds)).toBeUndefined();
});

test("标题栏控制行从红绿灯运行时中心推导并保留安全回退", () => {
  expect(resolveMainWindowTitlebarControlTop({ centerY: 19, trailingX: 68 }, false)).toBe(5);
  expect(resolveMainWindowTitlebarControlTop({ centerY: 19, trailingX: 68 }, true)).toBe(MAIN_WINDOW_TITLEBAR_BUTTON_TOP);
  expect(resolveMainWindowTitlebarControlTop(null, false)).toBe(MAIN_WINDOW_TITLEBAR_BUTTON_TOP);
});
