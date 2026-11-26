import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { app, session, type Cookies, type Session } from "electron";
import {
  BROWSER_STORAGE_ENGINE,
  BROWSER_STORAGE_PERSISTENCE,
  browserStoragePartition,
  parseBrowserStorageClearRequest,
  type BrowserStorageClearResult,
  type BrowserStorageDataCategory,
  type BrowserStorageDescriptor,
} from "@shared/browser/browser-storage";

const BROWSER_STORAGE_REGISTRY_VERSION = 1;
const BROWSER_DIRECTORY_NAME = "browser";
const REGISTRY_FILE_NAME = "registry.json";
const MAXIMUM_REGISTRY_BYTES = 4096;
const PRIVATE_DIRECTORY_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;

export type BrowserStorageErrorCode =
  | "browser_storage_feature_disabled"
  | "browser_storage_invalid_id"
  | "browser_storage_random_unavailable"
  | "browser_storage_root_unavailable"
  | "browser_storage_unsafe_path"
  | "browser_storage_registry_invalid"
  | "browser_storage_registry_version_unsupported"
  | "browser_storage_registry_read_failed"
  | "browser_storage_registry_write_failed"
  | "browser_storage_lock_failed"
  | "browser_storage_clear_request_invalid"
  | "browser_storage_clear_failed";

export class BrowserStorageError extends Error {
  readonly code: BrowserStorageErrorCode;
  readonly operation: string;

  constructor(code: BrowserStorageErrorCode, operation: string) {
    super(code);
    this.name = "BrowserStorageError";
    this.code = code;
    this.operation = operation;
  }

  static featureDisabled(): BrowserStorageError {
    return new BrowserStorageError("browser_storage_feature_disabled", "check_browser_feature");
  }
}

export interface PreparedBrowserStorage {
  descriptor: BrowserStorageDescriptor;
}

interface PersistedBrowserStorageRegistry {
  version: number;
  defaultStorageId: string;
}

interface BrowserStoragePaths {
  browserRoot: string;
  registryPath: string;
}

type BrowserSession = Pick<Session, "clearData" | "clearAuthCache" | "closeAllConnections"> & {
  cookies: Pick<Cookies, "flushStore">;
};
type BrowserSessionResolver = (partition: string) => BrowserSession;
type ElectronClearDataType = NonNullable<Electron.ClearDataOptions["dataTypes"]>[number];

const CLEAR_DATA_TYPES: Record<BrowserStorageDataCategory, ElectronClearDataType[]> = {
  cookies: ["cookies"],
  cache: ["cache"],
  site_data: [
    "backgroundFetch",
    "fileSystems",
    "indexedDB",
    "localStorage",
    "serviceWorkers",
    "webSQL",
  ],
};

const UUID_V4_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isValidBrowserStorageId(id: string): boolean {
  return typeof id === "string" && UUID_V4_REGEX.test(id);
}

function ensureAppDirectory(dirPath: string): void {
  try {
    const stats = fs.lstatSync(dirPath);
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new BrowserStorageError("browser_storage_unsafe_path", "validate_app_data");
    }
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      try {
        fs.mkdirSync(dirPath, { recursive: true });
        const stats = fs.lstatSync(dirPath);
        if (stats.isSymbolicLink() || !stats.isDirectory()) {
          throw new BrowserStorageError("browser_storage_unsafe_path", "validate_created_app_data");
        }
      } catch (err: unknown) {
        if (err instanceof BrowserStorageError) throw err;
        throw new BrowserStorageError("browser_storage_root_unavailable", "create_app_data");
      }
    } else if (error instanceof BrowserStorageError) {
      throw error;
    } else {
      throw new BrowserStorageError("browser_storage_root_unavailable", "inspect_app_data");
    }
  }
}

function ensurePrivateDirectory(dirPath: string): void {
  try {
    const stats = fs.lstatSync(dirPath);
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new BrowserStorageError("browser_storage_unsafe_path", "validate_directory");
    }
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      try {
        fs.mkdirSync(dirPath, { mode: PRIVATE_DIRECTORY_MODE });
      } catch {
        throw new BrowserStorageError("browser_storage_root_unavailable", "create_directory");
      }
    } else if (error instanceof BrowserStorageError) {
      throw error;
    } else {
      throw new BrowserStorageError("browser_storage_root_unavailable", "inspect_directory");
    }
  }

  if (process.platform !== "win32") {
    try {
      fs.chmodSync(dirPath, PRIVATE_DIRECTORY_MODE);
    } catch {
      throw new BrowserStorageError("browser_storage_root_unavailable", "set_directory_permissions");
    }
  }
}

function preparePaths(userDataDir: string): BrowserStoragePaths {
  if (!path.isAbsolute(userDataDir)) {
    throw new BrowserStorageError("browser_storage_root_unavailable", "resolve_root");
  }

  ensureAppDirectory(userDataDir);

  const browserRoot = path.join(userDataDir, BROWSER_DIRECTORY_NAME);
  ensurePrivateDirectory(browserRoot);

  const registryPath = path.join(browserRoot, REGISTRY_FILE_NAME);

  return {
    browserRoot,
    registryPath,
  };
}

