import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  shell,
  type DownloadItem,
  type Event,
  type WebContents,
} from "electron";
import {
  parseBrowserDownloadActionRequest,
  type BrowserDownloadActionRequest,
  type BrowserDownloadErrorCode,
  type BrowserDownloadEvent,
  type BrowserDownloadSnapshot,
  type BrowserDownloadStatus,
} from "@shared/browser/browser-download";
import {
  FileBrowserDownloadHistoryStore,
  type BrowserDownloadHistoryEntry,
  type BrowserDownloadHistoryStore,
} from "./browser-download-history.js";
import { browserGuestIpc } from "@shared/ipc/browser-guest";
import { emit } from "../ipc/handle.js";

const MAX_ACTIVE_DOWNLOADS = 3;
const MAX_RETAINED_DOWNLOADS = 100;

interface BrowserDownloadRecord {
  downloadId: string;
  guestWebContentsId: number;
  host: WebContents | null;
  item: DownloadItem | null;
  filename: string;
  origin: string | null;
  mimeType: string | null;
  receivedBytes: number;
  totalBytes: number | null;
  completedAtMs: number | null;
  updatedAtMs: number;
  status: BrowserDownloadStatus;
  canResume: boolean;
  errorCode: BrowserDownloadErrorCode | null;
  sourceUrl: string | null;
  savePath: string;
  createdAtMs: number;
}

function safeInteger(value: number, fallback = 0): number {
  return Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

function safeItemValue<T>(read: () => T, fallback: T): T {
  try {
    return read();
  } catch {
    return fallback;
  }
}

function safeFilename(item: DownloadItem): string {
  const raw = safeItemValue(() => item.getFilename(), "download") || "download";
  const basename = path.posix.basename(raw.replace(/\\/g, "/"));
  const normalized = basename
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .slice(0, 255)
    .trim();
  return normalized && normalized !== "." && normalized !== ".." ? normalized : "download";
}

function safeSource(item: DownloadItem): { origin: string | null; sourceUrl: string | null } {
  try {
    const url = new URL(item.getURL());
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return { origin: null, sourceUrl: null };
    }
    return {
      origin: url.origin,
      sourceUrl: !url.username && !url.password && url.href.length <= 8192 ? url.href : null,
    };
  } catch {
    return { origin: null, sourceUrl: null };
  }
}

function isTerminalStatus(status: BrowserDownloadStatus): boolean {
  return status === "completed" || status === "cancelled" || status === "failed";
}

/** 仅正在等待保存路径或实际传输中的下载占用并发槽位，中断或暂停状态不永久死占名额。 */
function isRunningStatus(status: BrowserDownloadStatus): boolean {
  return status === "awaiting_destination" || status === "downloading";
}

/**
 * Browser 下载完全由主进程持有 DownloadItem 和落盘路径。
 * Renderer 只接收无路径快照并按随机 ID 发动作，避免网页来源或 Renderer 获得任意文件系统能力。
 */
export class BrowserDownloadManager {
  private readonly hostByGuestId = new Map<number, WebContents>();
  private readonly knownHostIds = new Set<number>();
  private readonly downloads = new Map<string, BrowserDownloadRecord>();
  private readonly historyStore: BrowserDownloadHistoryStore;
  private historyLoaded = false;

  constructor(historyStore: BrowserDownloadHistoryStore = new FileBrowserDownloadHistoryStore()) {
    this.historyStore = historyStore;
  }

  registerHost(host: WebContents): void {
    if (this.knownHostIds.has(host.id)) return;
    this.knownHostIds.add(host.id);
    // 宿主窗口关闭时统一取消其未结束的活跃下载，避免主进程在无界面承载下静默继续落盘。
    host.once("destroyed", () => {
      this.unregisterHost(host.id);
    });
  }

