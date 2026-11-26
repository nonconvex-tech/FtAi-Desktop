import { describe, it, expect, vi, beforeEach } from "vitest";
import { persistenceServiceElectron } from "@/services/impl/persistence.service.electron";

describe("Services IPC 与统一基座 (Electron 架构)", () => {
  let mockIpcInvoke: ReturnType<typeof vi.fn>;
  let mockIpcOn: ReturnType<typeof vi.fn>;
  let unlistenFn: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    mockIpcInvoke = vi.fn();
    unlistenFn = vi.fn();
    mockIpcOn = vi.fn().mockReturnValue(unlistenFn);

    (globalThis as any).window = {
      electronAPI: {
        invoke: mockIpcInvoke,
        on: mockIpcOn,
      },
    };
  });

  describe("持久化服务 (Persistence)", () => {
    it("persistenceServiceElectron.get / set 正常读写", async () => {
      mockIpcInvoke.mockResolvedValueOnce({ ok: true, data: "dark" });
      const theme = await persistenceServiceElectron.get("theme", "light");
      expect(theme).toBe("dark");

      mockIpcInvoke.mockResolvedValueOnce({ ok: true, data: true });
      await persistenceServiceElectron.set("theme", "dark");
      expect(mockIpcInvoke).toHaveBeenCalledWith("ftai_preference_set", { key: "theme", value: "dark" });
    });
  });
});
