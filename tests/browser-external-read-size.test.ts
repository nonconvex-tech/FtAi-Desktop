import { describe, expect, it } from "vitest";
import { EXTERNAL_BROWSER_MAX_MESSAGE_BYTES } from "@shared/browser/external/protocol";
import { fitReadResponse } from "../apps/browser-extension/src/message-size";
import { ExternalBrowserRpc } from "@shared/browser/external/rpc";

const id = "app-1";
const base = { tabId: "external:instance-a:42", url: "https://example.com/read", title: "标题" };
const response = (text: string, truncated = false) => ({ jsonrpc: "2.0", id, result: { ...base, text, truncated } });
const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;

describe("tabs.read 按真实 JSON-RPC UTF-8 帧预算截断", () => {
  it("ASCII正文未超限时原样发送，预算计入外层信封和元数据", () => {
    const value = response("正文");
    expect(fitReadResponse(value, "tabs.read")).toEqual(value);
    expect(bytes(value)).toBeLessThan(EXTERNAL_BROWSER_MAX_MESSAGE_BYTES);
  });

  it.each([
    ["控制字符", "\u0001"],
    ["大量小于号", "<"],
    ["多字节字符", "中"],
  ])("%s正文超限时完整字符截断、标记为true且实际帧不超过8 MiB", (_name, character) => {
    const count = character === "<" ? 9 * 1024 * 1024 : character === "中" ? 4 * 1024 * 1024 : 2 * 1024 * 1024;
    const value = fitReadResponse(response(character.repeat(count)), "tabs.read") as any;
    expect(value.result.truncated).toBe(true);
    expect(value.result.text).not.toContain("�");
    expect(bytes(value)).toBeLessThanOrEqual(EXTERNAL_BROWSER_MAX_MESSAGE_BYTES);
    expect(value.result.text.length).toBeGreaterThan(0);
  });

  it("只剩元数据就超过8 MiB时返回page_too_large，不发超大成功帧", () => {
    const value = response("正文");
    value.result.title = "<".repeat(EXTERNAL_BROWSER_MAX_MESSAGE_BYTES);
    const fitted = fitReadResponse(value, "tabs.read") as any;
    expect(fitted).toEqual({ jsonrpc: "2.0", id, error: {
      code: -32000, message: "page_too_large", data: { code: "page_too_large" },
    }});
    expect(bytes(fitted)).toBeLessThan(EXTERNAL_BROWSER_MAX_MESSAGE_BYTES);
  });

  it("group.list等其它成功响应不被读页截断器改写", () => {
    const value = { jsonrpc: "2.0", id, result: { tabs: [{ title: "<".repeat(2 * 1024 * 1024) }] } };
    expect(fitReadResponse(value, "group.list")).toEqual(value);
  });

  it("真实扩展RPC响应发送路径使用同一个精确预算，不把超大结果交给Native Messaging", async () => {
    let received: unknown;
    let ext: ExternalBrowserRpc;
    const app = new ExternalBrowserRpc(message => { void ext.receive(message); }, "app", {});
    ext = new ExternalBrowserRpc(
      message => { received = message; void app.receive(message); }, "ext",
      { "tabs.read": () => ({ ...base, text: "\u0001".repeat(2 * 1024 * 1024), truncated: false }) },
      undefined, undefined, {}, (message, method) => fitReadResponse(message, method),
    );
    await expect(app.request("tabs.read", { tabId: base.tabId, expectedOrigin: "https://example.com" })).resolves.toMatchObject({ truncated: true });
    expect(received && bytes(received)).toBeLessThanOrEqual(EXTERNAL_BROWSER_MAX_MESSAGE_BYTES);
    app.close(); ext.close();
  });
});