  unregisterHost(hostId: number): void {
    this.knownHostIds.delete(hostId);
    for (const [guestId, host] of this.hostByGuestId) {
      if (host.id === hostId) this.hostByGuestId.delete(guestId);
    }
    for (const download of this.downloads.values()) {
      if (download.host?.id !== hostId || isTerminalStatus(download.status)) {
        continue;
      }
      try {
        download.item?.cancel();
      } catch {
        const completedAtMs = Date.now();
        download.status = "cancelled";
        download.canResume = false;
        download.errorCode = null;
        download.item = null;
        download.completedAtMs = completedAtMs;
        download.updatedAtMs = completedAtMs;
        this.sendSnapshot(download);
        this.persistHistory();
      }
    }
  }

  registerGuest(host: WebContents, guestWebContentsId: number): void {
    this.registerHost(host);
    this.hostByGuestId.set(guestWebContentsId, host);
  }

  unregisterGuest(guestWebContentsId: number): void {
    // 下载归属宿主窗口的全局下载管理器而非单个标签：自动关闭纯下载空标签或用户关闭来源标签时，
    // 进行中的下载继续完成，只在宿主窗口销毁时由 unregisterHost 统一取消。
    this.hostByGuestId.delete(guestWebContentsId);
  }

  /** 返回成功进入下载态的 downloadId；被拦截、取消或失败时返回 null。 */
  handleWillDownload(event: Event, item: DownloadItem, guest: WebContents): string | null {
    this.ensureHistoryLoaded();
    const host = this.hostByGuestId.get(guest.id);
    if (!host || host.isDestroyed()) {
      event.preventDefault();
      console.warn("[BrowserDownload] 已阻止无宿主下载", { guestId: guest.id });
      return null;
    }

    const active = [...this.downloads.values()].filter((download) => (
      download.host?.id === host.id && download.item !== null && isRunningStatus(download.status)
    ));
    if (active.length >= MAX_ACTIVE_DOWNLOADS) {
      event.preventDefault();
      console.warn("[BrowserDownload] 已阻止并发下载请求", {
        guestId: guest.id,
        activeCount: active.length,
      });
      return null;
    }

    const filename = safeFilename(item);
    const total = safeItemValue(() => item.getTotalBytes(), 0);
    const mimeType = safeItemValue(() => item.getMimeType(), "")
      .replace(/[\u0000-\u001f\u007f]/g, "")
      .slice(0, 255)
      .trim() || null;
    const source = safeSource(item);
    const now = Date.now();
    const download: BrowserDownloadRecord = {
      downloadId: randomUUID(),
      guestWebContentsId: guest.id,
      host,
      item,
      filename,
      origin: source.origin,
      mimeType,
      receivedBytes: 0,
      totalBytes: total > 0 && Number.isSafeInteger(total) ? total : null,
      completedAtMs: null,
      updatedAtMs: now,
      status: "awaiting_destination",
      canResume: false,
      errorCode: null,
      sourceUrl: source.sourceUrl,
      savePath: "",
      createdAtMs: now,
    };
    this.downloads.set(download.downloadId, download);

    try {
      // setSavePath 只能在 will-download 回调内调用，因此同步完成系统路径选择。
      // 系统先确认覆盖已有文件，随后 Chromium 按用户确认的同一路径直接替换。
      const saveDialogOptions: Electron.SaveDialogSyncOptions = {
        defaultPath: path.join(app.getPath("downloads"), filename),
        ...(process.platform === "linux"
          ? { properties: ["showOverwriteConfirmation"] }
          : {}),
      };
      const ownerWindow = BrowserWindow.fromWebContents(host);
      const selectedPath = ownerWindow
        ? dialog.showSaveDialogSync(ownerWindow, saveDialogOptions)
        : dialog.showSaveDialogSync(saveDialogOptions);
      if (!selectedPath) {
        event.preventDefault();
        download.item = null;
        download.status = "cancelled";
        download.completedAtMs = Date.now();
        download.updatedAtMs = download.completedAtMs;
        this.sendSnapshot(download);
        this.pruneTerminalDownloads();
        this.persistHistory();
        return null;
      }
      item.setSavePath(selectedPath);
      download.savePath = selectedPath;
      download.status = "downloading";
      download.updatedAtMs = Date.now();
    } catch (error) {
      event.preventDefault();
      download.status = "failed";
      download.item = null;
      download.errorCode = "browser_download_failed";
      download.completedAtMs = Date.now();
      download.updatedAtMs = download.completedAtMs;
      console.error("[BrowserDownload] 无法确认下载保存路径", {
        downloadId: download.downloadId,
        guestId: guest.id,
        errorName: error instanceof Error ? error.name : "unknown",
      });
      this.sendSnapshot(download);
      this.pruneTerminalDownloads();
      this.persistHistory();
      return null;
    }

    item.on("updated", (_updatedEvent, state) => {
      download.receivedBytes = safeInteger(safeItemValue(() => item.getReceivedBytes(), 0));
      download.savePath = safeItemValue(() => item.getSavePath(), "");
      download.canResume = safeItemValue(() => item.canResume(), false);
      download.errorCode = state === "interrupted" ? "browser_download_interrupted" : null;
      download.status = state === "interrupted"
        ? "interrupted"
        : safeItemValue(() => item.isPaused(), false)
          ? "paused"
          : "downloading";
      download.updatedAtMs = Date.now();
      this.sendSnapshot(download);
    });

    item.once("done", (_doneEvent, state) => {
      download.receivedBytes = safeInteger(safeItemValue(() => item.getReceivedBytes(), 0));
      download.savePath = safeItemValue(() => item.getSavePath(), "");
      download.canResume = false;
      download.status = state === "completed"
        ? "completed"
        : state === "cancelled"
          ? "cancelled"
          : "failed";
      download.completedAtMs = Date.now();
      download.updatedAtMs = download.completedAtMs;
      download.errorCode = state === "interrupted" ? "browser_download_interrupted" : null;
      if (download.status === "failed" && !download.errorCode) {
        download.errorCode = "browser_download_failed";
      }
      console.info("[BrowserDownload] 下载结束", {
        downloadId: download.downloadId,
        guestId: guest.id,
        origin: download.origin,
        status: download.status,
        receivedBytes: download.receivedBytes,
      });
      this.sendSnapshot(download);
      this.pruneTerminalDownloads();
      this.persistHistory();
    });

    console.info("[BrowserDownload] 用户已确认保存位置", {
      downloadId: download.downloadId,
      guestId: guest.id,
      origin: download.origin,
      totalBytes: download.totalBytes,
    });
    this.sendSnapshot(download);
    this.persistHistory();
    return download.downloadId;
  }

