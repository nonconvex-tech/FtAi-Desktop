import { test, expect } from "vitest";
import { resolveSideChatTargetId } from "@/stores/side-chat-routing.ts";

const tabs = [
  { id: "file-1", kind: "file" },
  { id: "side-1", kind: "sideChat" },
  { id: "review", kind: "review" },
  { id: "side-2", kind: "sideChat" },
];

test("右栏打开且当前标签是 Side Chat 时加入当前标签", () => {
  expect(resolveSideChatTargetId({
    tabs,
    activeTabId: "side-2",
    lastVisibleTabId: "file-1",
    panelOpen: true,
  })).toBe("side-2");
});

test("右栏打开但当前不是 Side Chat 时加入最左侧 Side Chat", () => {
  expect(resolveSideChatTargetId({
    tabs,
    activeTabId: "review",
    lastVisibleTabId: "side-2",
    panelOpen: true,
  })).toBe("side-1");
});

test("右栏收起后按收起前最后可见标签判断", () => {
  expect(resolveSideChatTargetId({
    tabs,
    // 模拟面板收起后后台入口改写了 active；路由仍应使用关闭前的 side-2。
    activeTabId: "review",
    lastVisibleTabId: "side-2",
    panelOpen: false,
  })).toBe("side-2");
});

test("没有 Side Chat 时返回空并由调用方新建", () => {
  expect(resolveSideChatTargetId({
    tabs: [{ id: "file-1", kind: "file" }],
    activeTabId: "file-1",
    lastVisibleTabId: "file-1",
    panelOpen: true,
  })).toBe(null);
});
