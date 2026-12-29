/**
 * 会被改写的小文件怎么读、怎么写。与 Rust 宿主的 `crates/atomic-write`（recover.rs）是同一套规则：
 *
 * - 坏了（内容不合格式）：原件改名为 `<文件>.corrupt.<毫秒时间戳>.bak` 留底，再从空的开始；每个文件留最近几份。
 * - 读不了（权限、被占用、磁盘错误）：文件可能是好的，不改名，这次运行也不许改写。都当成空文件的话，下一次写入就把用户的内容盖掉了。
 */
import fs from "node:fs";
import path from "node:path";
import { classifiedError } from "@shared/errors";
import type { IpcError } from "@shared/ipc/result";
import { atBoundary } from "./failure-boundary.js";

/** 每个文件留几份坏掉的原件。 */
const KEPT_BACKUPS = 3;

export type LoadedFile<T> =
  | { state: "missing" }
  | { state: "ok"; value: T }
  | { state: "recovered"; backup: string }
  | { state: "read-only"; error: IpcError<"storage/read_only"> };

/** 读 `filePath` 交给 `parse`，它抛错就是内容坏了。坏掉的文件在返回之前已经留底。 */
export function loadResilient<T>(filePath: string, parse: (text: string) => T): LoadedFile<T> {
  const readOnly = (cause: unknown): LoadedFile<T> => {
    const message = `${filePath} cannot be read, so it is left untouched: ${cause instanceof Error ? cause.message : String(cause)}`;
    console.error("[ResilientFile]", message);
    return { state: "read-only", error: classifiedError("storage/read_only", "storage", ["retry", "export_diagnostics"], { message, cause }) };
  };

  let text: string;
  try {
    text = fs.readFileSync(filePath, "utf-8");
  } catch (error) {
    return isMissing(error) ? { state: "missing" } : readOnly(error);
  }
  try {
    return { state: "ok", value: parse(text) };
  } catch (damage) {
    const backup = `${filePath}.corrupt.${Date.now()}.bak`;
    try {
      fs.renameSync(filePath, backup);
    } catch (error) {
      // 留不了底就不去盖它
      return isMissing(error) ? { state: "missing" } : readOnly(error);
    }
    // 只带错误类型：JSON 的报错会引用文件内容
    const message = `${filePath} is damaged (${damage instanceof Error ? damage.name : "unknown"}); it was kept as ${backup} and starts over empty`;
    console.error("[ResilientFile]", message);
    // 用户无感地恢复了，没有别的出口会报这件事
    atBoundary("resilient-file", classifiedError("storage/corrupt", "storage", [], { message }));
    dropOldBackups(filePath);
    return { state: "recovered", backup };
  }
}

/** 整份替换：写临时文件、刷到磁盘、改名，再刷目录。失败时原文件不变。 */
export function replaceFile(filePath: string, content: string | Uint8Array, mode: number): void {
  const dir = path.dirname(filePath);
  const nonce = `${process.pid}.${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const tempPath = path.join(dir, `.${path.basename(filePath)}.${nonce}.tmp`);
  try {
    const fd = fs.openSync(tempPath, "wx", mode);
    try {
      fs.writeFileSync(fd, content);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tempPath, filePath);
  } catch (error) {
    fs.rmSync(tempPath, { force: true });
    throw error;
  }
  syncDirectory(dir);
}

/** 把改名刷到磁盘。Windows 不能刷目录，有的文件系统也不支持；新内容已经生效，失败不算写入失败。 */
function syncDirectory(dir: string): void {
  if (process.platform === "win32") return;
  try {
    const fd = fs.openSync(dir, "r");
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // 见函数说明
  }
}

function dropOldBackups(filePath: string): void {
  const prefix = `${path.basename(filePath)}.corrupt.`;
  try {
    const dir = path.dirname(filePath);
    const times = fs
      .readdirSync(dir)
      .map((name) => (name.startsWith(prefix) && name.endsWith(".bak") ? Number(name.slice(prefix.length, -".bak".length)) : NaN))
      .filter((time) => Number.isFinite(time))
      .sort((a, b) => b - a);
    for (const time of times.slice(KEPT_BACKUPS)) fs.rmSync(path.join(dir, `${prefix}${time}.bak`), { force: true });
  } catch {
    // 清理只是省地方，失败不影响留底
  }
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}
