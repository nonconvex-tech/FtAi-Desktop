import { describe, test, expect, beforeEach, afterEach, vi } from "vitest";
import { NetworkCostManager } from "../apps/electron/main/network-cost-manager";

vi.mock("node:child_process", () => ({
  execFile: vi.fn(),
}));

import { execFile } from "node:child_process";

describe("NetworkCostManager (计费网络与热点检测)", () => {
  let manager: NetworkCostManager;
  const originalPlatform = process.platform;

  beforeEach(() => {
    vi.clearAllMocks();
    manager = new NetworkCostManager({ cacheTtlMs: 100 });
  });

  afterEach(() => {
    Object.defineProperty(process, "platform", { value: originalPlatform });
  });

  test("macOS: 成功解析 NWPath 的 isExpensive=true 为按量计费网络", async () => {
    (execFile as any).mockImplementation((_cmd: string, _args: string[], _opts: any, callback: any) => {
      callback(null, { stdout: JSON.stringify({ isExpensive: true, isConstrained: false }) });
    });

    const res = await manager.detectMacOsCost();
    expect(res.isMetered).toBe(true);
    expect(res.isExpensive).toBe(true);
    expect(res.isConstrained).toBe(false);
    expect(res.source).toBe("macos-nwpath");
  });

  test("macOS: 成功解析 NWPath 的 isConstrained=true（低数据模式）为按量计费网络", async () => {
    (execFile as any).mockImplementation((_cmd: string, _args: string[], _opts: any, callback: any) => {
      callback(null, { stdout: JSON.stringify({ isExpensive: false, isConstrained: true }) });
    });

    const res = await manager.detectMacOsCost();
    expect(res.isMetered).toBe(true);
    expect(res.isExpensive).toBe(false);
    expect(res.isConstrained).toBe(true);
    expect(res.source).toBe("macos-nwpath");
  });

  test("macOS: swift 异常时优雅回退为不限制", async () => {
    (execFile as any).mockImplementation((_cmd: string, _args: string[], _opts: any, callback: any) => {
      callback(new Error("swift not found"));
    });

    const res = await manager.detectMacOsCost();
    expect(res.isMetered).toBe(false);
    expect(res.source).toBe("fallback");
  });

  test("Windows: 成功解析 INetworkCostManager / GetCost 返回的 isMetered=true", async () => {
    (execFile as any).mockImplementation((_cmd: string, _args: string[], _opts: any, callback: any) => {
      callback(null, { stdout: JSON.stringify({ isMetered: true, costType: 2, roaming: false }) });
    });

    const res = await manager.detectWindowsCost();
    expect(res.isMetered).toBe(true);
    expect(res.source).toBe("windows-costmanager");
  });

  test("Windows: powershell 异常时优雅回退为不限制", async () => {
    (execFile as any).mockImplementation((_cmd: string, _args: string[], _opts: any, callback: any) => {
      callback(new Error("powershell failed"));
    });

    const res = await manager.detectWindowsCost();
    expect(res.isMetered).toBe(false);
    expect(res.source).toBe("fallback");
  });

  test("Linux / 其他平台: getNetworkCostStatus 返回 unsupported 且不限制", async () => {
    Object.defineProperty(process, "platform", { value: "linux" });
    const res = await manager.getNetworkCostStatus();
    expect(res.isMetered).toBe(false);
    expect(res.source).toBe("unsupported");
    expect(execFile).not.toHaveBeenCalled();
  });

  test("防抖缓存：在 TTL 内重复调用不重复执行子进程", async () => {
    Object.defineProperty(process, "platform", { value: "darwin" });
    (execFile as any).mockImplementation((_cmd: string, _args: string[], _opts: any, callback: any) => {
      callback(null, { stdout: JSON.stringify({ isExpensive: false, isConstrained: false }) });
    });

    const res1 = await manager.getNetworkCostStatus();
    const res2 = await manager.getNetworkCostStatus();
    expect(res1).toBe(res2);
    expect(execFile).toHaveBeenCalledTimes(1);
  });
});
