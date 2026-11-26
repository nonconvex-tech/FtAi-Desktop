import { beforeEach, describe, expect, it, vi } from "vitest";

const electronMocks = vi.hoisted(() => ({
  openPath: vi.fn(async () => ""),
  showItemInFolder: vi.fn(),
  clipboardWriteText: vi.fn(),
  showSaveDialogSync: vi.fn(() => "/downloads/report.csv"),
  fromWebContents: vi.fn(() => ({ id: 99 })),
  getPath: vi.fn(() => "/downloads"),
}));

vi.mock("electron", () => ({
  app: { getPath: electronMocks.getPath },
  shell: {
    openPath: electronMocks.openPath,
    showItemInFolder: electronMocks.showItemInFolder,
  },
  clipboard: { writeText: electronMocks.clipboardWriteText },
  dialog: { showSaveDialogSync: electronMocks.showSaveDialogSync },
  BrowserWindow: { fromWebContents: electronMocks.fromWebContents },
}));

import { BrowserDownloadManager } from "../apps/electron/main/browser/browser-download-manager";
import type { BrowserDownloadHistoryEntry } from "../apps/electron/main/browser/browser-download-history";

type DownloadState = "progressing" | "interrupted" | "completed" | "cancelled";

function createDownloadItem() {
  const handlers = new Map<string, (event: unknown, state: DownloadState) => void>();
  let receivedBytes = 0;
  let savePath = "";
  let paused = false;
  let resumable = false;
  const item = {
    getFilename: vi.fn(() => "report.csv"),
    getTotalBytes: vi.fn(() => 2048),
    getMimeType: vi.fn(() => "text/csv"),
    getURL: vi.fn(() => "https://example.com/report.csv?token=secret"),
    getReceivedBytes: vi.fn(() => receivedBytes),
    getSavePath: vi.fn(() => savePath),
    setSavePath: vi.fn(),
    isPaused: vi.fn(() => paused),
    canResume: vi.fn(() => resumable),
    pause: vi.fn(() => { paused = true; resumable = true; }),
    resume: vi.fn(() => { paused = false; }),
    cancel: vi.fn(),
    on: vi.fn((name: string, handler: (event: unknown, state: DownloadState) => void) => {
      handlers.set(name, handler);
    }),
    once: vi.fn((name: string, handler: (event: unknown, state: DownloadState) => void) => {
      handlers.set(name, handler);
    }),
  };
  return {
    item,
    emit(name: "updated" | "done", state: DownloadState) {
      handlers.get(name)?.({}, state);
    },
    setProgress(bytes: number, path: string) {
      receivedBytes = bytes;
      savePath = path;
    },
  };
}

function createHost(id = 11) {
  return {
    id,
    isDestroyed: vi.fn(() => false),
    send: vi.fn(),
  };
}

function createManager(initial: BrowserDownloadHistoryEntry[] = []) {
  const history = [...initial];
  const store = {
    load: vi.fn(() => [...history]),
    save: vi.fn((entries: readonly BrowserDownloadHistoryEntry[]) => {
      history.splice(0, history.length, ...entries);
    }),
  };
  return { manager: new BrowserDownloadManager(store), store, history };
}

