import { describe, expect, it } from "vitest";
import { CHROME_TAB as FIXTURE_CHROME_TAB, call, chromeContext, idleBuiltin, json, run } from "./helpers/browser-tool-fixtures";

/**
 * Chrome 一侧的轮次收尾与中止：上下文里的 isControlCancelled / isTurnEnded 返回 true 时，Chrome 工具一律拒绝。
 */

// 必选成员由 ChromeToolContext 的类型与 pnpm typecheck 保证，下面两条锁行为。

describe("isControlCancelled / isTurnEnded 返回 true 时 Chrome 工具一律拒绝", () => {
  // ChromeToolContext 的必选成员 isTurnEnded()：这一轮已经发过 turn_end
  it("上下文里的 isTurnEnded 返回 true：Chrome 工具一律报 browser_turn_stopped，开页、读、动作、关页都不发", async () => {
    const chrome = chromeContext();
    (chrome.context as unknown as { isTurnEnded: () => boolean }).isTurnEnded = () => true;
    for (const [tool, args] of [
      ["browser_open", { url: "https://example.com/x", browser: "chrome" }],
      ["browser_read", { tabId: FIXTURE_CHROME_TAB }],
      ["browser_click", { tabId: FIXTURE_CHROME_TAB, ref: "e1" }],
      ["browser_screenshot", { tabId: FIXTURE_CHROME_TAB }],
      ["browser_close", { tabId: FIXTURE_CHROME_TAB }],
    ] as const) {
      expect(json(await run(call(tool, args), { builtin: idleBuiltin(), chrome: chrome.context })).code, tool).toBe("browser_turn_stopped");
    }
    expect(chrome.act).not.toHaveBeenCalled();
    expect(chrome.context.browser.openTab).not.toHaveBeenCalled();
    expect(chrome.context.browser.readTab).not.toHaveBeenCalled();
    expect(chrome.context.browser.closeTab).not.toHaveBeenCalled();
  });

  it("上下文里的 isControlCancelled 返回 true：Chrome 工具一律拒绝（browser_debugger_cancelled），开页、读、动作、关页都不发；列标签页照常", async () => {
    const chrome = chromeContext();
    (chrome.context as unknown as { isControlCancelled: () => boolean }).isControlCancelled = () => true;
    for (const [tool, args] of [
      ["browser_open", { url: "https://example.com/x", browser: "chrome" }],
      ["browser_read", { tabId: FIXTURE_CHROME_TAB }],
      ["browser_snapshot", { tabId: FIXTURE_CHROME_TAB }],
      ["browser_click", { tabId: FIXTURE_CHROME_TAB, ref: "e1" }],
      ["browser_screenshot", { tabId: FIXTURE_CHROME_TAB }],
      ["browser_drag", { tabId: FIXTURE_CHROME_TAB, fromX: 1, fromY: 2, toX: 3, toY: 4 }],
      ["browser_close", { tabId: FIXTURE_CHROME_TAB }],
    ] as const) {
      expect(json(await run(call(tool, args), { builtin: idleBuiltin(), chrome: chrome.context })).code, tool).toBe("browser_debugger_cancelled");
    }
    expect(chrome.act).not.toHaveBeenCalled();
    expect(chrome.context.browser.openTab).not.toHaveBeenCalled();
    expect(chrome.context.browser.readTab).not.toHaveBeenCalled();
    expect(chrome.context.browser.closeTab).not.toHaveBeenCalled();

    await run(call("browser_tabs", {}), { builtin: idleBuiltin(), chrome: chrome.context });
    expect(chrome.context.browser.groupList).toHaveBeenCalled();
  });
});
