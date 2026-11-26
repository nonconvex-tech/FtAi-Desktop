import { describe, expect, it } from "vitest";
import {
  EXTERNAL_BROWSER_METHODS,
  makeExternalTabId,
  parseExternalTabId,
  protocolUpgradeTarget,
} from "@shared/browser/external/protocol";
import { createExtensionMethods } from "../apps/browser-extension/src/methods";
import { createAppMethods } from "../apps/electron/main/browser/external/methods";

describe("外部浏览器的双端方法契约", () => {
  it("扩展实际分发表与协议声明完全一致，既不漏实现也不多实现", () => {
    // 分组对象构造时要注册 tabs.onUpdated；这里只比对方法表，给一个最小的 Chrome
    const chrome = { tabs: { onUpdated: { addListener: () => {} } } } as unknown as Parameters<typeof createExtensionMethods>[0];
    const extension = createExtensionMethods(chrome, {
      instanceId: "instance-a", name: "Chrome", version: "140", extensionVersion: "0.1.0",
    });
    expect(Object.keys(extension).sort()).toEqual([...EXTERNAL_BROWSER_METHODS.extension].sort());
    expect(Object.values(extension).every((handler) => typeof handler === "function")).toBe(true);
  });
  it("App 实际分发表与协议声明完全一致，既不漏实现也不多实现", () => {
    const app = createAppMethods({ channel: "dev", appVersion: "0.11.10", onHandshake: () => {} });
    expect(Object.keys(app).sort()).toEqual([...EXTERNAL_BROWSER_METHODS.app].sort());
    expect(Object.values(app).every((handler) => typeof handler === "function")).toBe(true);
  });
});

describe("外部标签 ID", () => {
  it("完整携带实例和 Chrome 数字 ID，可往返解析", () => {
    expect(makeExternalTabId("instance-a", 42)).toBe("external:instance-a:42");
    expect(parseExternalTabId("external:instance-a:42")).toEqual({ instanceId: "instance-a", tabId: 42 });
    expect(makeExternalTabId("instance-b", 42)).not.toBe(makeExternalTabId("instance-a", 42));
  });
  it.each([null, 42, "42", "internal:a:42", "external::42", "external:a:-1", "external:a:1.5", "external:a:01", "external:a:9007199254740992", "external:a:b:42"])("拒绝坏 ID %j", (id) => {
    expect(parseExternalTabId(id)).toBeNull();
  });
  it.each([["", 1], ["a:b", 1], ["a", -1], ["a", 1.5], ["a", Infinity]] as const)("构造时也拒绝坏输入 %s / %s", (instance, tab) => {
    expect(() => makeExternalTabId(instance, tab)).toThrow("invalid_params");
  });
});

describe("协议升级方向", () => {
  it.each([[1, 1, null], [1, 2, "app"], [2, 1, "extension"]] as const)("App=%s 扩展=%s 时提示 %s", (app, extension, target) => {
    expect(protocolUpgradeTarget(app, extension)).toBe(target);
  });
});
