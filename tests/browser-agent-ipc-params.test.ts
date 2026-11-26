import { test, expect } from "vitest";
import {
  BROWSER_AGENT_MAX_SCROLL_DELTA,
  BROWSER_AGENT_MAX_TEXT_LENGTH,
  BROWSER_AGENT_MAX_UPLOAD_FILES,
  parseAgentClickAction,
  parseAgentFillAction,
  parseAgentNavigateAction,
  parseAgentPressAction,
  parseAgentRefAction,
  parseAgentScrollAction,
  parseAgentSelectAction,
  parseAgentTarget,
  parseAgentTypeAction,
  parseAgentUploadAction,
  parseAgentWaitAction,
} from "@shared/browser/agent/browser-agent-ipc-params";
import { isBrowserTabId } from "@shared/browser/browser-schema";

const TARGET = { tabId: "browser:a1b2c3", webContentsId: 7 };

test("标签 id 只接受 genId 的产出形状", () => {
  expect(isBrowserTabId("browser:a1b2c3")).toBe(true);
  expect(isBrowserTabId("browser:")).toBe(false);
  expect(isBrowserTabId("other:a1b2c3")).toBe(false);
  expect(isBrowserTabId("browser:A1B2C3")).toBe(false);
  expect(isBrowserTabId("browser:0123456789abcdefg")).toBe(false);
  expect(isBrowserTabId(7)).toBe(false);
});

test("合法目标通过校验", () => {
  expect(parseAgentTarget({ ...TARGET })).toStrictEqual({ ok: true, value: TARGET });
});

test("非普通对象一律拒绝，含数组与带原型的对象", () => {
  for (const bad of [null, undefined, 7, "x", [], Object.create({ tabId: "browser:a1" })]) {
    expect(parseAgentTarget(bad)).toStrictEqual({ ok: false, code: "invalid-target" });
  }
});

test("webContentsId 必须是正整数：越界的 id 会把 CDP 命令打到别的 WebContents 上", () => {
  for (const bad of [0, -1, 1.5, "7", NaN, Number.MAX_SAFE_INTEGER + 2]) {
    expect(parseAgentTarget({ tabId: TARGET.tabId, webContentsId: bad })).toStrictEqual({
      ok: false,
      code: "invalid-target",
    });
  }
});

test("多余字段直接拒绝，不做忽略未知字段的宽容处理", () => {
  expect(parseAgentTarget({ ...TARGET, extra: 1 })).toStrictEqual({
    ok: false,
    code: "invalid-target",
  });
});

test("ref 接受带不带 @ 前缀两种写法，返回值统一去掉前缀", () => {
  expect(parseAgentRefAction({ ...TARGET, ref: "e12" })).toStrictEqual({
    ok: true,
    value: { ...TARGET, ref: "e12" },
  });
  expect(parseAgentRefAction({ ...TARGET, ref: "@e12" })).toStrictEqual({
    ok: true,
    value: { ...TARGET, ref: "e12" },
  });
});

test("形状不对的 ref 拒绝", () => {
  for (const bad of ["", "e", "x1", "e99999", "@@e1", "<script>", 1]) {
    expect(parseAgentRefAction({ ...TARGET, ref: bad })).toStrictEqual({
      ok: false,
      code: "invalid-ref",
    });
  }
});

test("目标本身不合法时先报目标错误，不报 ref 错误", () => {
  expect(parseAgentRefAction({ tabId: "bad", webContentsId: 7, ref: "e1" })).toStrictEqual({
    ok: false,
    code: "invalid-target",
  });
});

test("填入空串是合法操作：清空输入框", () => {
  expect(parseAgentFillAction({ ...TARGET, ref: "e1", text: "" })).toStrictEqual({
    ok: true,
    value: { ...TARGET, ref: "e1", text: "" },
  });
});

