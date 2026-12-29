/**
 * 引擎连续启动失败的次数，记在 userData 的 engine-starts.json：连续两次没能正常启动，下一次以安全模式启动（只启用基本功能）。
 *
 * - 只有主进程亲眼看到引擎在启动途中崩溃或超时才加一；用户在启动途中退出应用、文件被系统拦下都不算。
 * - 一次正常启动成功就清零。安全模式启动成功不算，所以之后每次打开都还是安全模式，直到用户选择恢复正常启动，或应用换了版本。
 * - 用户也可以自己选安全模式（引擎没问题、界面被插件弄坏时）：同样记满次数，另外记着是他选的，说明里不说成启动失败。
 */
import { app } from "electron";
import path from "node:path";
import { classifiedError } from "@shared/errors";
import { atBoundary } from "../failure-boundary.js";
import { mainLog } from "../main-log.js";
import { loadResilient, replaceFile } from "../resilient-file.js";

const FILE_NAME = "engine-starts.json";
/** 连续失败几次之后用安全模式。 */
const SAFE_MODE_AFTER = 2;

interface Starts {
  /** 失败是在这个版本上发生的；换了版本就从头数。 */
  version: string;
  failures: number;
  /** 安全模式是用户自己选的。 */
  chosen?: boolean;
}

function parse(text: string): Starts {
  const value = JSON.parse(text) as Partial<Starts> | null;
  if (typeof value?.version !== "string" || !Number.isInteger(value.failures)) throw new TypeError("invalid engine starts");
  return { version: value.version, failures: value.failures as number, chosen: value.chosen === true };
}

export class EngineStarts {
  private failures: number;
  private chosen: boolean;
  private readonly filePath: string;

  constructor(directory = app.getPath("userData"), private readonly version = app.getVersion()) {
    this.filePath = path.join(directory, FILE_NAME);
    const loaded = loadResilient(this.filePath, parse);
    const saved = loaded.state === "ok" && loaded.value.version === version ? loaded.value : undefined;
    this.failures = saved?.failures ?? 0;
    this.chosen = saved?.chosen ?? false;
  }

  /** 下一次该用安全模式。 */
  get safeMode(): boolean {
    return this.failures >= SAFE_MODE_AFTER;
  }

  /** 用安全模式是用户自己选的。 */
  get safeModeChosen(): boolean {
    return this.safeMode && this.chosen;
  }

  failed(): void {
    this.write(this.failures + 1);
  }

  /** 用户选择以安全模式启动。 */
  chooseSafeMode(): void {
    this.write(SAFE_MODE_AFTER, true);
  }

  /** 正常启动成功，或用户选择恢复正常启动。 */
  reset(): void {
    if (this.failures > 0) this.write(0);
  }

  private write(failures: number, chosen = false): void {
    this.failures = failures;
    this.chosen = chosen;
    try {
      replaceFile(this.filePath, `${JSON.stringify({ version: this.version, failures, chosen } satisfies Starts)}\n`, 0o600);
    } catch (error) {
      // 写不下只影响下次打开应用时从几开始数，这次运行按内存里的来
      mainLog("warn", "[EngineStarts] could not save:", error);
      atBoundary("engine.starts", classifiedError("storage/engine-starts", "storage", [], { cause: error, message: String(error) }));
    }
  }
}
