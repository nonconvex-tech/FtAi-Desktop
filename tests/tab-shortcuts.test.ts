import { describe, expect, it } from "vitest";
import { matchTabShortcut, type TabShortcutInput } from "@shared/tab-shortcuts";

function input(patch: Partial<TabShortcutInput>): TabShortcutInput {
  return { key: "", code: "", meta: false, control: false, alt: false, shift: false, ...patch };
}

describe("面板标签快捷键判定", () => {
  it("mac 上按 ⌘ 识别整组快捷键", () => {
    expect(matchTabShortcut(input({ key: "t", code: "KeyT", meta: true }), true)).toBe("new-tab");
    expect(matchTabShortcut(input({ key: "T", code: "KeyT", meta: true, shift: true }), true))
      .toBe("reopen-closed-tab");
    // ⇧[ 的字符是「{」，⌥W 的字符是「∑」：这两类必须按物理键位认
    expect(matchTabShortcut(input({ key: "{", code: "BracketLeft", meta: true, shift: true }), true))
      .toBe("previous-tab");
    expect(matchTabShortcut(input({ key: "}", code: "BracketRight", meta: true, shift: true }), true))
      .toBe("next-tab");
    expect(matchTabShortcut(input({ key: "∑", code: "KeyW", meta: true, alt: true }), true))
      .toBe("close-other-tabs");
  });

  it("mac 上 ⌃ 参与的组合不算标签快捷键", () => {
    expect(matchTabShortcut(input({ key: "t", code: "KeyT", meta: true, control: true }), true)).toBeNull();
    expect(matchTabShortcut(input({ key: "t", code: "KeyT", control: true }), true)).toBeNull();
  });

  it("其他平台以 Ctrl 为主修饰键", () => {
    expect(matchTabShortcut(input({ key: "t", code: "KeyT", control: true }), false)).toBe("new-tab");
    expect(matchTabShortcut(input({ key: "w", code: "KeyW", control: true, alt: true }), false))
      .toBe("close-other-tabs");
    expect(matchTabShortcut(input({ key: "t", code: "KeyT", meta: true }), false)).toBeNull();
  });

  it("不带 Shift 的方括号留给后退前进，不带 Alt 的 W 留给关闭标签", () => {
    expect(matchTabShortcut(input({ key: "[", code: "BracketLeft", meta: true }), true)).toBeNull();
    expect(matchTabShortcut(input({ key: "w", code: "KeyW", meta: true }), true)).toBeNull();
    expect(matchTabShortcut(input({ key: "W", code: "KeyW", meta: true, alt: true, shift: true }), true))
      .toBeNull();
  });
});
