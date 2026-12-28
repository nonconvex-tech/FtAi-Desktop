import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

vi.mock("electron", () => ({
  app: {
    getPath: () => "/tmp",
  },
}));

import { PreferencesStore } from "../apps/electron/main/preferences/preferences-store";

describe("PreferencesStore", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ftai-prefs-test-"));
  });

  afterEach(() => {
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

    // 原件留底，用户还能找回
    const backups = fs.readdirSync(tempDir).filter((name) => name.startsWith("preferences.json.corrupt."));
    expect(backups).toHaveLength(1);
    expect(fs.readFileSync(path.join(tempDir, backups[0]!), "utf-8")).toBe("INVALID_JSON{{{");
  });

  it("文件在却读不了时只用默认值，写入报 storage/read_only，不去盖它", () => {
    // 用目录代替读不了的文件，不依赖权限位
    const filePath = path.join(tempDir, "preferences.json");
    fs.mkdirSync(filePath);

    const store = new PreferencesStore(tempDir);
    expect(store.get("locale", "zh-CN")).toBe("zh-CN");
    expect(() => store.set("locale", "en-US", true)).toThrow(expect.objectContaining({ code: "storage/read_only" }));
    expect(store.get("locale", "zh-CN")).toBe("zh-CN");
    expect(fs.readdirSync(tempDir)).toEqual(["preferences.json"]);
  });

  it("坏掉的原件只留最近三份", () => {
    const filePath = path.join(tempDir, "preferences.json");
    for (const time of [1, 2, 3, 4]) fs.writeFileSync(`${filePath}.corrupt.${time}.bak`, "");
    fs.writeFileSync(filePath, "[]");
    expect(new PreferencesStore(tempDir).keys()).toEqual([]);
    const names = fs.readdirSync(tempDir);
    expect(names).toHaveLength(3);
    expect(names).toContain("preferences.json.corrupt.4.bak");
    expect(names).not.toContain("preferences.json.corrupt.2.bak");
  });
});
