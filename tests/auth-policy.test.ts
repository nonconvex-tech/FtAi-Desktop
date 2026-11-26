import { describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  app: {
    getVersion: () => "1.0.0",
    quit: vi.fn(),
    relaunch: vi.fn(),
  },
  ipcMain: {
    handle: vi.fn(),
  },
}));

import { resolveAllowSkipLogin } from "../apps/electron/main/ipc/app.ipc";

describe("resolveAllowSkipLogin (登录门禁跳过策略)", () => {
  it("未设置环境变量时沿用构建期默认值", () => {
    expect(resolveAllowSkipLogin(true, {})).toBe(true);
    expect(resolveAllowSkipLogin(false, {})).toBe(false);
    expect(resolveAllowSkipLogin(false, { FTAI_ALLOW_SKIP_LOGIN: "   " })).toBe(false);
  });

  it("环境变量 1 / true 强制允许跳过登录（覆盖默认关闭策略）", () => {
    expect(resolveAllowSkipLogin(false, { FTAI_ALLOW_SKIP_LOGIN: "1" })).toBe(true);
    expect(resolveAllowSkipLogin(false, { FTAI_ALLOW_SKIP_LOGIN: "true" })).toBe(true);
    expect(resolveAllowSkipLogin(false, { FTAI_ALLOW_SKIP_LOGIN: " TRUE " })).toBe(true);
  });

  it("环境变量 0 / false 强制禁止跳过登录（覆盖默认允许策略）", () => {
    expect(resolveAllowSkipLogin(true, { FTAI_ALLOW_SKIP_LOGIN: "0" })).toBe(false);
    expect(resolveAllowSkipLogin(true, { FTAI_ALLOW_SKIP_LOGIN: "false" })).toBe(false);
    expect(resolveAllowSkipLogin(true, { FTAI_ALLOW_SKIP_LOGIN: " FALSE " })).toBe(false);
  });
});
