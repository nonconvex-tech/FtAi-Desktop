import { afterEach, expect, it, vi } from "vitest";
import {
  createBrowserSettings,
  createChromeSettings,
  createBrowserData,
} from "@/stores/react/browser-settings";
import { browserSettingsFixture } from "./helpers/react-browser-settings";
import { deferred } from "./helpers/react-application";
vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
afterEach(() => vi.restoreAllMocks());
const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};
it("水合、顺序写入与失败恢复共用原偏好键，失败不改变生效值", async () => {
  const f = browserSettingsFixture(),
    stored = deferred<unknown>();
  vi.mocked(f.settings.persistence.get).mockImplementationOnce(
    () => stored.promise,
  );
  const model = createBrowserSettings(f.settings),
    loading = model.connect(),
    save = model.setEngine("google");
  expect(f.settings.persistence.set).not.toHaveBeenCalled();
  stored.resolve("baidu");
  await loading;
  await save;
  expect(model.store.getState().engine).toBe("google");
  expect(f.settings.persistence.set).toHaveBeenCalledWith(
    "browser:search-engine",
    "google",
  );
  vi.mocked(f.settings.persistence.set).mockRejectedValueOnce(
    new Error("disk"),
  );
  await expect(model.setOnline(true)).rejects.toThrow("disk");
  expect(model.store.getState().online).toBe(false);
  await model.setOnline(false);
  expect(f.guest.clearSuggestions).toHaveBeenCalledOnce();
  model.dispose();
  expect(f.downloads.handlers.size).toBe(0);
});
const download = (receivedBytes = 10, updatedAtMs = 2) => ({
  downloadId: "11111111-1111-4111-8111-111111111111",
  guestWebContentsId: 1,
  filename: "proof.txt",
  origin: "http://localhost:9375",
  mimeType: "text/plain",
  receivedBytes,
  totalBytes: 100,
  createdAtMs: 1,
  updatedAtMs,
  completedAtMs: null,
  status: "downloading",
  canResume: false,
  canCopyLink: true,
  errorCode: null,
});
it("下载事件先于历史订阅，迟到快照和畸形数据不倒退进度，关闭后撤监听", async () => {
  const f = browserSettingsFixture(),
    history = deferred<never[]>();
  f.guest.getDownloadHistory.mockReturnValue(history.promise);
  const model = createBrowserSettings(f.settings),
    loading = model.connect();
  f.downloads.emit({ type: "snapshot", download: download(80, 4) });
  f.downloads.emit({
    type: "snapshot",
    download: { ...download(), filename: "../secret" },
  });
  history.resolve([download(10, 2)] as never[]);
  await loading;
  expect(model.store.getState().downloads).toHaveLength(1);
  expect(model.store.getState().downloads[0].receivedBytes).toBe(80);
  expect(model.store.getState().unseen).toBe(true);
  model.dialog(true);
  expect(model.store.getState().unseen).toBe(false);
  model.dispose();
  f.downloads.emit({ type: "snapshot", download: download() });
  expect(model.store.getState().downloads).toEqual([]);
});
it("下载动作同步占用，失败保持记录，成功移除只影响指定项", async () => {
  const f = browserSettingsFixture(),
    model = createBrowserSettings(f.settings);
  await model.connect();
  f.downloads.emit({ type: "snapshot", download: download() });
  const wait = deferred<boolean>();
  f.guest.performDownloadAction.mockReturnValueOnce(wait.promise);
  const first = model.downloadAction(download().downloadId, "dismiss");
  expect(await model.downloadAction(download().downloadId, "dismiss")).toBe(
    false,
  );
  wait.resolve(false);
  expect(await first).toBe(false);
  expect(model.store.getState().downloads).toHaveLength(1);
  expect(await model.downloadAction(download().downloadId, "dismiss")).toBe(
    true,
  );
  expect(model.store.getState().downloads).toHaveLength(0);
  model.dispose();
});
it("Chrome 推送优先于快照，晚到订阅在离页后立即释放且不挂聚焦监听", async () => {
  const f = browserSettingsFixture(),
    snapshot = deferred<any>(),
    release = vi.fn();
  f.chrome.status.mockReturnValueOnce(snapshot.promise);
  const model = createChromeSettings(f.settings),
    start = model.start();
  await flush();
  f.status.emit({ state: "unsupported" });
  snapshot.resolve({ ok: true, data: { state: "disconnected" } });
  await start;
  expect(model.store.getState().status.state).toBe("unsupported");
  model.dispose();
  expect(f.status.handlers.size).toBe(0);
  expect(f.focus.handlers.size).toBe(0);
  const pending = deferred<() => void>();
  f.chrome.subscribe.mockReturnValueOnce(pending.promise);
  const second = createChromeSettings(f.settings),
    connecting = second.start();
  second.dispose();
  pending.resolve(release);
  await connecting;
  expect(release).toHaveBeenCalledOnce();
  expect(f.focus.handlers.size).toBe(0);
});
it("Chrome 打开和安装重试拒绝重复提交，错误码保留，可聚焦重读", async () => {
  const f = browserSettingsFixture();
  f.chrome.status.mockResolvedValue({
    ok: true,
    data: {
      state: "disconnected",
      nativeHost: { state: "failed", code: "host_install_failed" },
    },
  } as never);
  const model = createChromeSettings(f.settings);
  await model.start();
  const pending = deferred<any>();
  f.chrome.ensureHost.mockReturnValueOnce(pending.promise);
  const retry = model.retry();
  await model.retry();
  expect(f.chrome.ensureHost).toHaveBeenCalledOnce();
  pending.resolve({ ok: false, error: { code: "host_install_failed" } });
  await retry;
  expect(model.store.getState().error).toBe("host_install_failed");
  f.focus.emit(true);
  await flush();
  expect(f.chrome.status).toHaveBeenCalledTimes(2);
  model.dispose();
});
it("设置读取按代际隔离，离页后清理结果不会回填或重读权限", async () => {
  const f = browserSettingsFixture(),
    old = deferred<any>(),
    model = createBrowserData(f.settings);
  f.guest.listVisits.mockReturnValueOnce(old.promise);
  const first = model.load("history", "old");
  await model.load("history", "new");
  old.resolve([{ url: "https://old.test" }]);
  await first;
  expect(model.store.getState().visits).toEqual([]);
  const pending = deferred<void>();
  vi.mocked(f.settings.permissions.revokeSitePermission).mockReturnValue(
    pending.promise,
  );
  const removing = model.revoke("https://example.test");
  model.dispose();
  pending.resolve();
  await removing;
  expect(f.settings.permissions.listSitePermissions).not.toHaveBeenCalled();
});
it("数据清理只提交明确类别，重复确认不再写，失败可重试", async () => {
  const f = browserSettingsFixture(),
    model = createBrowserData(f.settings);
  await model.load("storage");
  const pending = deferred<any>();
  vi.mocked(f.settings.storage.clearDefault).mockReturnValueOnce(
    pending.promise,
  );
  const first = model.clear(["cache"]);
  expect(await model.clear(["cookies"])).toBe(false);
  expect(f.settings.storage.clearDefault).toHaveBeenCalledWith({
    browserStorageId: "test",
    dataCategories: ["cache"],
    timeRange: "all_time",
  });
  pending.reject(new Error("disk"));
  expect(await first).toBe(false);
  expect(model.store.getState().error).toBe(
    "settings.browserData.errors.clearFailed",
  );
  await model.clear(["cookies", "site_data"]);
  expect(model.store.getState().notice).toBe("settings.browserData.cleared");
  model.dispose();
});

it("下载在同一毫秒内完成也交付终态，历史等时戳不能倒退它", async () => {
  const f = browserSettingsFixture(),
    history = deferred<never[]>();
  f.guest.getDownloadHistory.mockReturnValueOnce(history.promise);
  const model = createBrowserSettings(f.settings),
    ready = model.connect();
  f.downloads.emit({ type: "snapshot", download: download(10, 4) });
  f.downloads.emit({
    type: "snapshot",
    download: { ...download(100, 4), status: "completed", completedAtMs: 4 },
  });
  history.resolve([download(10, 4)] as never[]);
  await ready;
  expect(model.store.getState().downloads[0].status).toBe("completed");
  model.dispose();
});
