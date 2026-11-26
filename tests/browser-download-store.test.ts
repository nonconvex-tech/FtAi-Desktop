import { createBrowserSettings } from "@/stores/react/browser-settings";
import { browserGuestService } from "@/services/browser-guest.service";
import { browserSettingsFixture } from "./helpers/react-browser-settings";
let current: ReturnType<typeof createBrowserSettings> | undefined;
const model = () => current ??= createBrowserSettings({ ...browserSettingsFixture().settings, guest: browserGuestService });
import { beforeEach, describe, expect, it, vi } from "vitest";
import { browserGuestIpc } from "@shared/ipc/browser-guest";

const HISTORY_ITEM = {
  downloadId: "11111111-1111-4111-8111-111111111111",
  guestWebContentsId: 31,
  filename: "history.bin",
  origin: "https://example.com",
  mimeType: null,
  receivedBytes: 20,
  totalBytes: 20,
  createdAtMs: 1_700_000_000_000,
  updatedAtMs: 1_700_000_001_000,
  completedAtMs: 1_700_000_001_000,
  status: "completed",
  canResume: false,
  canCopyLink: true,
  errorCode: null,
};

describe("Browser 下载全局 Store", () => {
  let downloadEvent: ((value: unknown) => void) | undefined;
  const invoke = vi.fn();

  beforeEach(() => {
    current?.dispose(); current = undefined;
    downloadEvent = undefined;
    invoke.mockReset();
    // 桩的是 preload 桥：主进程 handler 总是回 Result 信封
    invoke.mockImplementation(async (channel: string, payload?: { action?: string }) => {
      if (channel === browserGuestIpc.downloadHistory.channel) return { ok: true, data: [HISTORY_ITEM] };
      if (channel === browserGuestIpc.downloadAction.channel) return { ok: true, data: payload?.action === "dismiss" };
      return { ok: true, data: null };
    });
    vi.stubGlobal("window", {
      electronAPI: {
        invoke,
        on: vi.fn((channel: string, listener: (value: unknown) => void) => {
          if (channel === browserGuestIpc.downloadEvent.channel) downloadEvent = listener;
          return () => undefined;
        }),
      },
    });
  });

  it("加载持久历史，并让所有标签实例共享实时下载记录", async () => {
    const firstTab = model();
    await firstTab.connect();
    expect(firstTab.store.getState().downloads).toEqual([HISTORY_ITEM]);

    downloadEvent?.({
      type: "snapshot",
      download: {
        ...HISTORY_ITEM,
        downloadId: "22222222-2222-4222-8222-222222222222",
        guestWebContentsId: 32,
        filename: "new.bin",
        createdAtMs: 1_700_000_002_000,
        updatedAtMs: 1_700_000_002_000,
        completedAtMs: null,
        status: "downloading",
        receivedBytes: 1,
        totalBytes: 10,
      },
    });

    const secondTab = model();
    expect(secondTab).toBe(firstTab);
    expect(secondTab.store.getState().downloads.map((download) => download.filename)).toEqual([
      "new.bin",
      "history.bin",
    ]);
    expect(secondTab.store.getState().unseen).toBe(true);

    expect(await secondTab.downloadAction(HISTORY_ITEM.downloadId, "dismiss")).toBe(true);
    expect(firstTab.store.getState().downloads.some((download) => download.downloadId === HISTORY_ITEM.downloadId)).toBe(false);
  });
});
