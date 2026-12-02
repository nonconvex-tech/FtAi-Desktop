import { expect, it } from "vitest";
import { ExternalBrowserRpc } from "@shared/browser/external/rpc";
import * as protocol from "@shared/browser/external/protocol";

const tabId = "external:instance-a:42";
// 读取参数带上对话；分组边界由分组的测试单独覆盖，这里注入直通的分组对象，只测读取逻辑
const params = { conversationId: "session-1", title: "季度复盘", tabId, expectedOrigin: "https://example.com" };

it("坏协议参数和错标签结果被拒绝", () => {
  for (const value of [{}, { ...params, expectedOrigin: "https://example.com/path" }, { ...params, expectedOrigin: "file://" }, { ...params, tabId: 42 }]) {
    expect(() => protocol.parseReadParams(value)).toThrow("invalid_params");
  }
  for (const value of [{}, { tabId: "external:other:42", url: "https://example.com", title: "", text: "", truncated: false }, { tabId, url: "x", title: "", text: 2, truncated: false }]) {
    expect(() => protocol.parseReadResult(value, tabId)).toThrow("invalid_params");
  }
});

it.each(["page_not_readable", "site_access_denied", "tab_discarded", "page_navigated", "read_timeout", "page_too_large"])("业务码 %s 在双向 RPC 中保真", async code => {
  const app = new ExternalBrowserRpc(message => { void ext.receive(message); }, "app", {});
  const ext = new ExternalBrowserRpc(message => { void app.receive(message); }, "ext", {
    "tabs.read": () => { throw new protocol.ExternalBrowserError(code as protocol.ExternalBrowserErrorCode); },
  });
  await expect(app.request("tabs.read", params)).rejects.toMatchObject({ code });
  app.close(); ext.close();
});