test("超长文本拒绝", () => {
  const tooLong = "a".repeat(BROWSER_AGENT_MAX_TEXT_LENGTH + 1);
  expect(parseAgentFillAction({ ...TARGET, ref: "e1", text: tooLong })).toStrictEqual({
    ok: false,
    code: "invalid-text",
  });
  expect(
    parseAgentFillAction({ ...TARGET, ref: "e1", text: "a".repeat(BROWSER_AGENT_MAX_TEXT_LENGTH) }).ok,
  ).toBe(true);
});

test("非字符串文本拒绝", () => {
  expect(parseAgentFillAction({ ...TARGET, ref: "e1", text: 7 })).toStrictEqual({
    ok: false,
    code: "invalid-text",
  });
});

test("按键只接受映射表里有的键", () => {
  expect(parseAgentPressAction({ ...TARGET, key: "Enter" })).toStrictEqual({
    ok: true,
    value: { ...TARGET, key: "Enter", modifiers: [] },
  });
  for (const bad of ["a", "F13", "enter", "", 13]) {
    expect(parseAgentPressAction({ ...TARGET, key: bad })).toStrictEqual({
      ok: false,
      code: "invalid-key",
    });
  }
});

test("滚动量必须是有限数且在量级范围内", () => {
  expect(parseAgentScrollAction({ ...TARGET, deltaY: -400 })).toStrictEqual({
    ok: true,
    value: { ...TARGET, deltaY: -400 },
  });
  for (const bad of [Infinity, NaN, "400", BROWSER_AGENT_MAX_SCROLL_DELTA + 1, -BROWSER_AGENT_MAX_SCROLL_DELTA - 1]) {
    expect(parseAgentScrollAction({ ...TARGET, deltaY: bad })).toStrictEqual({
      ok: false,
      code: "invalid-scroll",
    });
  }
});

test("打开网址要过协议白名单", () => {
  expect(parseAgentNavigateAction({ ...TARGET, action: "open", url: "https://example.com/" }))
    .toStrictEqual({ ok: true, value: { ...TARGET, action: "open", url: "https://example.com/" } });
  expect(parseAgentNavigateAction({ ...TARGET, action: "open", url: "javascript:alert(1)" }))
    .toStrictEqual({ ok: false, code: "invalid-navigation" });
});

test("前进后退不需要网址，带了反而拒绝", () => {
  expect(parseAgentNavigateAction({ ...TARGET, action: "back" })).toStrictEqual({
    ok: true,
    value: { ...TARGET, action: "back" },
  });
  expect(parseAgentNavigateAction({ ...TARGET, action: "forward" }).ok).toBe(true);
  expect(parseAgentNavigateAction({ ...TARGET, action: "back", url: "https://example.com/" }))
    .toStrictEqual({ ok: false, code: "invalid-navigation" });
});

test("重新加载不需要网址，带了反而拒绝", () => {
  expect(parseAgentNavigateAction({ ...TARGET, action: "reload" })).toStrictEqual({
    ok: true,
    value: { ...TARGET, action: "reload" },
  });
  expect(parseAgentNavigateAction({ ...TARGET, action: "reload", url: "https://example.com/" }))
    .toStrictEqual({ ok: false, code: "invalid-navigation" });
});

test("未知导航动作与缺失网址都拒绝", () => {
  expect(parseAgentNavigateAction({ ...TARGET, action: "refresh" })).toStrictEqual({
    ok: false,
    code: "invalid-navigation",
  });
  expect(parseAgentNavigateAction({ ...TARGET, action: "open" })).toStrictEqual({
    ok: false,
    code: "invalid-navigation",
  });
});

test("等待页面加载不需要额外参数", () => {
  expect(parseAgentWaitAction({ ...TARGET, until: "load" })).toStrictEqual({
    ok: true,
    value: { ...TARGET, until: "load" },
  });
});

test("等待文本出现要带文本", () => {
  expect(parseAgentWaitAction({ ...TARGET, until: "text", text: "登录成功" })).toStrictEqual({
    ok: true,
    value: { ...TARGET, until: "text", text: "登录成功" },
  });
  expect(parseAgentWaitAction({ ...TARGET, until: "text" })).toStrictEqual({
    ok: false,
    code: "invalid-wait",
  });
  expect(parseAgentWaitAction({ ...TARGET, until: "text", text: "" })).toStrictEqual({
    ok: false,
    code: "invalid-wait",
  });
});

