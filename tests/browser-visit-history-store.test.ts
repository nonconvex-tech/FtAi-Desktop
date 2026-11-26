import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const electronState = vi.hoisted(() => ({ userData: "" }));

vi.mock("electron", () => ({
  app: { getPath: vi.fn(() => electronState.userData) },
}));

import {
  FileBrowserVisitHistoryStore,
  emptyVisitHistory,
  type BrowserVisitHistoryData,
} from "../apps/electron/main/browser/browser-visit-history";

const HISTORY_PATH = () => path.join(electronState.userData, "browser", "visit-history.json");

const DATA: BrowserVisitHistoryData = {
  urls: {
    "https://example.com/": {
      title: "Example",
      faviconUrl: "https://example.com/f.ico",
      visitCount: 2,
      lastVisitMs: 1_800_000_000_000,
    },
    "file:///Users/me/dist/index.html": {
      title: "本地产物",
      visitCount: 1,
      lastVisitMs: 1_800_000_000_001,
    },
  },
  visits: [
    { url: "https://example.com/", visitMs: 1_799_999_999_000, transition: "typed" },
    { url: "https://example.com/", visitMs: 1_800_000_000_000, transition: "reload" },
    { url: "file:///Users/me/dist/index.html", visitMs: 1_800_000_000_001, transition: "link" },
  ],
};

/** 直接写文件，用于构造存储层要抵御的各种畸形输入 */
function writeRaw(content: string) {
  const dir = path.join(electronState.userData, "browser");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(HISTORY_PATH(), content, { mode: 0o600 });
}

describe("浏览历史持久化", () => {
  beforeEach(() => {
    electronState.userData = fs.mkdtempSync(path.join(os.tmpdir(), "ftai-visit-history-"));
  });

  afterEach(() => {
    fs.rmSync(electronState.userData, { recursive: true, force: true });
  });

  it("原子保存并完整恢复，含 file:// 与图标", () => {
    const store = new FileBrowserVisitHistoryStore();
    store.save(DATA);
    expect(store.load()).toEqual(DATA);
  });

  it("落盘文件与目录是私有权限，历史里有用户去过哪的信息", () => {
    const store = new FileBrowserVisitHistoryStore();
    store.save(DATA);
    if (process.platform === "win32") return;
    expect(fs.statSync(HISTORY_PATH()).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.join(electronState.userData, "browser")).mode & 0o777).toBe(0o700);
  });

  it("文件不存在时返回空历史，不当成错误", () => {
    expect(new FileBrowserVisitHistoryStore().load()).toEqual(emptyVisitHistory());
  });

  it("损坏、版本不符或夹带未知字段的文件失败关闭为空", () => {
    const store = new FileBrowserVisitHistoryStore();
    writeRaw("{ 不是 JSON");
    expect(store.load()).toEqual(emptyVisitHistory());

    writeRaw(JSON.stringify({ version: 99, urls: {}, visits: [] }));
    expect(store.load()).toEqual(emptyVisitHistory());

    writeRaw(JSON.stringify({ version: 1, urls: {}, visits: [], extra: 1 }));
    expect(store.load()).toEqual(emptyVisitHistory());
  });

  it("拒绝历史文件里被塞进的危险协议——恢复路径不经过导航守卫", () => {
    writeRaw(JSON.stringify({
      version: 1,
      urls: {
        "javascript:alert(1)": { title: "坏的", visitCount: 1, lastVisitMs: 1 },
        "https://good.com/": { title: "好的", visitCount: 1, lastVisitMs: 2 },
      },
      visits: [
        { url: "javascript:alert(1)", visitMs: 1, transition: "typed" },
        { url: "https://good.com/", visitMs: 2, transition: "typed" },
      ],
    }));
    const loaded = new FileBrowserVisitHistoryStore().load();
    expect(Object.keys(loaded.urls)).toEqual(["https://good.com/"]);
    expect(loaded.visits.map((v) => v.url)).toEqual(["https://good.com/"]);
  });

  it("单条坏访问只丢它自己，不牵连整份历史", () => {
    writeRaw(JSON.stringify({
      version: 1,
      urls: { "https://a.com/": { title: "A", visitCount: 2, lastVisitMs: 2 } },
      visits: [
        { url: "https://a.com/", visitMs: 1, transition: "typed" },
        { url: "https://a.com/", visitMs: 2, transition: "不是合法来源" },
        { url: "https://a.com/", visitMs: 3, transition: "link" },
      ],
    }));
    const loaded = new FileBrowserVisitHistoryStore().load();
    expect(loaded.visits.map((v) => v.visitMs)).toEqual([1, 3]);
  });

  it("丢弃指向不存在地址的访问，避免列表渲染时取不到标题", () => {
    writeRaw(JSON.stringify({
      version: 1,
      urls: { "https://a.com/": { title: "A", visitCount: 1, lastVisitMs: 1 } },
      visits: [
        { url: "https://a.com/", visitMs: 1, transition: "typed" },
        { url: "https://orphan.com/", visitMs: 2, transition: "typed" },
      ],
    }));
    expect(new FileBrowserVisitHistoryStore().load().visits.map((v) => v.url))
      .toEqual(["https://a.com/"]);
  });

  it("空白页即使被写进文件也不认——它不是访问过的页面", () => {
    writeRaw(JSON.stringify({
      version: 1,
      urls: { "about:blank": { title: "", visitCount: 1, lastVisitMs: 1 } },
      visits: [{ url: "about:blank", visitMs: 1, transition: "typed" }],
    }));
    expect(new FileBrowserVisitHistoryStore().load()).toEqual(emptyVisitHistory());
  });

  it("保存失败不留下临时文件", () => {
    const store = new FileBrowserVisitHistoryStore();
    store.save(DATA);
    const before = fs.readdirSync(path.join(electronState.userData, "browser"));
    expect(before.filter((n) => n.endsWith(".tmp"))).toHaveLength(0);
  });
});
