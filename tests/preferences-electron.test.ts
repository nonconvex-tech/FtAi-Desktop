import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { preferencesIpc } from "@shared/ipc/preferences";
import { invokeHandlerData } from "./helpers/ipc-main";

const handlers = new Map<string, Function>();

vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, handler: Function) => {
      handlers.set(channel, handler);
    },
  },
  app: {
    getPath: () => "/tmp",
  },
}));

import { PreferencesStore } from "../apps/electron/main/preferences/preferences-store";
import { registerPreferencesIpc } from "../apps/electron/main/ipc/preferences.ipc";
import { persistenceServiceElectron } from "@/services/impl/persistence.service.electron";

describe("PreferencesStore & Persistence IPC", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ftai-prefs-test-"));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // 忽略清理异常
    }
  });

  it("旧版改名的偏好键：读入时复制给还没有值的新键并落盘，旧键保留；新键已有值时不动", () => {
    const filePath = path.join(tempDir, "preferences.json");
    fs.writeFileSync(filePath, JSON.stringify({ "updater:auto-download": false, "updater:channel": "beta", "feature:update:channel": "stable" }));
    const store = new PreferencesStore(tempDir);
    expect(store.get("feature:update:auto-download", true)).toBe(false);
    expect(store.get("feature:update:channel", "unset")).toBe("stable");
    expect(JSON.parse(fs.readFileSync(filePath, "utf-8"))).toEqual({
      "updater:auto-download": false, "updater:channel": "beta", "feature:update:channel": "stable", "feature:update:auto-download": false,
    });
  });

  it("开始使用的版本：全新安装记当前版本，已用过的机器记 0，已有值不改", () => {
    const fresh = new PreferencesStore(tempDir);
    fresh.recordFirstVersion("0.14.10");
    expect(fresh.get("app:first-version", null)).toBe("0.14.10");
    // 之后的版本再启动不改：开始使用的版本只写一次
    const later = new PreferencesStore(tempDir);
    later.recordFirstVersion("0.15.0");
    expect(later.get("app:first-version", null)).toBe("0.14.10");

    const usedDir = fs.mkdtempSync(path.join(os.tmpdir(), "ftai-prefs-used-"));
    try {
      fs.writeFileSync(path.join(usedDir, "preferences.json"), JSON.stringify({ "session:current-id": "s1" }));
      const used = new PreferencesStore(usedDir);
      // 先有别的读写也不影响：文件是否存在只取本进程第一次读入时的状态
      used.set("locale", "en-US");
      used.recordFirstVersion("0.14.10");
      expect(used.get("app:first-version", null)).toBe("0");
    } finally {
      fs.rmSync(usedDir, { recursive: true, force: true });
    }
  });

  it("首次获取不存在的 key 应返回 fallback，并在 set 后成功落盘", () => {
    const store = new PreferencesStore(tempDir);
    expect(store.get("locale", "zh-CN")).toBe("zh-CN");

    store.set("locale", "en-US");
    expect(store.get("locale", "zh-CN")).toBe("en-US");

    // 验证 preferences.json 文件已正确写入
    const filePath = path.join(tempDir, "preferences.json");
    expect(fs.existsSync(filePath)).toBe(true);

    const saved = JSON.parse(fs.readFileSync(filePath, "utf-8"));
    expect(saved).toEqual({ locale: "en-US" });
  });

  it("要求宿主提交的写入：文件写入失败不降级、不污染缓存，修复后可重开", async () => {
    const store = new PreferencesStore(tempDir);
    const file = path.join(tempDir, "preferences.json");
    const backup = path.join(tempDir, "preferences.saved.json");
    store.set("chat:message-queues", { old: true });
    registerPreferencesIpc(store);
    const local = { setItem: vi.fn(), getItem: vi.fn(() => '{"stale":true}') };
    vi.stubGlobal("localStorage", local);
    vi.stubGlobal("window", { electronAPI: { invoke: async (channel: string, payload: unknown) => handlers.get(channel)!(null, payload), on: vi.fn() } });
    fs.renameSync(file, backup); fs.mkdirSync(file);
    await expect(persistenceServiceElectron.set("chat:message-queues", { pending: true }, { requireDesktopCommit: true }))
      .rejects.toThrow("persistence_write_failed");
    expect(local.setItem).not.toHaveBeenCalled();
    expect(store.get("chat:message-queues", null)).toEqual({ old: true });
    fs.rmdirSync(file); fs.renameSync(backup, file);
    store.set("ordinary-preference", true);
    expect(new PreferencesStore(tempDir).get("chat:message-queues", null)).toEqual({ old: true });
    await persistenceServiceElectron.set("chat:message-queues", { pending: true }, { requireDesktopCommit: true });
    expect(new PreferencesStore(tempDir).get("chat:message-queues", null)).toEqual({ pending: true });
  });

  it("要求宿主提交的读取：IPC 失败不以浏览器旧副本恢复，普通偏好仍沿既有降级", async () => {
    const local = { setItem: vi.fn(), getItem: vi.fn(() => '{"stale":true}') };
    vi.stubGlobal("localStorage", local);
    vi.stubGlobal("window", { electronAPI: { invoke: async () => { throw new Error("synthetic ipc failure"); }, on: vi.fn() } });
    await expect(persistenceServiceElectron.get("chat:message-queues", null, { requireDesktopCommit: true }))
      .rejects.toThrow("persistence_read_failed");
    expect(local.getItem).not.toHaveBeenCalled();
    expect(await persistenceServiceElectron.get("ordinary", null)).toEqual({ stale: true });
    await persistenceServiceElectron.set("ordinary", "value");
    expect(local.setItem).toHaveBeenCalledWith("ftai:ordinary", '"value"');
  });

  it("新实例能正确读取已存在的 preferences.json", () => {
    const store1 = new PreferencesStore(tempDir);
    store1.set("theme", "dark");
    store1.set("fontSize", 14);

    const store2 = new PreferencesStore(tempDir);
    expect(store2.get("theme", "light")).toBe("dark");
    expect(store2.get("fontSize", 12)).toBe(14);
    expect(store2.keys()).toEqual(expect.arrayContaining(["theme", "fontSize"]));
  });

  it("remove 能正常删除 key 并同步落盘", () => {
    const store = new PreferencesStore(tempDir);
    store.set("k1", "v1");
    store.set("k2", "v2");
    expect(store.keys().length).toBe(2);

    store.remove("k1");
    expect(store.get("k1", "default")).toBe("default");
    expect(store.get("k2", "default")).toBe("v2");
    expect(store.keys()).toEqual(["k2"]);

    const filePath = path.join(tempDir, "preferences.json");
    const saved = JSON.parse(fs.readFileSync(filePath, "utf-8"));
    expect(saved).toEqual({ k2: "v2" });
  });

  it("replaceAll 会丢弃旧过渡版污染内容并一次性重建文件", () => {
    const store = new PreferencesStore(tempDir);
    store.set("poisoned", true);
    store.set("provider:selected-model", "stale");

    store.replaceAll({ "provider:selected-model": "gpt-5", locale: "zh-CN" });

    expect(store.getAll()).toEqual({
      "provider:selected-model": "gpt-5",
      locale: "zh-CN",
    });
    expect(JSON.parse(fs.readFileSync(path.join(tempDir, "preferences.json"), "utf-8")))
      .toEqual({ "provider:selected-model": "gpt-5", locale: "zh-CN" });
  });

  it("遇到损坏的 JSON 文件时能够优雅重置而不崩溃", () => {
    const filePath = path.join(tempDir, "preferences.json");
    fs.writeFileSync(filePath, "INVALID_JSON{{{", "utf-8");

    const store = new PreferencesStore(tempDir);
    expect(store.get("any_key", "safe")).toBe("safe");
    expect(store.keys()).toEqual([]);

    store.set("repaired", true);
    expect(store.get("repaired", false)).toBe(true);
  });

  it("IPC 注册和处理逻辑正常工作", async () => {
    const store = new PreferencesStore(tempDir);
    registerPreferencesIpc(store);

    // 模拟前端 IPC 调用
    await invokeHandlerData(handlers, preferencesIpc.set, { key: "user_name", value: "alice" });
    expect(await invokeHandlerData(handlers, preferencesIpc.get, { key: "user_name", fallback: "none" })).toBe("alice");

    expect(await invokeHandlerData(handlers, preferencesIpc.keys)).toEqual(["user_name"]);

    await invokeHandlerData(handlers, preferencesIpc.remove, { key: "user_name" });
    expect(await invokeHandlerData(handlers, preferencesIpc.get, { key: "user_name", fallback: "none" })).toBe("none");

    // key 会直接成为 preferences.json 的字段名，非字符串按错误码拒绝
    const invalid = await handlers.get(preferencesIpc.get.channel)!(null, { key: 1 });
    expect(invalid).toMatchObject({ ok: false, error: { code: "preference_key_required" } });
  });

  it("前端 persistenceServiceElectron 能在 Electron 环境通过 IPC 正常读写", async () => {
    const store = new PreferencesStore(tempDir);
    
    // 契约桥直接接到真实主进程处理器，前后端走同一条链路
    registerPreferencesIpc(store);
    (globalThis as any).window = {
      electronAPI: {
        invoke: async (channel: string, payload?: unknown) => handlers.get(channel)!(null, payload),
        on: vi.fn(),
      },
    };

    await persistenceServiceElectron.set("aiqa:selected-model", "gpt-4o");
    const model = await persistenceServiceElectron.get("aiqa:selected-model", "");
    expect(model).toBe("gpt-4o");

    const keys = await persistenceServiceElectron.keys();
    expect(keys).toContain("aiqa:selected-model");

    await persistenceServiceElectron.remove("aiqa:selected-model");
    const removed = await persistenceServiceElectron.get("aiqa:selected-model", "fallback-model");
    expect(removed).toBe("fallback-model");

    delete (globalThis as any).window;
  });
});
