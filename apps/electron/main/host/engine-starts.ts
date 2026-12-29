/**
 * 引擎连续启动失败的次数，记在 userData 的 engine-starts.json：连续两次没能正常启动，下一次以安全模式启动（只启用基本功能）。
 *
 * - 只有主进程亲眼看到引擎在启动途中崩溃或超时才加一；用户在启动途中退出应用、文件被系统拦下都不算。
 * - 一次正常启动成功就清零。安全模式启动成功不算，所以之后每次打开都还是安全模式，直到用户选择恢复正常启动，或应用换了版本。
 */
import { app } from "electron";
import path from "node:path";
import { loadResilient, replaceFile } from "../resilient-file.js";

const FILE_NAME = "engine-starts.json";
/** 连续失败几次之后用安全模式。 */
const SAFE_MODE_AFTER = 2;

interface Starts {
  /** 失败是在这个版本上发生的；换了版本就从头数。 */
  version: string;
  failures: number;
}

function parse(text: string): Starts {
  const value = JSON.parse(text) as Partial<Starts> | null;
  if (typeof value?.version !== "string" || !Number.isInteger(value.failures)) throw new TypeError("invalid engine starts");
  return { version: value.version, failures: value.failures as number };
}

export class EngineStarts {
  private failures: number;
  private readonly filePath: string;

  constructor(directory = app.getPath("userData"), private readonly version = app.getVersion()) {
    this.filePath = path.join(directory, FILE_NAME);
    const loaded = loadResilient(this.filePath, parse);
    this.failures = loaded.state === "ok" && loaded.value.version === version ? loaded.value.failures : 0;
  }

  /** 下一次该用安全模式。 */
  get safeMode(): boolean {
    return this.failures >= SAFE_MODE_AFTER;
  }

  failed(): void {
    this.write(this.failures + 1);
  }

  /** 正常启动成功，或用户选择恢复正常启动。 */
  reset(): void {
    if (this.failures > 0) this.write(0);
  }

  private write(failures: number): void {
    this.failures = failures;
    try {
      replaceFile(this.filePath, `${JSON.stringify({ version: this.version, failures } satisfies Starts)}\n`, 0o600);
    } catch (error) {
      // 写不下只影响下次打开应用时从几开始数，这次运行按内存里的来
      console.warn("[EngineStarts] could not save:", error);
    }
  }
}
