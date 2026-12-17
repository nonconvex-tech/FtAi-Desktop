import { test, expect } from "vitest";
import {
  MAIN_WINDOW_TITLEBAR_BUTTON_TOP,
  resolveMainWindowTitlebarControlTop,
} from "@/services/window-chrome.service.ts";

test("标题栏控制行从红绿灯运行时中心推导并保留安全回退", () => {
  expect(resolveMainWindowTitlebarControlTop({ centerY: 19, trailingX: 68 }, false)).toBe(5);
  expect(resolveMainWindowTitlebarControlTop({ centerY: 19, trailingX: 68 }, true)).toBe(MAIN_WINDOW_TITLEBAR_BUTTON_TOP);
  expect(resolveMainWindowTitlebarControlTop(null, false)).toBe(MAIN_WINDOW_TITLEBAR_BUTTON_TOP);
});
