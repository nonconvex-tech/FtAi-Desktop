import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createExtensionMethods } from "../apps/browser-extension/src/methods";
import { ConversationGroups } from "../apps/browser-extension/src/groups";
import { DebuggerSessions } from "../apps/browser-extension/src/debugger";
import { BrowserExtensionConnection } from "../apps/browser-extension/src/connection";
import { createAppMethods } from "../apps/electron/main/browser/external/methods";
import * as protocol from "@shared/browser/external/protocol";
import channels from "../apps/browser-extension/channels.json";
import { createFakeDebuggerChrome } from "./helpers/fake-chrome-debugger";
import { createExtensionBridge } from "./helpers/browser-extension-bridge";

/**
 * 扩展与协议。契约测试，同时加载 FtAi 与扩展两侧：
 * - 协议常量两侧一致（当前为 8），两侧真实握手都用它；
 * - 调试命令白名单（两侧共用一份）加上 `DOM.setFileInputFiles`，扩展真的放行它；
 * - 协议 6 的旧扩展连上来：报版本不符并附 upgrade（提示扩展需要更新）。
 */

const info = { instanceId: "inst-a", name: "Chrome", version: "140", extensionVersion: "0.1.0" };
const conv = { conversationId: "session-1", title: "季度复盘" };
const id = (tabId: number) => `external:${info.instanceId}:${tabId}`;
const numeric = (externalId: string) => Number(externalId.split(":")[2]);

function extensionSide() {
  const f = createFakeDebuggerChrome();
  f.addWindow();
  const groups = new ConversationGroups(f.chrome, info.instanceId);
  const sessions = new DebuggerSessions(f.chrome, groups, info.instanceId);
  const methods = createExtensionMethods(f.chrome, info, groups, sessions);
  const call = <T = any>(method: string, params: unknown) => methods[method](params) as Promise<T>;
  const open = async (url = "https://a.example/") => numeric((await call("tabs.open", { ...conv, url })).tabId);
  return { f, call, open };
}

describe("协议版本与握手", () => {
  it("两侧共用的协议常量是 8", () => {
    expect(protocol.EXTERNAL_BROWSER_PROTOCOL_VERSION).toBe(8);
  });

  describe("双端真实握手", () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

    it("扩展发出的握手带协议 8，FtAi 接受并回协议 8", async () => {
      const accepted = vi.fn();
      const bridge = createExtensionBridge({ extensionId: channels.dev.extensionId,
        methods: () => createAppMethods({ channel: "dev", appVersion: "test", onHandshake: accepted }) });
      await new BrowserExtensionConnection(bridge.chrome, channels.dev.nativeHostName, "Chrome/140").start();
      expect(bridge.attempts[0].sent[0]).toMatchObject({ method: "handshake", params: { protocolVersion: 8 } });
      expect(bridge.attempts[0].responses[0]).toMatchObject({ result: { protocolVersion: 8, appVersion: "test" } });
      expect(accepted).toHaveBeenCalledOnce();
    });
  });

  it("协议 6 的旧扩展握手：报 protocol_version_mismatch（app 8、扩展 6），升级方向是扩展", () => {
    const mismatch = vi.fn();
    const app = createAppMethods({ channel: "dev", appVersion: "t", onHandshake: vi.fn(), onMismatch: mismatch });
    expect(() => app.handshake({ protocolVersion: 6, extensionId: channels.dev.extensionId, extensionVersion: "0.1.0", instanceId: "i", browser: { name: "Chrome", version: "140" } }))
      .toThrow(expect.objectContaining({ code: "protocol_version_mismatch", params: { appProtocolVersion: 8, extensionProtocolVersion: 6 } }));
    expect(mismatch).toHaveBeenCalledExactlyOnceWith(6);
    expect(protocol.protocolUpgradeTarget(protocol.EXTERNAL_BROWSER_PROTOCOL_VERSION, 6)).toBe("extension");
  });
});

describe("调试命令白名单里有 DOM.setFileInputFiles", () => {
  it("两侧共用的白名单里有它，且不重复", () => {
    const list = protocol.EXTERNAL_BROWSER_DEBUGGER_COMMANDS as readonly string[];
    expect(list).toContain("DOM.setFileInputFiles");
    expect(new Set(list).size).toBe(list.length);
  });

  it("其余危险类别仍不在白名单里（网络、存储、下载、关浏览器、开新目标）", () => {
    const list = protocol.EXTERNAL_BROWSER_DEBUGGER_COMMANDS as readonly string[];
    for (const method of ["Network.getCookies", "Storage.getCookies", "Page.setDownloadBehavior", "Browser.close", "Target.createTarget"]) {
      expect(list).not.toContain(method);
    }
  });

  it("扩展真的放行 DOM.setFileInputFiles：原样转发方法与参数（文件路径、元素），返回 Chrome 的结果", async () => {
    const s = extensionSide();
    const tab = await s.open();
    s.f.responses.set("DOM.setFileInputFiles", {});
    const params = { files: ["/Users/me/a.png"], backendNodeId: 9 };
    await expect(s.call("debugger.send", { ...conv, tabId: id(tab), method: "DOM.setFileInputFiles", params })).resolves.toEqual({});
    expect(s.f.commands.filter((item) => item.method === "DOM.setFileInputFiles")).toEqual([{ tabId: tab, method: "DOM.setFileInputFiles", params }]);
  });

  it("分组边界照旧：别的对话的标签页上同样的命令报 tab_not_in_group", async () => {
    const s = extensionSide();
    const tab = await s.open();
    await expect(s.call("debugger.send", { conversationId: "other", title: "别的", tabId: id(tab), method: "DOM.setFileInputFiles", params: { files: ["/a"], backendNodeId: 9 } }))
      .rejects.toMatchObject({ code: "tab_not_in_group" });
    expect(s.f.commands.filter((item) => item.method === "DOM.setFileInputFiles")).toEqual([]);
  });
});
