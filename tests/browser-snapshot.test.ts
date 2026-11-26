import { test, expect } from "vitest";
import {
  BROWSER_SNAPSHOT_VERSION,
  browserSnapshotStorageKey,
  createBrowserSnapshot,
  loadBrowserSnapshot,
  parseBrowserSnapshot,
  saveBrowserSnapshot,
} from "@/lib/browser/browser-snapshot.ts";
import { createBrowserTabShell } from "@/lib/browser/browser-state.ts";

const BROWSER_STORAGE_ID = "3f0d2f3a-2e58-4b87-9f0e-0eac930b4a60";

class MemoryPersistence {
  readonly values = new Map<string, unknown>();
  readonly removed: string[] = [];

  async get<T>(key: string, fallback: T): Promise<T> {
    return (this.values.has(key) ? this.values.get(key) : fallback) as T;
  }

  async set<T>(key: string, value: T): Promise<void> {
    this.values.set(key, structuredClone(value));
  }

  async remove(key: string): Promise<void> {
    this.removed.push(key);
    this.values.delete(key);
  }

  async keys(): Promise<string[]> {
    return [...this.values.keys()];
  }
}

test("当前快照只持久化可恢复的安全标签壳字段", () => {
  const snapshot = createBrowserSnapshot("chat:task-1", [
    createBrowserTabShell({
      id: "browser-1",
      scopeKey: "chat:task-1",
      browserStorageId: BROWSER_STORAGE_ID,
      active: true,
      url: "https://example.com",
      title: "Example",
    }),
  ], 12_345);

  const parsed = parseBrowserSnapshot(snapshot, "chat:task-1");
  expect(parsed.ok).toBe(true);
  if (!parsed.ok) return;
  expect(parsed.snapshot.version).toBe(BROWSER_SNAPSHOT_VERSION);
  expect(parsed.snapshot.tabs[0]?.url).toBe("https://example.com/");
  expect(parsed.migrated).toBe(false);
});

test("无版本旧快照迁移到当前版本并补齐安全默认值", () => {
  const legacy = {
    scopeKey: "chat:task-1",
    savedAtMs: 8_000,
    tabs: [{
      id: "browser-1",
      browserStorageId: BROWSER_STORAGE_ID,
      url: "https://example.com",
      title: "Legacy",
      active: true,
    }],
  };
  const parsed = parseBrowserSnapshot(legacy, "chat:task-1");

  expect(parsed.ok).toBe(true);
  if (!parsed.ok) return;
  expect(parsed.migrated).toBe(true);
  expect(parsed.snapshot.version).toBe(BROWSER_SNAPSHOT_VERSION);
  expect(parsed.snapshot.tabs[0]?.zoomPercent).toBe(100);
  expect(parsed.snapshot.tabs[0]?.mediaState).toStrictEqual({
    audible: false,
    camera: false,
    microphone: false,
  });
});

test("含秘密字段、跨任务或未知未来版本的快照均无效", () => {
  const base = {
    version: BROWSER_SNAPSHOT_VERSION,
    scopeKey: "chat:task-1",
    savedAtMs: 10_000,
    tabs: [],
  };
  expect(parseBrowserSnapshot({ ...base, cookie: "secret" }, "chat:task-1")).toStrictEqual({
    ok: false,
    error: { code: "BROWSER_SNAPSHOT_SECRET_FIELD", field: "cookie" },
  });
  expect(parseBrowserSnapshot(base, "chat:other")).toStrictEqual({
    ok: false,
    error: { code: "BROWSER_SNAPSHOT_SCOPE_MISMATCH", field: "scopeKey" },
  });
  expect(parseBrowserSnapshot({ ...base, version: 99 }, "chat:task-1")).toStrictEqual({
    ok: false,
    error: { code: "BROWSER_SNAPSHOT_VERSION_UNSUPPORTED", field: "version" },
  });
});

test("仓储读取时重写已迁移快照，并删除损坏或含秘密的数据", async () => {
  const persistence = new MemoryPersistence();
  const scopeKey = "chat:task-1";
  const key = browserSnapshotStorageKey(scopeKey);
  persistence.values.set(key, {
    scopeKey,
    savedAtMs: 8_000,
    tabs: [{ id: "browser-1", browserStorageId: BROWSER_STORAGE_ID, url: "about:blank" }],
  });

  const migrated = await loadBrowserSnapshot(persistence, scopeKey);
  expect(migrated.status).toBe("loaded");
  expect(migrated.migrated).toBe(true);
  expect((persistence.values.get(key) as { version?: number }).version).toBe(BROWSER_SNAPSHOT_VERSION);

  persistence.values.set(key, { version: 1, scopeKey, savedAtMs: 9_000, tabs: [], password: "x" });
  const removed = await loadBrowserSnapshot(persistence, scopeKey);
  expect(removed).toStrictEqual({
    status: "removed",
    error: { code: "BROWSER_SNAPSHOT_SECRET_FIELD", field: "password" },
  });
  expect(persistence.removed).toStrictEqual([key]);
  expect(persistence.values.has(key)).toBe(false);
});

test("保存入口先校验快照，不能把跨任务数据写进目标分片", async () => {
  const persistence = new MemoryPersistence();
  const snapshot = createBrowserSnapshot("chat:task-1", [], 12_345);
  const saved = await saveBrowserSnapshot(persistence, "chat:task-1", snapshot);
  expect(saved.ok).toBe(true);

  const rejected = await saveBrowserSnapshot(persistence, "chat:other", snapshot);
  expect(rejected).toStrictEqual({
    ok: false,
    error: { code: "BROWSER_SNAPSHOT_SCOPE_MISMATCH", field: "scopeKey" },
  });
});
