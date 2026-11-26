import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const electronState = vi.hoisted(() => ({ userData: "" }));

vi.mock("electron", () => ({
  app: { getPath: vi.fn(() => electronState.userData) },
}));

import { FileBrowserDownloadHistoryStore } from "../apps/electron/main/browser/browser-download-history";

const ENTRY = {
  downloadId: "11111111-1111-4111-8111-111111111111",
  guestWebContentsId: 31,
  filename: "done.bin",
  origin: "https://example.com",
  mimeType: "application/octet-stream",
  receivedBytes: 20,
  totalBytes: 20,
  createdAtMs: 1_700_000_000_000,
  updatedAtMs: 1_700_000_001_000,
  completedAtMs: 1_700_000_001_000,
  status: "completed" as const,
  canResume: false,
  canCopyLink: true,
  errorCode: null,
  savePath: "/downloads/done.bin",
  sourceUrl: "https://example.com/done.bin?token=private",
};

describe("Browser 下载历史持久化", () => {
  beforeEach(() => {
    electronState.userData = fs.mkdtempSync(path.join(os.tmpdir(), "ftai-download-history-"));
  });

  afterEach(() => {
    fs.rmSync(electronState.userData, { recursive: true, force: true });
  });

  it("以主进程私有文件原子保存并恢复下载路径", () => {
    const store = new FileBrowserDownloadHistoryStore();
    store.save([ENTRY]);

    expect(store.load()).toEqual([ENTRY]);
    const historyPath = path.join(electronState.userData, "browser", "download-history.json");
    expect(fs.existsSync(historyPath)).toBe(true);
    if (process.platform !== "win32") {
      expect(fs.statSync(historyPath).mode & 0o777).toBe(0o600);
    }
  });

  it("损坏或夹带额外字段的历史文件失败关闭", () => {
    const browserDirectory = path.join(electronState.userData, "browser");
    fs.mkdirSync(browserDirectory, { recursive: true });
    fs.writeFileSync(
      path.join(browserDirectory, "download-history.json"),
      JSON.stringify({ version: 1, entries: [{ ...ENTRY, fullUrl: "https://example.com?token=x" }] }),
    );

    expect(new FileBrowserDownloadHistoryStore().load()).toEqual([]);
  });

  it("迁移尚未记录下载链接的 v1 历史", () => {
    const browserDirectory = path.join(electronState.userData, "browser");
    fs.mkdirSync(browserDirectory, { recursive: true });
    const { canCopyLink: _canCopyLink, sourceUrl: _sourceUrl, ...legacyEntry } = ENTRY;
    void _canCopyLink;
    void _sourceUrl;
    const historyPath = path.join(browserDirectory, "download-history.json");
    fs.writeFileSync(historyPath, JSON.stringify({ version: 1, entries: [legacyEntry] }));

    expect(new FileBrowserDownloadHistoryStore().load()).toEqual([{
      ...legacyEntry,
      canCopyLink: false,
      sourceUrl: null,
    }]);
    expect(JSON.parse(fs.readFileSync(historyPath, "utf8")).version).toBe(2);
  });
});