test("等待加载却带了文本，说明两种意图混在一起，拒绝", () => {
  expect(parseAgentWaitAction({ ...TARGET, until: "load", text: "x" })).toStrictEqual({
    ok: false,
    code: "invalid-wait",
  });
});

test("未知等待条件拒绝", () => {
  for (const bad of ["selector", "", 1, undefined]) {
    expect(parseAgentWaitAction({ ...TARGET, until: bad })).toStrictEqual({
      ok: false,
      code: "invalid-wait",
    });
  }
});

test("点击默认左键单击，button 与 clickCount 只接受白名单值", () => {
  expect(parseAgentClickAction({ ...TARGET, ref: "@e1" })).toStrictEqual({
    ok: true,
    value: { ...TARGET, ref: "e1", button: "left", clickCount: 1 },
  });
  expect(parseAgentClickAction({ ...TARGET, ref: "e1", button: "right", clickCount: 2 })).toStrictEqual({
    ok: true,
    value: { ...TARGET, ref: "e1", button: "right", clickCount: 2 },
  });
  for (const bad of [{ button: "middle" }, { clickCount: 3 }, { clickCount: "2" }, { button: null }]) {
    expect(parseAgentClickAction({ ...TARGET, ref: "e1", ...bad })).toStrictEqual({
      ok: false,
      code: "invalid-click",
    });
  }
});

test("逐字输入不接受空串：空串没有逐字可言，清空要用 fill", () => {
  expect(parseAgentTypeAction({ ...TARGET, ref: "e1", text: "" })).toStrictEqual({
    ok: false,
    code: "invalid-text",
  });
  expect(parseAgentTypeAction({ ...TARGET, ref: "e1", text: "hi\n" })).toStrictEqual({
    ok: true,
    value: { ...TARGET, ref: "e1", text: "hi\n" },
  });
});

test("选择下拉项要带非空 value", () => {
  expect(parseAgentSelectAction({ ...TARGET, ref: "e1", value: "北京" })).toStrictEqual({
    ok: true,
    value: { ...TARGET, ref: "e1", value: "北京" },
  });
  for (const bad of ["", 3, undefined]) {
    expect(parseAgentSelectAction({ ...TARGET, ref: "e1", value: bad })).toStrictEqual({
      ok: false,
      code: "invalid-select",
    });
  }
});

test("上传只收 1 到上限个绝对路径", () => {
  expect(parseAgentUploadAction({ ...TARGET, ref: "e1", paths: ["/tmp/a.png", "C:\\x\\b.pdf"] })).toStrictEqual({
    ok: true,
    value: { ...TARGET, ref: "e1", paths: ["/tmp/a.png", "C:\\x\\b.pdf"] },
  });
  for (const bad of [[], ["relative.png"], ["/ok", ""], "/tmp/a.png", Array(BROWSER_AGENT_MAX_UPLOAD_FILES + 1).fill("/tmp/a")]) {
    expect(parseAgentUploadAction({ ...TARGET, ref: "e1", paths: bad })).toStrictEqual({
      ok: false,
      code: "invalid-upload",
    });
  }
});

test("按键可带修饰键，重复去重，非法修饰键拒绝", () => {
  expect(parseAgentPressAction({ ...TARGET, key: "Enter" })).toStrictEqual({
    ok: true,
    value: { ...TARGET, key: "Enter", modifiers: [] },
  });
  expect(parseAgentPressAction({ ...TARGET, key: "Enter", modifiers: ["shift", "shift"] })).toStrictEqual({
    ok: true,
    value: { ...TARGET, key: "Enter", modifiers: ["shift"] },
  });
  for (const bad of [["cmd"], "shift", [1]]) {
    expect(parseAgentPressAction({ ...TARGET, key: "Enter", modifiers: bad })).toStrictEqual({
      ok: false,
      code: "invalid-key",
    });
  }
});
