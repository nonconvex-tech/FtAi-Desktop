import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 对话收尾类的 Chrome 调用跟随管理端开关（关着时全停）：`releaseChromeGroup`（删除 / 归档对话收掉分组）、
 * `endChromeTurn`（一轮结束卸调试器）、`resumeChromeControl`（解除「已取消」）跟随渲染进程最后一次经
 * `browserExternalService.setEnabled` 告诉主进程的值：没告诉过或告诉的是关着时不发，开着时照常发。
 *
 * 服务层不读 store，所以这个值由 `browserExternalService.setEnabled` 顺带记在服务层。
 * 只换 `window.electronAPI` 这一个边界；每个用例重新加载模块，服务层记下的值不跨用例。
 */
const invoked: { channel: string; payload: unknown }[] = [];
beforeEach(() => {
  vi.resetModules();
  invoked.length = 0;
  vi.stubGlobal("window", { electronAPI: {
    invoke: vi.fn(async (channel: string, payload: unknown) => { invoked.push({ channel, payload }); return { ok: true, data: null }; }),
    on: vi.fn(() => () => {}),
  } });
});
afterEach(() => { vi.unstubAllGlobals(); });

async function load() {
  const { browserExternalService } = await import("@/services/browser-external.service");
  const { releaseChromeGroup } = await import("@/services/chrome-group-release");
  const { endChromeTurn, resumeChromeControl } = await import("@/services/chrome-turn-release");
  const { browserExternalIpc } = await import("@shared/ipc/browser-external");
  const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };
  const fire = async () => {
    releaseChromeGroup("s1");
    endChromeTurn("s1", "季度复盘");
    resumeChromeControl("s1");
    await flush();
  };
  const sent = () => invoked.map(({ channel }) => channel).filter((channel) => channel !== browserExternalIpc.setEnabled.channel);
  return { browserExternalService, browserExternalIpc, fire, sent };
}

describe("收尾类调用只在开着时发出", () => {
  it("没告诉过主进程（快照还没到）：一条都不发", async () => {
    const f = await load();
    await f.fire();
    expect(f.sent()).toEqual([]);
  });

  it("开着：三条照常发出，载荷不变", async () => {
    const f = await load();
    await f.browserExternalService.setEnabled({ enabled: true });
    expect(invoked[0]).toEqual({ channel: f.browserExternalIpc.setEnabled.channel, payload: { enabled: true } });
    await f.fire();
    expect(invoked.slice(1)).toEqual([
      { channel: f.browserExternalIpc.closeGroup.channel, payload: { conversationId: "s1" } },
      { channel: f.browserExternalIpc.turnEnd.channel, payload: { conversationId: "s1", title: "季度复盘" } },
      { channel: f.browserExternalIpc.resumeControl.channel, payload: { conversationId: "s1" } },
    ]);
  });

  it("运行中关掉：之后一条都不发；再打开又照常发", async () => {
    const f = await load();
    await f.browserExternalService.setEnabled({ enabled: true });
    await f.browserExternalService.setEnabled({ enabled: false });
    await f.fire();
    expect(f.sent()).toEqual([]);
    await f.browserExternalService.setEnabled({ enabled: true });
    await f.fire();
    expect(f.sent()).toHaveLength(3);
  });

  it("开着但 IPC 失败或同步抛错：照旧吞掉，不影响调用方", async () => {
    const f = await load();
    await f.browserExternalService.setEnabled({ enabled: true });
    (window as unknown as { electronAPI: { invoke: ReturnType<typeof vi.fn> } }).electronAPI.invoke.mockImplementation(() => { throw new Error("boom"); });
    await expect(f.fire()).resolves.toBeUndefined();
  });
});
