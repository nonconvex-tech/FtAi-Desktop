import { describe, expect, it } from "vitest";
import {
  isElectronWebViewDisconnectError,
  shouldAutoCreateMissingGuest,
} from "@/lib/browser/browser-guest-lifecycle.ts";

describe("窗口获得焦点或标签激活时发现没有 webview：要不要自动新建", () => {
  it("停在「网页进程已停止」错误页：不新建，只等明确的重新加载", () => {
    // 复现场景：页面无响应被移除后，焦点回到宿主窗口触发校验，错误页一闪就被新页面盖掉
    expect(shouldAutoCreateMissingGuest({ recovering: false, failureCode: "renderer" })).toBe(false);
  });

  it("自动恢复进行中：不新建，恢复定时器自己会建", () => {
    expect(shouldAutoCreateMissingGuest({ recovering: true, failureCode: "renderer" })).toBe(false);
  });

  it("还没建过 Guest：照常新建", () => {
    expect(shouldAutoCreateMissingGuest({ recovering: false, failureCode: null })).toBe(true);
  });

  it("上次创建出错：照常新建，保持原有的重试行为", () => {
    expect(shouldAutoCreateMissingGuest({ recovering: false, failureCode: "setup" })).toBe(true);
  });

  it("网络加载失败的错误码不挡新建", () => {
    expect(shouldAutoCreateMissingGuest({ recovering: false, failureCode: -105 })).toBe(true);
  });
});

describe("isElectronWebViewDisconnectError", () => {
  it("命中 Electron 内部 WebViewElement.disconnectedCallback 的不可迭代异常", () => {
    const error = new TypeError("null is not iterable (cannot read property Symbol(Symbol.iterator))");
    error.stack = [
      "TypeError: null is not iterable (cannot read property Symbol(Symbol.iterator))",
      "    at WebViewElement.disconnectedCallback (node:electron/js2c/isolated_bundle:1:7012)",
    ].join("\n");
    expect(isElectronWebViewDisconnectError({ error })).toBe(true);
  });

  it("缺少 error 对象时可依据 message 与 Electron 内部文件名命中", () => {
    expect(isElectronWebViewDisconnectError({
      message: "Uncaught TypeError: value is not iterable",
      filename: "node:electron/js2c/isolated_bundle",
    })).toBe(true);
  });

  it("不吞掉应用代码自身抛出的不可迭代异常", () => {
    const error = new TypeError("null is not iterable (cannot read property Symbol(Symbol.iterator))");
    error.stack = [
      "TypeError: null is not iterable (cannot read property Symbol(Symbol.iterator))",
      "    at renderList (app://renderer/src/list.ts:12:5)",
    ].join("\n");
    expect(isElectronWebViewDisconnectError({
      error,
      filename: "app://renderer/src/list.ts",
    })).toBe(false);
  });

  it("不吞掉 Electron 内部的其他类型异常", () => {
    const error = new Error("unexpected disconnect failure");
    error.stack = "Error: unexpected disconnect failure\n    at WebViewElement.disconnectedCallback (node:electron/js2c/isolated_bundle:1:7012)";
    expect(isElectronWebViewDisconnectError({
      error,
      filename: "node:electron/js2c/isolated_bundle",
    })).toBe(false);
  });

  it("空输入不误命中", () => {
    expect(isElectronWebViewDisconnectError({})).toBe(false);
  });
});
