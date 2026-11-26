import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {
  BrowserStorageManager,
  BrowserStorageError,
  isValidBrowserStorageId,
} from "../apps/electron/main/browser/browser-storage";
import { BrowserFoundationManager } from "../apps/electron/main/browser/browser-foundation";
import { registerBrowserFoundationIpc } from "../apps/electron/main/ipc/browser-foundation.ipc";
import {
  BROWSER_FOUNDATION_PROTOCOL_VERSION,
  parseBrowserFoundationStatus,
  parseBrowserDiagnosticsSnapshot,
} from "@shared/browser/browser-foundation";
import { browserFoundationIpc } from "@shared/ipc/browser-foundation";
import { invokeHandler, invokeHandlerData } from "./helpers/ipc-main";

// Mock Electron ipcMain
const handlers = new Map<string, (...args: unknown[]) => Promise<unknown> | unknown>();
const electronSession = vi.hoisted(() => ({
  fromPartition: vi.fn(),
  clearData: vi.fn(async () => undefined),
  clearAuthCache: vi.fn(async () => undefined),
  flushStore: vi.fn(async () => undefined),
  closeAllConnections: vi.fn(async () => undefined),
}));

vi.mock("electron", () => ({
  app: {
    getPath: vi.fn(() => "/tmp/ftai-mock-user-data"),
  },
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(channel, handler);
    }),
  },
  session: {
    fromPartition: electronSession.fromPartition.mockImplementation(() => ({
      clearData: electronSession.clearData,
      clearAuthCache: electronSession.clearAuthCache,
      cookies: { flushStore: electronSession.flushStore },
      closeAllConnections: electronSession.closeAllConnections,
    })),
  },
}));

describe("Browser Storage Manager", () => {
  let testTempDir: string;

  beforeEach(() => {
    vi.clearAllMocks();
    testTempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ftai-browser-storage-test-"));
  });

  afterEach(() => {
    try {
      fs.rmSync(testTempDir, { recursive: true, force: true });
    } catch {
      // 忽略清理异常
    }
  });

  it("首次应生成有效的 UUIDv4 Storage 标识，并安全创建 registry.json 与存储目录", () => {
    const storageManager = new BrowserStorageManager(testTempDir);
    const prepared = storageManager.prepareDefault();

    expect(isValidBrowserStorageId(prepared.descriptor.browserStorageId)).toBe(true);
    expect(prepared.descriptor.storageEngine).toBe("electron_session");
    expect(prepared.descriptor.persistence).toBe("persistent");
    expect(prepared.descriptor.sessionPartition).toBe(
      `persist:ftai-browser-${prepared.descriptor.browserStorageId}`,
    );
    expect(electronSession.fromPartition).toHaveBeenCalledWith(
      prepared.descriptor.sessionPartition,
    );

    const registryPath = path.join(testTempDir, "browser", "registry.json");
    expect(fs.existsSync(registryPath)).toBe(true);

    const content = JSON.parse(fs.readFileSync(registryPath, "utf-8"));
    expect(content.version).toBe(1);
    expect(content.defaultStorageId).toBe(prepared.descriptor.browserStorageId);
  });

  it("再次调用时应幂等读取已有 registry.json，返回同一 Storage ID", () => {
    const storageManager = new BrowserStorageManager(testTempDir);
    const first = storageManager.prepareDefault();
    const second = storageManager.prepareDefault();

    expect(first.descriptor.browserStorageId).toBe(second.descriptor.browserStorageId);
    expect(first.descriptor.sessionPartition).toBe(second.descriptor.sessionPartition);
  });

  it("按分类清理持久 Session，并在清理登录状态后断开旧认证连接", async () => {
    const storageManager = new BrowserStorageManager(testTempDir);
    const prepared = storageManager.prepareDefault();

    const result = await storageManager.clearDefault({
      browserStorageId: prepared.descriptor.browserStorageId,
      dataCategories: ["cookies", "site_data"],
      timeRange: "all_time",
    });

    expect(electronSession.clearData).toHaveBeenCalledWith({
      dataTypes: [
        "cookies",
        "backgroundFetch",
        "fileSystems",
        "indexedDB",
        "localStorage",
        "serviceWorkers",
        "webSQL",
      ],
    });
    expect(electronSession.clearAuthCache).toHaveBeenCalledOnce();
    expect(electronSession.flushStore).toHaveBeenCalledOnce();
    expect(electronSession.closeAllConnections).toHaveBeenCalledOnce();
    expect(result.dataCategories).toEqual(["cookies", "site_data"]);
    expect(result.completedAtMs).toBeGreaterThan(0);
  });

  it("拒绝重复分类、非全部时间与非默认 Storage 身份", async () => {
    const storageManager = new BrowserStorageManager(testTempDir);
    const prepared = storageManager.prepareDefault();

    await expect(storageManager.clearDefault({
      browserStorageId: prepared.descriptor.browserStorageId,
      dataCategories: ["cache", "cache"],
      timeRange: "all_time",
    })).rejects.toMatchObject({ code: "browser_storage_clear_request_invalid" });

    await expect(storageManager.clearDefault({
      browserStorageId: "4f0d2f3a-2e58-4b87-9f0e-0eac930b4a61",
      dataCategories: ["cache"],
      timeRange: "all_time",
    })).rejects.toMatchObject({ code: "browser_storage_invalid_id" });
  });

  it("当 registry.json 损坏或版本不匹配时应抛出对应安全错误", () => {
    const storageManager = new BrowserStorageManager(testTempDir);
    const first = storageManager.prepareDefault();

    const registryPath = path.join(testTempDir, "browser", "registry.json");
    fs.writeFileSync(registryPath, JSON.stringify({ version: 99, defaultStorageId: first.descriptor.browserStorageId }));

    expect(() => storageManager.prepareDefault()).toThrowError(BrowserStorageError);
  });
});