  async handleAction(sender: WebContents, value: unknown): Promise<boolean> {
    this.ensureHistoryLoaded();
    const request = parseBrowserDownloadActionRequest(value);
    if (!request) return false;
    const download = this.downloads.get(request.downloadId);
    if (!download || !this.knownHostIds.has(sender.id) || sender.isDestroyed()) return false;

    return await this.applyAction(download, request);
  }

  getHistory(sender: WebContents): BrowserDownloadSnapshot[] {
    if (!this.knownHostIds.has(sender.id) || sender.isDestroyed()) return [];
    this.ensureHistoryLoaded();
    return [...this.downloads.values()]
      .sort((left, right) => right.createdAtMs - left.createdAtMs)
      .map((download) => this.snapshot(download));
  }

  private async applyAction(
    download: BrowserDownloadRecord,
    request: BrowserDownloadActionRequest,
  ): Promise<boolean> {
    try {
      if (request.action === "pause") {
        if (download.status !== "downloading" || !download.item) return false;
        download.item.pause();
        download.status = "paused";
        download.canResume = true;
        download.updatedAtMs = Date.now();
        this.sendSnapshot(download);
        return true;
      }
      if (request.action === "resume") {
        const canResumeInterrupted = download.status === "interrupted"
          && download.item !== null
          && safeItemValue(() => download.item!.canResume(), false);
        if (!download.item || (download.status !== "paused" && !canResumeInterrupted)) return false;
        download.item.resume();
        download.status = "downloading";
        download.errorCode = null;
        download.updatedAtMs = Date.now();
        this.sendSnapshot(download);
        return true;
      }
      if (request.action === "cancel") {
        if (isTerminalStatus(download.status) || !download.item) return false;
        download.item.cancel();
        return true;
      }
      if (request.action === "open") {
        if (download.status !== "completed" || !download.savePath) return false;
        return (await shell.openPath(download.savePath)) === "";
      }
      if (request.action === "reveal") {
        if (download.status !== "completed" || !download.savePath) return false;
        shell.showItemInFolder(download.savePath);
        return true;
      }
      if (request.action === "copy_link") {
        if (!download.sourceUrl) return false;
        clipboard.writeText(download.sourceUrl);
        return true;
      }
      if (request.action === "copy_filename") {
        clipboard.writeText(download.filename);
        return true;
      }
      if (request.action === "dismiss") {
        if (!isTerminalStatus(download.status)) return false;
        this.downloads.delete(download.downloadId);
        this.persistHistory();
        return true;
      }
    } catch (error) {
      console.warn("[BrowserDownload] 下载操作失败", {
        downloadId: download.downloadId,
        action: request.action,
        errorName: error instanceof Error ? error.name : "unknown",
      });
    }
    return false;
  }

