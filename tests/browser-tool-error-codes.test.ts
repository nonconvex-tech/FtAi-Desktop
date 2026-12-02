import { describe, expect, it } from "vitest";
import {
  CHROME_TAB,
  builtinContext, call, chromeContext, expectFailureShape, run,
} from "./helpers/browser-tool-fixtures";

describe("browser_invalid_params 的 details.field 指出是哪个参数（工具层校验）", () => {
  it.each([
    ["Chrome 元素编号", "browser_click", { tabId: CHROME_TAB, ref: "bad" }, "ref"],
    ["Chrome 鼠标按键", "browser_click", { tabId: CHROME_TAB, ref: "e1", button: "middle" }, "button"],
    ["Chrome 修饰键", "browser_press", { tabId: CHROME_TAB, key: "Enter", modifiers: ["hyper"] }, "modifiers"],
    ["Chrome 滚动量", "browser_scroll", { tabId: CHROME_TAB, deltaY: "x" }, "deltaY"],
    ["Chrome 等待条件", "browser_wait", { tabId: CHROME_TAB, until: "later" }, "until"],
    ["Chrome 弹窗动作", "browser_dialog", { tabId: CHROME_TAB, action: "maybe" }, "action"],
    ["Chrome 打开的网址", "browser_open", { url: "chrome://settings", browser: "chrome" }, "url"],
    ["内置打开的网址", "browser_open", { url: "javascript:alert(1)" }, "url"],
    ["选浏览器", "browser_open", { url: "https://example.com/", browser: "firefox" }, "browser"],
  ])("%s 不合法 → field = %s", async (_label, tool, args, field) => {
    const payload = expectFailureShape(await run(call(tool, args), { builtin: builtinContext(), chrome: chromeContext().context }));
    expect(payload.code).toBe("browser_invalid_params");
    expect(payload.details).toMatchObject({ field });
  });
});

