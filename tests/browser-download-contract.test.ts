import { describe, expect, it } from "vitest";
import {
  parseBrowserDownloadActionRequest,
  parseBrowserDownloadEvent,
  parseBrowserDownloadSnapshot,
} from "@shared/browser/browser-download";

const DOWNLOAD_ID = "3f0d2f3a-2e58-4b87-9f0e-0eac930b4a60";

function validSnapshot() {
  return {
    downloadId: DOWNLOAD_ID,
    guestWebContentsId: 7,
    filename: "report.csv",
    origin: "https://example.com",
    mimeType: "text/csv",
    receivedBytes: 128,
    totalBytes: 256,
    createdAtMs: 1_700_000_000_000,
    updatedAtMs: 1_700_000_000_000,
    completedAtMs: null,
    status: "downloading",
    canResume: false,
    canCopyLink: true,
    errorCode: null,
  };
}

describe("Browser 下载公共契约", () => {
  it("接受不包含本地路径的严格下载快照", () => {
    const snapshot = validSnapshot();
    expect(parseBrowserDownloadSnapshot(snapshot)).toEqual(snapshot);
    expect(parseBrowserDownloadEvent({ type: "snapshot", download: snapshot })).toEqual({
      type: "snapshot",
      download: snapshot,
    });
  });

  it("拒绝路径、非法来源、目录型文件名和未知状态", () => {
    const snapshot = validSnapshot();
    expect(parseBrowserDownloadSnapshot({ ...snapshot, savePath: "/private/report.csv" })).toBeNull();
    expect(parseBrowserDownloadSnapshot({ ...snapshot, filename: "../report.csv" })).toBeNull();
    expect(parseBrowserDownloadSnapshot({ ...snapshot, origin: "file:///tmp/report.csv" })).toBeNull();
    expect(parseBrowserDownloadSnapshot({ ...snapshot, status: "executing" })).toBeNull();
    expect(parseBrowserDownloadSnapshot({ ...snapshot, status: "completed" })).toBeNull();
    expect(parseBrowserDownloadSnapshot({
      ...snapshot,
      completedAtMs: snapshot.createdAtMs - 1,
    })).toBeNull();
  });

  it("下载操作只接受随机 ID 与已知动作", () => {
    expect(parseBrowserDownloadActionRequest({
      downloadId: DOWNLOAD_ID,
      action: "reveal",
    })).toEqual({ downloadId: DOWNLOAD_ID, action: "reveal" });
    expect(parseBrowserDownloadActionRequest({
      downloadId: DOWNLOAD_ID,
      action: "delete-file",
    })).toBeNull();
    expect(parseBrowserDownloadActionRequest({
      downloadId: DOWNLOAD_ID,
      action: "copy_link",
    })).toEqual({ downloadId: DOWNLOAD_ID, action: "copy_link" });
    expect(parseBrowserDownloadActionRequest({
      downloadId: "download-1",
      action: "cancel",
    })).toBeNull();
  });
});