  private sendSnapshot(download: BrowserDownloadRecord): void {
    if (!download.host || download.host.isDestroyed()) return;
    const payload: BrowserDownloadEvent = { type: "snapshot", download: this.snapshot(download) };
    emit(download.host, browserGuestIpc.downloadEvent, payload);
  }

  private snapshot(download: BrowserDownloadRecord): BrowserDownloadSnapshot {
    return {
      downloadId: download.downloadId,
      guestWebContentsId: download.guestWebContentsId,
      filename: download.filename,
      origin: download.origin,
      mimeType: download.mimeType,
      receivedBytes: download.receivedBytes,
      totalBytes: download.totalBytes,
      createdAtMs: download.createdAtMs,
      updatedAtMs: download.updatedAtMs,
      completedAtMs: download.completedAtMs,
      status: download.status,
      canResume: download.canResume,
      canCopyLink: Boolean(download.sourceUrl),
      errorCode: download.errorCode,
    };
  }

  private pruneTerminalDownloads(): void {
    if (this.downloads.size <= MAX_RETAINED_DOWNLOADS) return;
    const terminal = [...this.downloads.values()]
      .filter((download) => isTerminalStatus(download.status))
      .sort((left, right) => left.createdAtMs - right.createdAtMs);
    for (const download of terminal) {
      if (this.downloads.size <= MAX_RETAINED_DOWNLOADS) break;
      this.downloads.delete(download.downloadId);
    }
  }

  private ensureHistoryLoaded(): void {
    if (this.historyLoaded) return;
    this.historyLoaded = true;
    let changed = false;
    for (const entry of this.historyStore.load()) {
      const wasActive = !isTerminalStatus(entry.status);
      const restoredAtMs = Date.now();
      const restored: BrowserDownloadRecord = {
        ...entry,
        host: null,
        item: null,
        status: wasActive ? "failed" : entry.status,
        canResume: false,
        errorCode: wasActive ? "browser_download_interrupted" : entry.errorCode,
        completedAtMs: wasActive ? entry.completedAtMs ?? restoredAtMs : entry.completedAtMs,
        updatedAtMs: wasActive ? restoredAtMs : entry.updatedAtMs,
      };
      if (wasActive) changed = true;
      this.downloads.set(restored.downloadId, restored);
    }
    this.pruneTerminalDownloads();
    if (changed) this.persistHistory();
  }

  private historyEntries(): BrowserDownloadHistoryEntry[] {
    return [...this.downloads.values()]
      .sort((left, right) => right.createdAtMs - left.createdAtMs)
      .slice(0, MAX_RETAINED_DOWNLOADS)
      .map((download) => ({
        ...this.snapshot(download),
        savePath: download.savePath,
        sourceUrl: download.sourceUrl,
      }));
  }

  private persistHistory(): void {
    this.historyStore.save(this.historyEntries());
  }
}
