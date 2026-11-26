import { afterEach, describe, expect, it, vi } from "vitest";
import { createExtensionMethods } from "../apps/browser-extension/src/methods";
import { ConversationGroups } from "../apps/browser-extension/src/groups";
import { DebuggerSessions } from "../apps/browser-extension/src/debugger";
import { EXTERNAL_BROWSER_READ_REQUEST_TIMEOUT_MS } from "@shared/browser/external/protocol";
import { readBrowserDocument } from "@shared/browser/agent/browser-read-script";
import { createFakeDebuggerChrome } from "./helpers/fake-chrome-debugger";

/**
 * 扩展一侧：Chrome 页上挂着弹窗时读取这一页。
 *
 * 复现：弹窗把页面阻塞住，chrome.scripting.executeScript 一直不返回；读取前先注入的光晕没有时限，
 * 读取本身的 20 秒计时还没开始就卡住了，于是 FtAi 等满 25 秒兜底、把整条连接当成断线（报「未连接」）。
 * 修复后：读取前先查弹窗，有就立即报 dialog_pending；扩展不知道有弹窗时（没挂调试器），读取也必须在 FtAi 的兜底之前返回。
 */

const info = { instanceId: "inst-a", name: "Chrome", version: "140", extensionVersion: "0.1.0" };
const conv = { conversationId: "session-1", title: "季度复盘" };
const id = (tabId: number) => `external:${info.instanceId}:${tabId}`;
const numeric = (externalId: string) => Number(externalId.split(":")[2]);
const STILL_WAITING = "仍在等待";
const dialog = { type: "confirm", message: "确定要离开吗？", url: "https://a.example/", hasBrowserHandler: false, defaultPrompt: "" };

function setup() {
  const f = createFakeDebuggerChrome();
  f.addWindow();
  const groups = new ConversationGroups(f.chrome, info.instanceId);
  const sessions = new DebuggerSessions(f.chrome, groups, info.instanceId);
  sessions.attachNotifier(() => {});
  const methods = createExtensionMethods(f.chrome, info, groups, sessions);
  const call = <T = any>(method: string, params: unknown) => methods[method](params) as Promise<T>;
  const open = async () => numeric((await call("tabs.open", { ...conv, url: "https://a.example/" })).tabId);
  const send = (tabId: number, method: string, params?: Record<string, unknown>) =>
    call("debugger.send", { ...conv, tabId: id(tabId), method, ...(params ? { params } : {}) });
  const read = (tabId: number) => call("tabs.read", { ...conv, tabId: id(tabId), expectedOrigin: "https://a.example" });
  /** 页面被弹窗阻塞：往页面里注入的脚本（光晕、读正文）一直不返回，直到 unblock。 */
  const original = f.chrome.scripting.executeScript.getMockImplementation()!;
  const page = { blocked: false };
  f.chrome.scripting.executeScript.mockImplementation(async (injection: never) => {
    if (page.blocked) return await new Promise(() => {});
    return await original(injection);
  });
  const readInjections = () => f.chrome.scripting.executeScript.mock.calls.filter(([injection]) => (injection as { func: unknown }).func === readBrowserDocument);
  return { f, sessions, call, open, send, read, page, readInjections };
}

async function settle<T>(promise: Promise<T>, ms = 500): Promise<T | typeof STILL_WAITING> {
  return await Promise.race([promise.catch((error) => error), new Promise<typeof STILL_WAITING>((resolve) => setTimeout(() => resolve(STILL_WAITING), ms))]) as T | typeof STILL_WAITING;
}

afterEach(() => { vi.useRealTimers(); });

describe("挂着弹窗时读取", () => {
  it("扩展已知道这一页有弹窗（调试器挂着、收到了弹窗事件）：读取立即报 dialog_pending，带类型与文字，不往页面注入读正文脚本", async () => {
    const s = setup();
    const tab = await s.open();
    await s.send(tab, "Page.getLayoutMetrics");
    s.page.blocked = true;
    s.f.emit(tab, "Page.javascriptDialogOpening", dialog);
    const outcome = await settle(s.read(tab));
    expect(outcome).not.toBe(STILL_WAITING);
    expect(outcome).toMatchObject({ code: "dialog_pending", params: { type: "confirm", message: "确定要离开吗？" } });
    expect(s.readInjections()).toEqual([]);
  });

  it("扩展不知道有弹窗（这一轮没挂过调试器），页面被阻塞：读取在 FtAi 的兜底时限之前返回超时或弹窗待处理，不一直挂着", async () => {
    const s = setup();
    const tab = await s.open();
    vi.useFakeTimers();
    s.page.blocked = true;
    let outcome: unknown = STILL_WAITING;
    void s.read(tab).then((value) => { outcome = value; }, (error) => { outcome = error; });
    await vi.advanceTimersByTimeAsync(EXTERNAL_BROWSER_READ_REQUEST_TIMEOUT_MS - 1);
    expect(outcome, "读取一直挂着，FtAi 会等满兜底时限").not.toBe(STILL_WAITING);
    expect(outcome).toMatchObject({ code: expect.stringMatching(/^(read_timeout|dialog_pending)$/) });
  });

  it("弹窗处理之后再读：照常返回正文（回归）", async () => {
    const s = setup();
    const tab = await s.open();
    await s.send(tab, "Page.getLayoutMetrics");
    s.page.blocked = true;
    s.f.emit(tab, "Page.javascriptDialogOpening", dialog);
    await s.send(tab, "Page.handleJavaScriptDialog", { accept: false });
    s.page.blocked = false;
    expect(await settle(s.read(tab))).toMatchObject({ tabId: id(tab), url: "https://a.example/" });
  });

  it("没有弹窗：照常读（回归）", async () => {
    const s = setup();
    const tab = await s.open();
    expect(await settle(s.read(tab))).toMatchObject({ tabId: id(tab), truncated: false });
  });

  it("别的标签页上的弹窗不挡这一页的读取", async () => {
    const s = setup();
    const mine = await s.open();
    const other = await s.open();
    await s.send(other, "Page.getLayoutMetrics");
    s.f.emit(other, "Page.javascriptDialogOpening", dialog);
    expect(await settle(s.read(mine))).toMatchObject({ tabId: id(mine) });
  });
});
