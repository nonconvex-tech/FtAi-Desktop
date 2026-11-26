import { describe, it, expect, vi, beforeEach } from "vitest";
import { appIpc } from "@shared/ipc/app";
import { invokeHandlerData } from "./helpers/ipc-main";

const { mockHandlers, quitMock } = vi.hoisted(() => ({
  mockHandlers: new Map<string, Function>(),
  quitMock: vi.fn(),
}));

vi.mock("electron", () => ({
  app: {
    quit: quitMock,
    getVersion: vi.fn(() => "0.0.0"),
    getPath: vi.fn(() => "/mock/user-data"),
  },
  ipcMain: {
    handle: vi.fn((channel: string, handler: Function) => {
      mockHandlers.set(channel, handler);
    }),
  },
}));

vi.mock("../apps/electron/main/device-id", () => ({
  getDeviceId: vi.fn(() => "test-device-id"),
}));

import { registerAppIpc } from "../apps/electron/main/ipc/app.ipc";

describe("应用退出链路", () => {
  beforeEach(() => {
    mockHandlers.clear();
    quitMock.mockClear();
    registerAppIpc();
  });

  it("app:quit 走 app.quit 真正退出，而不是关窗收进托盘", async () => {
    await invokeHandlerData(mockHandlers, appIpc.quit);

    expect(quitMock).toHaveBeenCalledTimes(1);
  });

  it("应用版本与设备标识按契约返回", async () => {
    expect(await invokeHandlerData(mockHandlers, appIpc.getVersion)).toBe("0.0.0");
    expect(await invokeHandlerData(mockHandlers, appIpc.getDeviceId)).toBe("test-device-id");
  });
});
