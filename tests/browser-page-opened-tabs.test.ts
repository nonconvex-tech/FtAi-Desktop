import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChromeAgentController } from "../apps/electron/main/browser/external/chrome-agent-controller";
import { createFakePage, PAGE_TAB } from "./helpers/fake-chrome-page";
import {
  call, chromeContext, firstText, idleBuiltin, run, unwrapBoundary,
} from "./helpers/browser-tool-fixtures";

/**
 * 网页自己开的新标签页。
 * 两边都不主动告诉模型：Chrome 动作结果不带 openedTabs，主进程不暂存待报新页；
 * 扩展把新页收进分组，新页照样出现在 browser_tabs。内置本来就不报。
 */

const conv = { conversationId: "session-1", title: "季度复盘" };
const target = { ...conv, tabId: PAGE_TAB };
const click = { kind: "click", ref: "e1", button: "left", clickCount: 1 };

async function settle<T>(promise: Promise<T>, maxMs = 40_000): Promise<T> {
  let outcome: { value: T } | undefined;
  void promise.then((value) => { outcome = { value }; }, (error) => { outcome = { value: error as T }; });
  let elapsed = 0;
  while (!outcome && elapsed <= maxMs) { await vi.advanceTimersByTimeAsync(25); elapsed += 25; }
  if (!outcome) throw new Error(`动作在 ${maxMs}ms 内没有结束（悬挂）`);
  return outcome.value;
}

function setup() {
  const page = createFakePage();
  const controller = new ChromeAgentController(page.channel as never);
  const act = async (fields: Record<string, unknown>, tab = target) => await settle(controller.act({ ...tab, ...fields } as never)) as any;
  const opened = (tabNumber: number, conversationId = conv.conversationId) =>
    page.emit({ kind: "opened", conversationId, tabId: `external:instance-a:${tabNumber}`, openerTabId: PAGE_TAB, url: `https://new${tabNumber}.example/` });
  return { page, controller, act, opened };
}

describe("Chrome 动作层：结果里不再带新标签页", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

  it("点击时页面打开了新标签页（收编通知在等待期内到达）：动作结果里没有 openedTabs", async () => {
    const s = setup(); await s.act({ kind: "snapshot" });
    s.page.state.onMouseReleased = () => s.opened(77);
    const result = await s.act(click);
    expect(result.ok).toBe(true);
    expect(result.data ?? {}).not.toHaveProperty("openedTabs");
    expect(JSON.stringify(result)).not.toContain("new77.example");
  });

  it("收编通知在动作返回之后才到：下一次动作（任意种类）的结果里也没有", async () => {
    const s = setup(); await s.act({ kind: "snapshot" });
    await s.act(click);
    s.opened(78);
    for (const next of [click, { kind: "snapshot" }, { kind: "scroll", deltaY: 100 }, { kind: "hover", ref: "e1" }]) {
      const result = await s.act(next);
      expect(result.ok).toBe(true);
      expect(result.data ?? {}).not.toHaveProperty("openedTabs");
    }
  });

  it("第一次动作之前就到达、一轮结束之后到达：都不进结果", async () => {
    const s = setup();
    s.opened(77);
    expect((await s.act({ kind: "snapshot" })).data ?? {}).not.toHaveProperty("openedTabs");
    s.controller.endTurn(conv.conversationId);
    s.opened(79);
    expect((await s.act({ kind: "snapshot" })).data ?? {}).not.toHaveProperty("openedTabs");
  });

  it("点击弹出对话框的同时开了新标签页：结果只带对话框（回归：对话框照旧随结果交回）", async () => {
    const s = setup(); await s.act({ kind: "snapshot" });
    s.page.state.onMouseReleased = () => {
      s.opened(77);
      s.page.emitEvent("Page.javascriptDialogOpening", { type: "confirm", message: "确定吗？", url: s.page.state.url });
    };
    const result = await s.act(click);
    expect(result).toMatchObject({ ok: true, data: { dialog: { type: "confirm", message: "确定吗？" } } });
    expect(result.data).not.toHaveProperty("openedTabs");
  });
});

describe("工具层", () => {
  it("页面自己开的新页已被扩展收进分组：browser_tabs 能看到它，标为 Chrome 的页", async () => {
    const chrome = chromeContext();
    chrome.group.push({ id: "external:instance-a:77", title: "新开的页", url: "https://popup.example/", handedOverOrigin: null });
    const response = await run(call("browser_tabs"), { builtin: idleBuiltin(), chrome: chrome.context });
    const body = JSON.parse(unwrapBoundary(firstText(response)) ?? "{}");
    expect(body.tabs).toContainEqual(expect.objectContaining({ id: "external:instance-a:77", browser: "chrome", handedOver: false }));
  });
});
