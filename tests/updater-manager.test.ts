import { EventEmitter } from "node:events";
import { describe, expect, test, vi } from "vitest";
import type { AppUpdater, UpdateInfo } from "electron-updater";

vi.mock("electron", () => ({
  app: {
    getVersion: () => "0.16.0",
    isPackaged: true,
    relaunch: vi.fn(),
    exit: vi.fn(),
  },
}));

vi.mock("electron-updater", () => ({
  autoUpdater: new EventEmitter(),
}));

import { UpdaterManager } from "../apps/electron/main/updater/updater-manager";

function createFakeAutoUpdater() {
  const emitter = new EventEmitter();
  return Object.assign(emitter, {
    autoDownload: false,
    autoInstallOnAppQuit: false,
    logger: null,
    setFeedURL: vi.fn(),
    checkForUpdates: vi.fn(),
    downloadUpdate: vi.fn(),
    quitAndInstall: vi.fn(),
  }) as unknown as AppUpdater & EventEmitter;
}

function makeUpdateInfo(version: string): UpdateInfo {
  return {
    version,
    files: [{ url: `FtAi-${version}-arm64.zip`, sha512: "abc", size: 100 }],
    path: `FtAi-${version}-arm64.zip`,
    sha512: "abc",
    releaseDate: "2026-12-10T00:00:00.000Z",
  };
}

describe("UpdaterManager 已下载状态保护", () => {
  test("已下载同版本后再次触发检查更新（update-available 或网络异常）不会丢失 downloaded 状态", () => {
    const fakeAutoUpdater = createFakeAutoUpdater();
    const onStateChange = vi.fn();
    const manager = new UpdaterManager({
      getMainWindow: () => null,
      autoUpdater: fakeAutoUpdater,
      feedUrl: "https://example.invalid/releases",
      onStateChange,
      log: () => undefined,
    });

    const v1 = makeUpdateInfo("0.16.1");
    fakeAutoUpdater.emit("update-available", v1);
    expect(manager.getStatus().status).toBe("available");
    expect(manager.getDownloadedVersion()).toBeNull();

    fakeAutoUpdater.emit("update-downloaded", v1);
    expect(manager.getStatus().status).toBe("downloaded");
    expect(manager.getDownloadedVersion()).toBe("0.16.1");

    // 4 小时周期复查再次触发 checking-for-update -> update-available（同版本）
    fakeAutoUpdater.emit("checking-for-update");
    fakeAutoUpdater.emit("update-available", v1);
    expect(manager.getStatus().status).toBe("downloaded");
    expect(manager.getDownloadedVersion()).toBe("0.16.1");

    // 周期复查遇到网络错误也不应覆盖已下载就绪的包
    fakeAutoUpdater.emit("checking-for-update");
    fakeAutoUpdater.emit("error", new Error("network offline"));
    expect(manager.getStatus().status).toBe("downloaded");
    expect(manager.getDownloadedVersion()).toBe("0.16.1");

    // 服务端发布了更新版本时才切回 available 并清除旧的已下载版本
    const v2 = makeUpdateInfo("0.16.2");
    fakeAutoUpdater.emit("checking-for-update");
    fakeAutoUpdater.emit("update-available", v2);
    expect(manager.getStatus().status).toBe("available");
    expect(manager.getDownloadedVersion()).toBeNull();
  });
});
