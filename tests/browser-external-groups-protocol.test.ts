import { describe, expect, it } from "vitest";
import { ExternalBrowserRpc } from "@shared/browser/external/rpc";
import * as protocol from "@shared/browser/external/protocol";

/**
 * 以对话分组为边界的协议契约：两侧共用的参数与返回校验、错误码在双向 RPC 中保真。
 */
const conv = { conversationId: "session-1", title: "季度复盘" };
const tabId = "external:instance-a:42";

describe("参数与返回的校验（两侧共用）", () => {
  it("对话参数：对话 ID 必须是非空、无控制字符、不超过 200 字的字符串；标题必须是字符串", () => {
    expect(protocol.parseGroupParams(conv)).toEqual(conv);
    for (const bad of [{ title: "t" }, { conversationId: "", title: "t" }, { conversationId: "a\nb", title: "t" }, { conversationId: "x".repeat(201), title: "t" }, { conversationId: "s", title: 1 }, null]) {
      expect(() => protocol.parseGroupParams(bad)).toThrow(expect.objectContaining({ code: "invalid_params" }));
    }
  });

  it("打开：地址必须是完整的 http(s) 地址", () => {
    expect(protocol.parseOpenParams({ ...conv, url: "https://a.example/x?y=1" })).toEqual({ ...conv, url: "https://a.example/x?y=1" });
    for (const url of ["chrome://settings", "file:///etc/passwd", "javascript:alert(1)", "/relative", 42]) {
      expect(() => protocol.parseOpenParams({ ...conv, url })).toThrow(expect.objectContaining({ code: "invalid_params" }));
    }
  });

  it("读取参数带上对话与审批时冻结的站点", () => {
    const params = { ...conv, tabId, expectedOrigin: "https://a.example" };
    expect(protocol.parseReadParams(params)).toEqual(params);
    expect(() => protocol.parseReadParams({ tabId, expectedOrigin: "https://a.example" })).toThrow(expect.objectContaining({ code: "invalid_params" }));
  });

  it("分组列表：每项的 ID 必须属于当前实例，拖入站点只能是 null 或规范站点", () => {
    const tab = { id: tabId, title: "t", url: "https://a.example/", handedOverOrigin: null };
    expect(protocol.parseGroupListResult({ tabs: [tab, { ...tab, handedOverOrigin: "https://user.example" }] }, "instance-a").tabs).toHaveLength(2);
    for (const bad of [{ ...tab, id: "external:other:42" }, { ...tab, handedOverOrigin: "https://user.example/path" }, { ...tab, handedOverOrigin: undefined }]) {
      expect(() => protocol.parseGroupListResult({ tabs: [bad] }, "instance-a")).toThrow(expect.objectContaining({ code: "invalid_params" }));
    }
  });

  it("导航结果、关闭结果、收尾结果", () => {
    expect(protocol.parseNavigationResult({ tabId, url: "https://a.example/", title: "t" }, "instance-a")).toEqual({ tabId, url: "https://a.example/", title: "t" });
    expect(() => protocol.parseNavigationResult({ tabId: "external:other:1", url: "u", title: "t" }, "instance-a")).toThrow();
    expect(protocol.parseCloseResult({ tabId, result: "released" }, tabId)).toEqual({ tabId, result: "released" });
    expect(() => protocol.parseCloseResult({ tabId, result: "deleted" }, tabId)).toThrow();
    expect(protocol.parseGroupCloseResult({ closed: 2, released: 0 })).toEqual({ closed: 2, released: 0 });
    expect(() => protocol.parseGroupCloseResult({ closed: -1, released: 0 })).toThrow();
  });

  it("no_history 的错误码在双向 RPC 中保真，不会被降级成参数错误（FtAi 侧前进后退没有历史时使用）", async () => {
    const app = new ExternalBrowserRpc(message => { void ext.receive(message); }, "app", {});
    const ext = new ExternalBrowserRpc(message => { void app.receive(message); }, "ext", { boom: () => { throw new protocol.ExternalBrowserError("no_history"); } });
    await expect(app.request("boom")).rejects.toMatchObject({ code: "no_history" });
    app.close(); ext.close();
  });
});
