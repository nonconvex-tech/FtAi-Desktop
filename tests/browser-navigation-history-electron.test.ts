import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const electronState = vi.hoisted(() => ({ userData: "" }));

vi.mock("electron", () => ({
  app: { getPath: vi.fn(() => electronState.userData) },
}));

import {
  FileBrowserNavigationHistoryStore,
  clampNavigationRecord,
  type BrowserNavigationHistoryRecord,
} from "../apps/electron/main/browser/browser-navigation-history";

const RECORD: BrowserNavigationHistoryRecord = {
  index: 1,
  entries: [
    { url: "https://example.com/a", title: "A" },
    { url: "https://example.com/b", title: "B", pageState: "YmFzZTY0LXBheWxvYWQ=" },
  ],
  updatedAtMs: 1_700_000_000_000,
};

describe("Browser 导航栈持久化", () => {
  beforeEach(() => {
    electronState.userData = fs.mkdtempSync(path.join(os.tmpdir(), "ftai-navigation-history-"));
  });

  afterEach(() => {
    fs.rmSync(electronState.userData, { recursive: true, force: true });
  });

  it("以主进程私有文件原子保存并恢复导航栈，含 pageState", () => {
    const store = new FileBrowserNavigationHistoryStore();
    store.save({ "browser:abc": RECORD });

    expect(store.load()).toEqual({ "browser:abc": RECORD });
    const historyPath = path.join(electronState.userData, "browser", "navigation-history.json");
    expect(fs.existsSync(historyPath)).toBe(true);
    if (process.platform !== "win32") {
      expect(fs.statSync(historyPath).mode & 0o777).toBe(0o600);
    }
  });

  it("文件不存在时返回空对象，不视为错误", () => {
    expect(new FileBrowserNavigationHistoryStore().load()).toEqual({});
  });

  it("损坏、版本不符或夹带未知字段的文件失败关闭为空，不让坏数据进内存", () => {
    const browserDirectory = path.join(electronState.userData, "browser");
    fs.mkdirSync(browserDirectory, { recursive: true });
    const historyPath = path.join(browserDirectory, "navigation-history.json");

    fs.writeFileSync(historyPath, "not json");
    expect(new FileBrowserNavigationHistoryStore().load()).toEqual({});

    fs.writeFileSync(historyPath, JSON.stringify({ version: 2, tabs: { a: RECORD } }));
    expect(new FileBrowserNavigationHistoryStore().load()).toEqual({});

    fs.writeFileSync(historyPath, JSON.stringify({
      version: 1,
      tabs: { a: { ...RECORD, extraField: "x" } },
    }));
    expect(new FileBrowserNavigationHistoryStore().load()).toEqual({});
  });

  it("单个标签记录字段非法时只丢弃这一条，不牵连整个文件", () => {
    const browserDirectory = path.join(electronState.userData, "browser");
    fs.mkdirSync(browserDirectory, { recursive: true });
    fs.writeFileSync(
      path.join(browserDirectory, "navigation-history.json"),
      JSON.stringify({
        version: 1,
        tabs: {
          good: RECORD,
          // index 越界：不能超出 entries 长度
          bad: { ...RECORD, index: 99 },
        },
      }),
    );
    expect(new FileBrowserNavigationHistoryStore().load()).toEqual({ good: RECORD });
  });

  it("拒绝历史记录里出现被禁止的 URL 协议（防篡改的历史文件跳过正常导航守卫）", () => {
    const browserDirectory = path.join(electronState.userData, "browser");
    fs.mkdirSync(browserDirectory, { recursive: true });
    fs.writeFileSync(
      path.join(browserDirectory, "navigation-history.json"),
      JSON.stringify({
        version: 1,
        tabs: {
          malicious: {
            index: 0,
            entries: [{ url: "javascript:alert(1)", title: "x" }],
            updatedAtMs: 1,
          },
        },
      }),
    );
    expect(new FileBrowserNavigationHistoryStore().load()).toEqual({});
  });

  it("接受 http(s)、file:// 与本地产物地址", () => {
    const store = new FileBrowserNavigationHistoryStore();
    const record: BrowserNavigationHistoryRecord = {
      index: 0,
      entries: [{ url: "file:///Users/me/site/index.html", title: "本地产物" }],
      updatedAtMs: 1,
    };
    store.save({ "browser:file": record });
    expect(store.load()).toEqual({ "browser:file": record });
  });
});

describe("clampNavigationRecord", () => {
  it("条目数未超限时原样返回", () => {
    expect(clampNavigationRecord(RECORD)).toEqual(RECORD);
  });

  it("超限时只保留当前位置附近最近的若干条，并把 index 换算到裁剪后的数组", () => {
    const entries = Array.from({ length: 150 }, (_, i) => ({ url: `https://x/${i}`, title: `${i}` }));
    // 当前停在第 120 条（比新上限 100 更靠后半段）
    const record: BrowserNavigationHistoryRecord = { index: 120, entries, updatedAtMs: 1 };
    const clamped = clampNavigationRecord(record);

    expect(clamped.entries.length).toBe(100);
    // 换算后的 index 指向的条目必须还是原来那个 URL，不能裁完对不上号
    expect(clamped.entries[clamped.index].url).toBe("https://x/120");
  });

  it("当前位置在末尾时裁剪窗口贴着数组末端，不越界", () => {
    const entries = Array.from({ length: 150 }, (_, i) => ({ url: `https://x/${i}`, title: `${i}` }));
    const record: BrowserNavigationHistoryRecord = { index: 149, entries, updatedAtMs: 1 };
    const clamped = clampNavigationRecord(record);

    expect(clamped.entries.length).toBe(100);
    expect(clamped.entries[clamped.index].url).toBe("https://x/149");
    expect(clamped.entries.at(-1)?.url).toBe("https://x/149");
  });
});
