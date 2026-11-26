import { describe, expect, it } from "vitest";
import { shouldAutoCreateMissingGuest } from "@/lib/browser/browser-guest-lifecycle.ts";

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
