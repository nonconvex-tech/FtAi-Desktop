import { describe, expect, test, vi } from "vitest";
import type { PermissionMode } from "@/types";

/**
 * Rust 宿主版会话服务的模型与权限：`selectModel`、`setPermissionMode` 各发一次宿主请求（已安排任务的后台投递不带 setup，
 * 靠它们先记下），参数同发送时 setup 的映射；宿主拒绝时照样失败，不空成功。宿主连接换成桩。
 */

const host = vi.hoisted(() => ({
  calls: [] as { method: string; params: unknown }[],
  refusal: undefined as Error | undefined,
}));

vi.mock("@/services/rust/rust-client", async (original) => ({
  ...(await original<object>()),
  rustRequest: async (method: string, params: unknown) => {
    host.calls.push({ method, params });
    if (host.refusal !== undefined) throw host.refusal;
    return null;
  },
}));

const { RustHostError } = await import("@/services/rust/rust-client");
const { sessionServiceRust: sessions } = await import("@/services/rust/session.service.rust");

function take(): { method: string; params: unknown }[] {
  return host.calls.splice(0);
}

describe("model and permission settings on the Rust host", () => {
  test("selectModel records the provider, model and the effort when one is chosen", async () => {
    await sessions.selectModel("s1", { providerName: "ftai", model: "deepseek/flash", reasoningEffort: "high" });
    await sessions.selectModel("s1", { providerName: "ftai", model: "deepseek/flash" });
    expect(take()).toEqual([
      { method: "session.selectModel", params: { sessionId: "s1", provider: "ftai", model: "deepseek/flash", reasoningEffort: "high" } },
      { method: "session.selectModel", params: { sessionId: "s1", provider: "ftai", model: "deepseek/flash" } },
    ]);
  });

  test("setPermissionMode maps each mode to the preset a send would use", async () => {
    const modes: PermissionMode[] = ["request", "autoReview", "full"];
    for (const mode of modes) await sessions.setPermissionMode("s1", mode);
    expect(take()).toEqual([
      { method: "session.setPermissionPreset", params: { sessionId: "s1", preset: "read-only" } },
      { method: "session.setPermissionPreset", params: { sessionId: "s1", preset: "guardian" } },
      { method: "session.setPermissionPreset", params: { sessionId: "s1", preset: "danger-full-access" } },
    ]);
  });

  test("a refusal from the host fails the call", async () => {
    host.refusal = new RustHostError("session/setting-rejected", "model deepseek/missing is not available");
    try {
      await expect(sessions.selectModel("s1", { providerName: "ftai", model: "deepseek/missing" })).rejects.toBe(host.refusal);
      await expect(sessions.setPermissionMode("s1", "autoReview")).rejects.toBe(host.refusal);
    } finally {
      host.refusal = undefined;
    }
    expect(take().map((call) => call.method)).toEqual(["session.selectModel", "session.setPermissionPreset"]);
  });
});