describe("BrowserDownloadManager", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    electronMocks.showSaveDialogSync.mockReturnValue("/downloads/report.csv");
  });

  it("使用系统保存对话框确认路径，并只向 Renderer 发送脱敏进度", () => {
    const { manager, store } = createManager();
    const host = createHost();
    const guest = { id: 21 };
    const download = createDownloadItem();
    const event = { preventDefault: vi.fn() };
    manager.registerGuest(host as never, guest.id);

    manager.handleWillDownload(event as never, download.item as never, guest as never);

    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(electronMocks.showSaveDialogSync).toHaveBeenCalledWith(
      { id: 99 },
      {
        defaultPath: "/downloads/report.csv",
      },
    );
    expect(download.item.setSavePath).toHaveBeenCalledWith("/downloads/report.csv");
    const started = host.send.mock.calls.at(-1)?.[1];
    expect(started).toMatchObject({
      type: "snapshot",
      download: {
        guestWebContentsId: guest.id,
        filename: "report.csv",
        origin: "https://example.com",
        status: "downloading",
      },
    });
    expect(JSON.stringify(started)).not.toContain("/downloads/");
    expect(JSON.stringify(started)).not.toContain("token=secret");
    expect(store.save).toHaveBeenCalled();

    download.setProgress(1024, "/downloads/report.csv");
    download.emit("updated", "progressing");
    expect(host.send).toHaveBeenLastCalledWith(
      "ftai_browser_download_event",
      expect.objectContaining({
        download: expect.objectContaining({ receivedBytes: 1024, status: "downloading" }),
      }),
    );
  });

  it("支持暂停、继续、取消以及完成后的打开和定位", async () => {
    const { manager } = createManager();
    const host = createHost();
    const guest = { id: 22 };
    const download = createDownloadItem();
    manager.registerGuest(host as never, guest.id);
    manager.handleWillDownload({ preventDefault: vi.fn() } as never, download.item as never, guest as never);
    const downloadId = host.send.mock.calls[0]?.[1].download.downloadId as string;

    download.setProgress(512, "/downloads/report.csv");
    download.emit("updated", "progressing");
    expect(await manager.handleAction(host as never, { downloadId, action: "pause" })).toBe(true);
    expect(download.item.pause).toHaveBeenCalledOnce();
    expect(await manager.handleAction(host as never, { downloadId, action: "resume" })).toBe(true);
    expect(download.item.resume).toHaveBeenCalledOnce();

    download.setProgress(2048, "/downloads/report.csv");
    download.emit("done", "completed");
    expect(await manager.handleAction(host as never, { downloadId, action: "open" })).toBe(true);
    expect(electronMocks.openPath).toHaveBeenCalledWith("/downloads/report.csv");
    expect(await manager.handleAction(host as never, { downloadId, action: "reveal" })).toBe(true);
    expect(electronMocks.showItemInFolder).toHaveBeenCalledWith("/downloads/report.csv");
    expect(await manager.handleAction(host as never, { downloadId, action: "copy_filename" })).toBe(true);
    expect(electronMocks.clipboardWriteText).toHaveBeenCalledWith("report.csv");
    expect(await manager.handleAction(host as never, { downloadId, action: "dismiss" })).toBe(true);
  });

  it("用户确认替换已有文件后，将确认的原路径直接交给 DownloadItem", () => {
    const { manager } = createManager();
    const host = createHost();
    const guest = { id: 26 };
    const download = createDownloadItem();
    const event = { preventDefault: vi.fn() };
    electronMocks.showSaveDialogSync.mockReturnValueOnce("/downloads/existing.bin");
    manager.registerGuest(host as never, guest.id);

    manager.handleWillDownload(event as never, download.item as never, guest as never);

    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(download.item.setSavePath).toHaveBeenCalledWith("/downloads/existing.bin");
    expect(host.send).toHaveBeenLastCalledWith(
      "ftai_browser_download_event",
      expect.objectContaining({
        download: expect.objectContaining({ status: "downloading" }),
      }),
    );
  });

  it("包含账号信息的下载 URL 不进入历史或复制能力", async () => {
    const { manager, history } = createManager();
    const host = createHost();
    const guest = { id: 27 };
    const download = createDownloadItem();
    download.item.getURL.mockReturnValue("https://user:password@example.com/private.bin");
    manager.registerGuest(host as never, guest.id);

    manager.handleWillDownload(
      { preventDefault: vi.fn() } as never,
      download.item as never,
      guest as never,
    );

    const snapshot = host.send.mock.calls.at(-1)?.[1].download;
    expect(snapshot).toMatchObject({ canCopyLink: false, origin: "https://example.com" });
    expect(history[0]?.sourceUrl).toBeNull();
    expect(await manager.handleAction(host as never, {
      downloadId: snapshot.downloadId,
      action: "copy_link",
    })).toBe(false);
  });

  it("拒绝未知 Renderer、无宿主和超过上限的并发下载", async () => {
    const { manager } = createManager();
    const host = createHost();
    const guest = { id: 23 };
    const first = createDownloadItem();
    manager.registerGuest(host as never, guest.id);
    manager.handleWillDownload({ preventDefault: vi.fn() } as never, first.item as never, guest as never);
    const downloadId = host.send.mock.calls[0]?.[1].download.downloadId as string;

    expect(await manager.handleAction(createHost(99) as never, { downloadId, action: "cancel" })).toBe(false);

    manager.handleWillDownload({ preventDefault: vi.fn() } as never, createDownloadItem().item as never, guest as never);
    manager.handleWillDownload({ preventDefault: vi.fn() } as never, createDownloadItem().item as never, guest as never);
    const overflow = createDownloadItem();
    const overflowEvent = { preventDefault: vi.fn() };
    manager.handleWillDownload(overflowEvent as never, overflow.item as never, guest as never);
    expect(overflowEvent.preventDefault).toHaveBeenCalledOnce();

    const orphanEvent = { preventDefault: vi.fn() };
    manager.handleWillDownload(orphanEvent as never, createDownloadItem().item as never, { id: 404 } as never);
    expect(orphanEvent.preventDefault).toHaveBeenCalledOnce();
  });

  it("Guest 销毁时取消尚未完成的下载", () => {
    const { manager } = createManager();
    const host = createHost();
    const guest = { id: 24 };
    const download = createDownloadItem();
    manager.registerGuest(host as never, guest.id);
    manager.handleWillDownload({ preventDefault: vi.fn() } as never, download.item as never, guest as never);

    manager.unregisterGuest(guest.id);
    expect(download.item.cancel).toHaveBeenCalledOnce();
  });

  it("用户取消系统保存对话框后进入可移除的已取消状态", async () => {
    const { manager } = createManager();
    const host = createHost();
    const guest = { id: 25 };
    const download = createDownloadItem();
    electronMocks.showSaveDialogSync.mockReturnValueOnce("");
    const event = { preventDefault: vi.fn() };
    manager.registerGuest(host as never, guest.id);
    manager.handleWillDownload(event as never, download.item as never, guest as never);
    const downloadId = host.send.mock.calls[0]?.[1].download.downloadId as string;

    expect(host.send).toHaveBeenLastCalledWith(
      "ftai_browser_download_event",
      expect.objectContaining({
        download: expect.objectContaining({ status: "cancelled", errorCode: null }),
      }),
    );
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(await manager.handleAction(host as never, { downloadId, action: "dismiss" })).toBe(true);
  });

  it("跨重启恢复完成历史，并把未完成记录收敛为不可续传的中断状态", async () => {
    const completedId = "11111111-1111-4111-8111-111111111111";
    const activeId = "22222222-2222-4222-8222-222222222222";
    const { manager, store } = createManager([
      {
        downloadId: completedId,
        guestWebContentsId: 31,
        filename: "done.bin",
        origin: "https://example.com",
        mimeType: "application/octet-stream",
        receivedBytes: 20,
        totalBytes: 20,
        createdAtMs: 1_700_000_000_000,
        updatedAtMs: 1_700_000_001_000,
        completedAtMs: 1_700_000_001_000,
        status: "completed",
        canResume: false,
        canCopyLink: true,
        errorCode: null,
        savePath: "/downloads/done.bin",
        sourceUrl: "https://example.com/done.bin?token=private",
      },
      {
        downloadId: activeId,
        guestWebContentsId: 32,
        filename: "active.bin",
        origin: "https://example.com",
        mimeType: null,
        receivedBytes: 10,
        totalBytes: 100,
        createdAtMs: 1_700_000_002_000,
        updatedAtMs: 1_700_000_002_000,
        completedAtMs: null,
        status: "downloading",
        canResume: false,
        canCopyLink: true,
        errorCode: null,
        savePath: "/downloads/active.bin",
        sourceUrl: "https://example.com/active.bin",
      },
    ]);
    const host = createHost();
    manager.registerHost(host as never);

    expect(manager.getHistory(host as never)).toEqual([
      expect.objectContaining({
        downloadId: activeId,
        status: "failed",
        canResume: false,
        errorCode: "browser_download_interrupted",
      }),
      expect.objectContaining({ downloadId: completedId, status: "completed" }),
    ]);
    expect(store.save).toHaveBeenCalled();
    expect(await manager.handleAction(host as never, { downloadId: completedId, action: "open" })).toBe(true);
    expect(electronMocks.openPath).toHaveBeenCalledWith("/downloads/done.bin");
    expect(await manager.handleAction(host as never, { downloadId: completedId, action: "copy_link" })).toBe(true);
    expect(electronMocks.clipboardWriteText).toHaveBeenCalledWith(
      "https://example.com/done.bin?token=private",
    );
  });
});
