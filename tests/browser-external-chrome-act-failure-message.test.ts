import { describe, expect, it, vi } from "vitest";
import type { ChromeToolContext } from "@/services/browser-tool.service";
import { NONCE, idleBuiltin, insideBoundary, outsideBoundary, run } from "./helpers/browser-tool-fixtures";

/**
 * Chrome 动作失败时，主进程给的说明（message）带不带给模型。
 * 主进程的 IpcError 没有调试信息时会用错误码充当 message；这时再带上只是重复，不带。
 * 说明与错误码不同才带上，而且说明可能含页面文字，必须包在不可信内容边界里。
 * 与内置浏览器工具 browser-tool.ts 的做法一致。
 * 入口是统一的 handleBrowserDynamicTool（ftai_browser / browser_snapshot，按 external: 前缀交给 Chrome），
 * 错误码带 browser_ 前缀；边界来源名不锁，这里只认我们给的 nonce。
 */
const agentTab = "external:instance-a:42";
const nonce = NONCE;
const OPEN_PREFIX = "<external_browser-";

function snapshotFailing(error: { code: string; message?: string }) {
  const context: ChromeToolContext = {
    locale: "zh-CN", conversationId: "session", title: "对话", nonce: () => nonce,
    requestApproval: vi.fn(async () => "accept" as const),
    // 进站核对向权限入口要（这里一律放行，本文件只关心失败说明）
    requestPermission: vi.fn(async () => ({ result: "allowed" })),
    // isControlCancelled、isTurnEnded 都是必选成员：不处于「已取消」、这一轮还没收尾
    isControlCancelled: () => false,
    isTurnEnded: () => false,
    browser: {
      status: vi.fn(async () => ({ ok: true, data: { state: "connected", browser: { name: "Chrome", version: "140", extensionVersion: "0.1.0", instanceId: "instance-a" } } })),
      groupList: vi.fn(async () => ({ ok: true, data: { tabs: [{ id: agentTab, title: "FtAi 开的页", url: "https://example.com/start", handedOverOrigin: null }] } })),
      act: vi.fn(async () => ({ ok: false, error })),
    } as never,
  };
  return run({ namespace: "ftai_browser", tool: "browser_snapshot", arguments: { display_title: "取结构", tabId: agentTab } }, { builtin: idleBuiltin(), chrome: context });
}

const body = (response: any) => JSON.parse(response.contentItems[0].text);
const allText = (response: any) => response.contentItems.map((item: any) => item.text ?? "").join("\n");

describe("Chrome 动作失败时的说明", () => {
  it("说明与错误码完全相同：不带说明，只有错误码及其提示", async () => {
    const response = await snapshotFailing({ code: "command_failed", message: "command_failed" });
    expect(response?.success).toBe(false);
    const payload = body(response);
    expect(payload).toMatchObject({ status: "error", code: "browser_command_failed" });
    expect(payload).not.toHaveProperty("message");
    expect(allText(response)).not.toContain(OPEN_PREFIX);
  });

  it("说明与错误码不同：带上说明，说明包在不可信内容边界里，边界外看不到原文", async () => {
    const message = "Node with given id does not belong to the document";
    const response = await snapshotFailing({ code: "command_failed", message });
    const payload = body(response);
    expect(payload.code).toBe("browser_command_failed");
    expect(payload.message.startsWith(OPEN_PREFIX)).toBe(true);
    expect(payload.message.endsWith(`:${nonce}>`)).toBe(true);
    expect(insideBoundary(payload.message)).toContain(message);
    // 去掉边界内的部分后，说明原文不再出现
    expect(outsideBoundary(allText(response))).not.toContain(message);
  });

  it.each([
    ["空字符串", ""],
    ["缺省", undefined],
  ])("说明为空（%s）：不带说明", async (_name, message) => {
    const response = await snapshotFailing({ code: "command_failed", ...(message === undefined ? {} : { message }) });
    const payload = body(response);
    expect(payload.code).toBe("browser_command_failed");
    expect(payload).not.toHaveProperty("message");
    expect(allText(response)).not.toContain(OPEN_PREFIX);
  });
});