function readRegistry(registryPath: string): string {
  let stats: fs.Stats;
  try {
    stats = fs.lstatSync(registryPath);
  } catch {
    throw new BrowserStorageError("browser_storage_registry_read_failed", "inspect_registry");
  }

  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new BrowserStorageError("browser_storage_unsafe_path", "validate_registry");
  }

  if (stats.size > MAXIMUM_REGISTRY_BYTES) {
    throw new BrowserStorageError("browser_storage_registry_invalid", "validate_registry_size");
  }

  if (process.platform !== "win32") {
    try {
      fs.chmodSync(registryPath, PRIVATE_FILE_MODE);
    } catch {
      throw new BrowserStorageError("browser_storage_registry_read_failed", "secure_registry_before_read");
    }
  }

  let content: string;
  try {
    content = fs.readFileSync(registryPath, "utf-8");
  } catch {
    throw new BrowserStorageError("browser_storage_registry_read_failed", "read_registry");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new BrowserStorageError("browser_storage_registry_invalid", "parse_registry");
  }

  if (
    !parsed ||
    typeof parsed !== "object" ||
    !("version" in parsed) ||
    !("defaultStorageId" in parsed)
  ) {
    throw new BrowserStorageError("browser_storage_registry_invalid", "parse_registry_shape");
  }

  const registry = parsed as PersistedBrowserStorageRegistry;
  if (registry.version !== BROWSER_STORAGE_REGISTRY_VERSION) {
    throw new BrowserStorageError("browser_storage_registry_version_unsupported", "validate_registry_version");
  }

  if (!isValidBrowserStorageId(registry.defaultStorageId)) {
    throw new BrowserStorageError("browser_storage_invalid_id", "parse_id");
  }

  return registry.defaultStorageId.toLowerCase();
}

function writeRegistry(paths: BrowserStoragePaths, storageId: string): void {
  const registry: PersistedBrowserStorageRegistry = {
    version: BROWSER_STORAGE_REGISTRY_VERSION,
    defaultStorageId: storageId,
  };

  const serialized = JSON.stringify(registry, null, 2) + "\n";
  const tempPath = path.join(paths.browserRoot, `.registry-${storageId}.tmp`);

  try {
    fs.writeFileSync(tempPath, serialized, {
      mode: PRIVATE_FILE_MODE,
      flag: "wx", // 保证原子创建，排斥并发冲突
    });
  } catch {
    throw new BrowserStorageError("browser_storage_registry_write_failed", "create_registry_temp");
  }

  try {
    const fd = fs.openSync(tempPath, "r+");
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tempPath, paths.registryPath);
  } catch {
    try {
      if (fs.existsSync(tempPath)) {
        fs.unlinkSync(tempPath);
      }
    } catch {
      // 忽略清理临时文件异常
    }
    throw new BrowserStorageError("browser_storage_registry_write_failed", "replace_registry");
  }
}

export class BrowserStorageManager {
  private readonly customUserDataDir?: string;
  private readonly resolveSession: BrowserSessionResolver;

  constructor(
    customUserDataDir?: string,
    resolveSession: BrowserSessionResolver = (partition) => session.fromPartition(partition),
  ) {
    this.customUserDataDir = customUserDataDir;
    this.resolveSession = resolveSession;
  }

  private getUserDataDir(): string {
    if (this.customUserDataDir) {
      return this.customUserDataDir;
    }
    return app.getPath("userData");
  }

  prepareDefault(): PreparedBrowserStorage {
    const userDataDir = this.getUserDataDir();
    const paths = preparePaths(userDataDir);

    let storageId: string;
    let exists = false;
    try {
      fs.lstatSync(paths.registryPath);
      exists = true;
    } catch {
      exists = false;
    }

    if (exists) {
      storageId = readRegistry(paths.registryPath);
    } else {
      storageId = crypto.randomUUID().toLowerCase();
      writeRegistry(paths, storageId);
    }

    const sessionPartition = browserStoragePartition(storageId);
    // `persist:` partition 才会把 Cookie、LocalStorage、IndexedDB 等交给 Chromium
    // 持久化。这里主动解析 Session，确保 Foundation 返回 ready 时身份已经真实绑定，
    // 而不是仅在自建 registry 中登记了一个未被 Electron 使用的 UUID。
    this.resolveSession(sessionPartition);

    return {
      descriptor: {
        browserStorageId: storageId,
        storageEngine: BROWSER_STORAGE_ENGINE,
        persistence: BROWSER_STORAGE_PERSISTENCE,
        sessionPartition,
      },
    };
  }

  async clearDefault(value: unknown): Promise<BrowserStorageClearResult> {
    const request = parseBrowserStorageClearRequest(value);
    if (!request) {
      throw new BrowserStorageError(
        "browser_storage_clear_request_invalid",
        "validate_clear_request",
      );
    }

    const prepared = this.prepareDefault();
    if (request.browserStorageId !== prepared.descriptor.browserStorageId) {
      throw new BrowserStorageError("browser_storage_invalid_id", "match_clear_storage");
    }

    const browserSession = this.resolveSession(prepared.descriptor.sessionPartition);
    const dataTypes = [...new Set(
      request.dataCategories.flatMap((category) => CLEAR_DATA_TYPES[category]),
    )];

    try {
      await browserSession.clearData({ dataTypes });
      if (request.dataCategories.includes("cookies")) {
        // HTTP Basic/Digest/NTLM 等认证不属于 Cookie；用户选择清理登录状态时一并清掉。
        await browserSession.clearAuthCache();
        await browserSession.cookies.flushStore();
      }
      // 清理后断开复用连接，避免旧认证连接在页面重开前继续沿用。
      await browserSession.closeAllConnections();
    } catch (error) {
      console.error("[BrowserStorage] 清理 Electron Session 失败", {
        categories: request.dataCategories,
        error,
      });
      throw new BrowserStorageError("browser_storage_clear_failed", "clear_session_data");
    }

    const result: BrowserStorageClearResult = {
      ...request,
      completedAtMs: Date.now(),
    };
    console.info("[BrowserStorage] 已清理 Electron Session 数据", {
      categories: result.dataCategories,
      timeRange: result.timeRange,
    });
    return result;
  }
}

export type { BrowserStorageDescriptor };
