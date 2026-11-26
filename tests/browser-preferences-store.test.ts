import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { createBrowserSettings } from '@/stores/react/browser-settings';
import { browserSettingsFixture } from './helpers/react-browser-settings';
const getPreference = vi.fn(), setPreference = vi.fn();
let current: ReturnType<typeof createBrowserSettings> | undefined;
function model() {
  if (!current) { const f = browserSettingsFixture(); current = createBrowserSettings({ ...f.settings, persistence: { ...f.settings.persistence, get: getPreference, set: setPreference } }); }
  return current;
}
afterEach(() => current?.dispose());
describe("Browser 全局偏好 Store", () => {
  beforeEach(() => {
    current?.dispose();
    current = undefined;
    getPreference.mockReset();
    setPreference.mockReset();
  });

  it("默认使用必应，并在所有标签间共享持久化选择", async () => {
    getPreference.mockResolvedValue("bing");
    const firstTab = model();
    await firstTab.connect();
    expect(firstTab.store.getState().engine).toBe("bing");

    await firstTab.setEngine("google");
    expect(setPreference).toHaveBeenCalledWith("browser:search-engine", "google");

    const secondTab = model();
    expect(secondTab).toBe(firstTab);
    expect(secondTab.store.getState().engine).toBe("google");
  });

  it("拒绝未知搜索引擎，并将脏持久值回退为必应", async () => {
    getPreference.mockResolvedValue("unknown");
    const store = model();
    await store.connect();
    expect(store.store.getState().engine).toBe("bing");
    await store.setEngine("unknown");
    expect(setPreference).not.toHaveBeenCalled();
  });

  it("启动水合晚于用户操作时不覆盖新选择", async () => {
    let finishLoad: ((value: string) => void) | undefined;
    getPreference.mockReturnValue(new Promise((resolve) => {
      finishLoad = resolve;
    }));
    const store = model();
    const loading = store.connect();
    const selecting = store.setEngine("baidu");

    finishLoad?.("google");
    await Promise.all([loading, selecting]);
    expect(store.store.getState().engine).toBe("baidu");
    expect(setPreference).toHaveBeenCalledWith("browser:search-engine", "baidu");
  });

  it("在线联想严格默认关闭，开关持久化后立即共享", async () => {
    getPreference.mockImplementation(async (_key, fallback) => fallback);
    const store = model();
    await store.connect();
    expect(store.store.getState().online).toBe(false);
    await store.setOnline(true);
    expect(store.store.getState().online).toBe(true);
    expect(setPreference).toHaveBeenCalledWith("browser:online-suggestions", true);
    await store.setOnline(false);
    expect(store.store.getState().online).toBe(false);
  });

  it("保存失败时不开启在线请求", async () => {
    getPreference.mockImplementation(async (_key, fallback) => fallback);
    setPreference.mockRejectedValue(new Error("write_failed"));
    const store = model();
    await expect(store.setOnline(true)).rejects.toThrow("write_failed");
    expect(store.store.getState().online).toBe(false);
  });
});
