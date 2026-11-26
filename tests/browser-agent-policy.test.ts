import { test, expect } from "vitest";
import * as browserActionPolicy from "@shared/browser/agent/browser-action-policy";
import { checkAgentNavigationUrl } from "@shared/browser/agent/browser-url-policy";

// 动作不再按 consequence 判定，decideBrowserAction 已删除：系统只审批「访问这个站点」，在权限入口里按站点做。
// 动作类别保留：写操作发出前登记 Agent 动作（区分页面跳转是不是动作的回声）要用。
test("动作策略不再导出 decideBrowserAction", () => {
  expect(browserActionPolicy).not.toHaveProperty("decideBrowserAction");
});

test("动作类别常量仍导出：只读类别是读取、滚动、等待（登记 Agent 动作要用）", () => {
  expect(browserActionPolicy.BROWSER_READONLY_CATEGORIES).toEqual(["read", "scroll", "wait"]);
});

test("导航放行 http/https", () => {
  expect(checkAgentNavigationUrl("https://example.com/path?q=1")).toStrictEqual({
    ok: true,
    url: "https://example.com/path?q=1",
  });
  expect(checkAgentNavigationUrl("http://example.com/").ok).toBe(true);
});

test("导航放行 file：Agent 本就能读任意路径，挡它只损失本地产物预览", () => {
  expect(checkAgentNavigationUrl("file:///tmp/report.html").ok).toBe(true);
});

test("导航放行 about:blank，但不放行其它 about: 页", () => {
  expect(checkAgentNavigationUrl("about:blank").ok).toBe(true);
  expect(checkAgentNavigationUrl("about:config")).toStrictEqual({
    ok: false,
    code: "blocked-protocol",
  });
});

test("javascript: 必须挡住，否则等于从后门恢复了任意 JS 执行", () => {
  expect(checkAgentNavigationUrl("javascript:alert(1)")).toStrictEqual({
    ok: false,
    code: "blocked-protocol",
  });
});

test("其它协议一律拒绝", () => {
  expect(checkAgentNavigationUrl("data:text/html,<h1>x</h1>")).toStrictEqual({
    ok: false,
    code: "blocked-protocol",
  });
  expect(checkAgentNavigationUrl("ftai://open")).toStrictEqual({
    ok: false,
    code: "blocked-protocol",
  });
});

test("解析不了的输入报 malformed，与协议被禁区分开", () => {
  expect(checkAgentNavigationUrl("不是网址")).toStrictEqual({
    ok: false,
    code: "malformed",
  });
  expect(checkAgentNavigationUrl("")).toStrictEqual({ ok: false, code: "malformed" });
});