describe("Browser Foundation Manager & Frontend Contract Validation", () => {
  let testTempDir: string;
  const originalEnv = { ...process.env };

  beforeEach(() => {
    testTempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ftai-browser-foundation-test-"));
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = originalEnv;
    try {
      fs.rmSync(testTempDir, { recursive: true, force: true });
    } catch {
      // 忽略清理异常
    }
  });

  it("正常默认就绪状态下，返回结构能 100% 通过前端 parseBrowserFoundationStatus 校验", () => {
    const storageManager = new BrowserStorageManager(testTempDir);
    const foundation = new BrowserFoundationManager(storageManager);

    const status = foundation.getStatus();
    expect(status.protocolVersion).toBe(BROWSER_FOUNDATION_PROTOCOL_VERSION);
    expect(status.availability).toBe("ready");
    expect(status.reasonCode).toBeNull();
    expect(status.browserStorage).not.toBeNull();

    // 关键校验：通过前端校验器
    const parsed = parseBrowserFoundationStatus(status);
    expect(parsed).not.toBeNull();
    expect(parsed?.availability).toBe("ready");
    expect(parsed?.browserStorage?.browserStorageId).toBe(status.browserStorage?.browserStorageId);
  });

  it("触发紧急熔断 FTAI_BROWSER_EMERGENCY_DISABLED 时，正确报告 disabled 并通过前端校验", () => {
    process.env.FTAI_BROWSER_EMERGENCY_DISABLED = "1";
    const storageManager = new BrowserStorageManager(testTempDir);
    const foundation = new BrowserFoundationManager(storageManager);

    const status = foundation.getStatus();
    expect(status.availability).toBe("disabled");
    expect(status.reasonCode).toBe("browser_feature_emergency_disabled");
    expect(status.browserStorage).toBeNull();

    const parsed = parseBrowserFoundationStatus(status);
    expect(parsed).not.toBeNull();
    expect(parsed?.availability).toBe("disabled");
    expect(parsed?.reasonCode).toBe("browser_feature_emergency_disabled");
  });

  it("诊断快照能记录事件序列并通过前端 parseBrowserDiagnosticsSnapshot 校验", () => {
    const storageManager = new BrowserStorageManager(testTempDir);
    const foundation = new BrowserFoundationManager(storageManager);

    foundation.getStatus();
    foundation.getStatus();

    const diagnostics = foundation.exportDiagnostics();
    expect(diagnostics.protocolVersion).toBe(1);
    expect(diagnostics.events.length).toBeGreaterThanOrEqual(3); // init + status + status

    const parsed = parseBrowserDiagnosticsSnapshot(diagnostics);
    expect(parsed).not.toBeNull();
    expect(parsed?.events.length).toBe(diagnostics.events.length);
  });
});

describe("Browser Foundation IPC Registration", () => {
  let testTempDir: string;

  beforeEach(() => {
    vi.clearAllMocks();
    handlers.clear();
    testTempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ftai-browser-ipc-test-"));
    const storageManager = new BrowserStorageManager(testTempDir);
    const foundationManager = new BrowserFoundationManager(storageManager);
    registerBrowserFoundationIpc(foundationManager);
  });

  afterEach(() => {
    try {
      fs.rmSync(testTempDir, { recursive: true, force: true });
    } catch {
      // 忽略清理异常
    }
  });

  it("应成功注册 Browser Foundation 与 Storage IPC 命令", () => {
    for (const contract of Object.values(browserFoundationIpc)) {
      expect(handlers.has(contract.channel)).toBe(true);
    }
  });

  it("获取默认存储返回有效描述符", async () => {
    const result = await invokeHandlerData(handlers, browserFoundationIpc.storageGetOrCreateDefault);
    expect(isValidBrowserStorageId(result.browserStorageId)).toBe(true);
    expect(result.storageEngine).toBe("electron_session");
    expect(result.persistence).toBe("persistent");
    expect(result.sessionPartition).toBe(`persist:ftai-browser-${result.browserStorageId}`);
  });

  it("清理 IPC 只接受公共契约并返回 Result 信封", async () => {
    const descriptor = await invokeHandlerData(handlers, browserFoundationIpc.storageGetOrCreateDefault);

    const result = await invokeHandler(handlers, browserFoundationIpc.storageClearDefault, {
      request: {
        browserStorageId: descriptor.browserStorageId,
        dataCategories: ["cache"],
        timeRange: "all_time",
      },
    });

    expect(result.ok && result.data.dataCategories).toEqual(["cache"]);
    expect(electronSession.clearData).toHaveBeenCalledWith({ dataTypes: ["cache"] });
  });
});
