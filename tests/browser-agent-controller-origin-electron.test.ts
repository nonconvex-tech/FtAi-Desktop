import { describe, expect, it } from "vitest";
import {
  parseAgentClickAction, parseAgentFillAction, parseAgentPressAction, parseAgentRefAction, parseAgentScrollAction,
  parseAgentSelectAction, parseAgentTarget, parseAgentTypeAction, parseAgentUploadAction, parseAgentWaitAction,
  parseAgentNavigateAction,
} from "@shared/browser/agent/browser-agent-ipc-params";

/**
 * 页面动作的 IPC 载荷带上审批时的站点 `expectedOrigin`：参数校验（browser-agent-ipc-params）放行合法的 `expectedOrigin`
 * 与表示「执行时必须仍然没有站点」的 null、拒绝坏值。
 */

const TARGET = { tabId: "browser:a1b2c3", webContentsId: 7 };
const APP = "https://app.example";

describe("参数校验放行 expectedOrigin（browser-agent-ipc-params）", () => {
  const base = { ...TARGET, expectedOrigin: APP };
  it.each([
    ["目标", () => parseAgentTarget(base)],
    ["点击", () => parseAgentClickAction({ ...base, ref: "e1" })],
    ["悬停", () => parseAgentRefAction({ ...base, ref: "e1" })],
    ["填写", () => parseAgentFillAction({ ...base, ref: "e1", text: "x" })],
    ["逐字输入", () => parseAgentTypeAction({ ...base, ref: "e1", text: "x" })],
    ["选择", () => parseAgentSelectAction({ ...base, ref: "e1", value: "北京" })],
    ["上传", () => parseAgentUploadAction({ ...base, ref: "e1", paths: ["/tmp/a.png"] })],
    ["按键", () => parseAgentPressAction({ ...base, key: "Enter" })],
    ["滚动", () => parseAgentScrollAction({ ...base, deltaY: 1 })],
    ["等待", () => parseAgentWaitAction({ ...base, until: "load" })],
    ["后退", () => parseAgentNavigateAction({ ...base, action: "back" })],
  ])("%s：带合法的 expectedOrigin 校验通过，值原样带过去", (_label, parse) => {
    const parsed = parse() as { ok: boolean; value?: Record<string, unknown> };
    expect(parsed.ok).toBe(true);
    expect(parsed.value).toMatchObject({ expectedOrigin: APP });
  });

  it.each([
    ["不是字符串", 42],
    ["不是 http(s) 站点", "file:///Users/me"],
    ["带路径的网址而不是站点", "https://app.example/path"],
    ["空串", ""],
  ])("expectedOrigin %s：校验不通过，不交给控制器（对照：合法站点能通过）", (_label, value) => {
    expect(parseAgentClickAction({ ...TARGET, ref: "e1", expectedOrigin: value }).ok).toBe(false);
    expect(parseAgentClickAction({ ...TARGET, ref: "e1", expectedOrigin: APP }).ok).toBe(true);
  });

  it("不带 expectedOrigin 照旧通过（字段不出现 = 旧调用方，不核对）", () => {
    expect(parseAgentClickAction({ ...TARGET, ref: "e1" })).toMatchObject({ ok: true });
  });

  // null 是合法值，表示「执行时必须仍然没有站点」，要原样交给控制器，不能被当成没带
  it.each([
    ["目标", () => parseAgentTarget({ ...TARGET, expectedOrigin: null })],
    ["点击", () => parseAgentClickAction({ ...TARGET, ref: "e1", expectedOrigin: null })],
    ["上传", () => parseAgentUploadAction({ ...TARGET, ref: "e1", paths: ["/tmp/a.png"], expectedOrigin: null })],
    ["后退", () => parseAgentNavigateAction({ ...TARGET, action: "back", expectedOrigin: null })],
  ])("%s：expectedOrigin 为 null 校验通过，null 原样带过去", (_label, parse) => {
    const parsed = parse() as { ok: boolean; value?: Record<string, unknown> };
    expect(parsed.ok).toBe(true);
    expect(parsed.value).toHaveProperty("expectedOrigin", null);
  });
});
