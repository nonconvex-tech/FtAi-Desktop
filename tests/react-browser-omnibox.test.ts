import { afterEach, expect, it, vi } from "vitest";
import { createBrowserOmnibox } from "@/stores/react/browser-omnibox";
import { browserSettingsFixture } from "./helpers/react-browser-settings";
import { deferred } from "./helpers/react-application";
const clean: (() => void)[] = [];
afterEach(() => {
  for (const fn of clean.splice(0)) fn();
  vi.useRealTimers();
});
const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};
function fixture() {
  const f = browserSettingsFixture(),
    keys: string[] = [],
    opts = {
      tabId: "browser:a",
      tabs: () => [],
      engine: () => "bing" as const,
      locale: () => "zh-CN",
      online: () => false,
      onDeferredKey: (key) => keys.push(key),
    },
    model = createBrowserOmnibox(f.settings.guest, opts);
  clean.push(model.dispose);
  return { ...f, opts, model, keys };
}
it("输入立即作废旧本地和在线结果，关闭后不能复活候选", async () => {
  const f = fixture(),
    old = deferred<any>();
  f.guest.searchVisits.mockReturnValueOnce(old.promise);
  f.model.query("old");
  f.model.query("new");
  await flush();
  old.resolve({ queries: ["old"], urls: [] });
  await flush();
  expect(f.model.store.getState().raw).toBe("new");
  expect(f.model.store.getState().items.some((i) => i.title === "old")).toBe(
    false,
  );
  f.model.close();
  expect(f.model.store.getState().items).toEqual([]);
  expect(f.guest.cancelSuggestions).toHaveBeenCalled();
});
it("方向键与回车等主要结果，查询已变更的缓冲键丢弃，超时后正常回放", async () => {
  vi.useFakeTimers();
  const f = fixture(),
    first = deferred<any>();
  f.guest.searchVisits.mockReturnValueOnce(first.promise);
  f.model.query("first");
  expect(f.model.deferKey("ArrowDown")).toBe(true);
  expect(f.model.deferKey("Enter")).toBe(true);
  f.model.query("second");
  await flush();
  expect(f.keys).toEqual([]);
  first.resolve({ queries: [], urls: [] });
  await flush();
  expect(f.keys).toEqual([]);
  f.guest.searchVisits.mockReturnValueOnce(new Promise(() => {}));
  f.model.query("third");
  f.model.deferKey("Enter");
  await vi.advanceTimersByTimeAsync(300);
  expect(f.keys).toEqual(["Enter"]);
});
it("在线结果晚到不抢手动选择；关闭在线联想立即撤词，不泄露地址或本机路径", async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.opts.online = () => true;
  f.model.query("react");
  await flush();
  f.model.select("original");
  await vi.advanceTimersByTimeAsync(200);
  expect(f.model.store.getState().selectedId).toBe("original");
  expect(f.model.store.getState().completion).toBeUndefined();
  f.model.query("http://localhost:9375/path");
  await vi.advanceTimersByTimeAsync(200);
  expect(f.guest.querySuggestions).toHaveBeenCalledTimes(1);
  f.opts.online = () => false;
  f.model.query("react");
  await vi.advanceTimersByTimeAsync(200);
  expect(f.guest.querySuggestions).toHaveBeenCalledTimes(1);
});
it("删除历史失败保留条目与稳定错误，关闭后迟到失败不复活列表", async () => {
  const f = fixture();
  f.guest.searchVisits.mockResolvedValue({
    queries: ["history"],
    urls: [],
  } as never);
  f.model.query("his");
  await flush();
  const item = f.model.store.getState().items.find((i) => i.remove)!,
    wait = deferred<number>();
  f.guest.removeVisits.mockReturnValueOnce(wait.promise);
  const removing = f.model.remove(item);
  f.model.close();
  wait.reject(new Error("disk"));
  await removing;
  expect(f.model.store.getState().items).toEqual([]);
  expect(f.model.store.getState().status).toBe("");
});
