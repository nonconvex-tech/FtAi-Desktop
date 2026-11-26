import fs from "node:fs";
import path from "node:path";
import { app } from "electron";
import { FIRST_VERSION_PREFERENCE_KEY } from "@shared/first-version";

export const PREFERENCES_FILE_NAME = "preferences.json";
const PRIVATE_DIRECTORY_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;

function ensurePrivateDirectory(dirPath: string): void {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true, mode: PRIVATE_DIRECTORY_MODE });
  }
}

/**
 * 旧版的偏好键到新键：新版把它们改存在功能模块的偏好里（`feature:<功能 id>:`），功能只读得到自己前缀下的键。
 * 正式版新旧两版共用这个文件，读入时把旧键的值复制给还没有值的新键；旧键原样保留，回退旧版照常可用。
 * 新键已经有值（用户在新版里改过，或之前已复制过）时不动，所以只在第一次读到旧值时生效一次。
 */
const RENAMED_KEYS: ReadonlyArray<readonly [legacy: string, current: string]> = [
  ["updater:auto-download", "feature:update:auto-download"],
  ["updater:channel", "feature:update:channel"],
];

/**
 * 把旧键的值复制给还没有值的新键。
 * @returns 是否复制了任何一个（复制了就要落盘）。
 */
export function copyRenamedKeys(cache: Record<string, unknown>): boolean {
  let copied = false;
  for (const [legacy, current] of RENAMED_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(cache, legacy) || Object.prototype.hasOwnProperty.call(cache, current)) continue;
    cache[current] = cache[legacy];
    copied = true;
  }
  return copied;
}

/**
 * PreferencesStore
 * 基于 userData/preferences.json 的原子文件持久化与内存缓存管理
 */
export class PreferencesStore {
  private customUserDataDir?: string;
  private cache: Record<string, unknown> | null = null;
  /** 本进程第一次读入前文件是否已在磁盘上；之后的写入会建出文件，所以只在第一次读入时取值。 */
  private existedBeforeLoad = false;

  constructor(customUserDataDir?: string) {
    this.customUserDataDir = customUserDataDir;
  }

  private getUserDataDir(): string {
    return this.customUserDataDir || app.getPath("userData");
  }

  private getFilePath(): string {
    const userDataDir = this.getUserDataDir();
    ensurePrivateDirectory(userDataDir);
    return path.join(userDataDir, PREFERENCES_FILE_NAME);
  }

  /**
   * 初始化并加载缓存
   */
  private load(): Record<string, unknown> {
    if (this.cache !== null) {
      return this.cache;
    }

    const filePath = this.getFilePath();
    this.existedBeforeLoad = fs.existsSync(filePath);
    if (!this.existedBeforeLoad) {
      this.cache = {};
      return this.cache;
    }

    try {
      const raw = fs.readFileSync(filePath, "utf-8");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        this.cache = parsed as Record<string, unknown>;
        // 立即落盘：只复制一次，之后旧版里再改旧键不会盖掉新版的值（同其他导入项「导入后以新版为准」）
        if (copyRenamedKeys(this.cache)) this.persist();
      } else {
        this.cache = {};
      }
    } catch (error) {
      console.error("[PreferencesStore] 读取 preferences.json 失败，重置为空缓存:", error);
      this.cache = {};
    }

    return this.cache;
  }

  /**
   * 原子落盘保存
   */
  private persist(): void {
    const filePath = this.getFilePath();
    const dir = path.dirname(filePath);
    ensurePrivateDirectory(dir);

    const nonce = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const tempPath = path.join(dir, `.preferences.${process.pid}.${nonce}.tmp`);
    const raw = JSON.stringify(this.cache || {}, null, 2);

    try {
      const fd = fs.openSync(
        tempPath,
        fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC,
        PRIVATE_FILE_MODE
      );
      fs.writeFileSync(fd, raw, "utf-8");
      fs.fsyncSync(fd);
      fs.closeSync(fd);

      fs.renameSync(tempPath, filePath);
    } catch (error) {
      try {
        if (fs.existsSync(tempPath)) {
          fs.unlinkSync(tempPath);
        }
      } catch {
        // 忽略临时文件删除异常
      }
      throw error;
    }
  }

  get<T>(key: string, fallback: T): T {
    const cache = this.load();
    if (Object.prototype.hasOwnProperty.call(cache, key)) {
      return cache[key] as T;
    }
    return fallback;
  }

  set<T>(key: string, value: T, requireCommit = false): void {
    const cache = this.load();
    if (requireCommit) {
      // 待发输入在失败时仍由原持有者保留；不能让未提交值留在 Main 缓存并被后续偏好顺带写出。
      this.cache = { ...cache, [key]: value };
      try { this.persist(); }
      catch (error) { this.cache = cache; throw error; }
      return;
    }
    cache[key] = value;
    this.persist();
  }

  remove(key: string): void {
    const cache = this.load();
    if (Object.prototype.hasOwnProperty.call(cache, key)) {
      delete cache[key];
      this.persist();
    }
  }

  /**
   * 记下这台机器开始使用 FtAi 的版本（见 FIRST_VERSION_PREFERENCE_KEY），已有值时不动。
   * 文件在本进程读入前就存在，说明更早的版本用过这台机器（0.12 起新旧版共用这个文件），那些版本不记这个键，统一记 "0"；
   * 文件不存在才是全新安装，记当前版本。读坏的文件也算存在过：用户不是新装的。
   */
  recordFirstVersion(version: string): void {
    const cache = this.load();
    if (Object.prototype.hasOwnProperty.call(cache, FIRST_VERSION_PREFERENCE_KEY)) return;
    this.set(FIRST_VERSION_PREFERENCE_KEY, this.existedBeforeLoad ? "0" : version);
  }

  keys(): string[] {
    const cache = this.load();
    return Object.keys(cache);
  }

  getAll(): Record<string, unknown> {
    const cache = this.load();
    return { ...cache };
  }

  /** 首次迁移时以已验证快照重建文件，禁止继承旧过渡版写入的污染内容。 */
  replaceAll(preferences: Record<string, unknown>): void {
    this.cache = { ...preferences };
    this.persist();
  }

  clear(): void {
    this.replaceAll({});
  }
}
