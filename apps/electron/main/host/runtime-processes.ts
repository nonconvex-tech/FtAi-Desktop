/**
 * 替引擎起插件进程（Electron 的 `utilityProcess`）：一方插件、用户装的插件、外部应用各在自己的进程里，安装插件的 pnpm 也是一个。
 * 引擎说起哪种、带什么环境（宿主侧 `crates/plugin-host/src/runtime.rs`），这里只管起、转它的输出、报它退出；插件协议不经过主进程，
 * 进程拿着这里转交的端口与一次性票据自己去连引擎。票据只走进程间消息，不进命令行与环境变量。
 *
 * 一个引擎一份：引擎不在了，它的插件进程随之收尾退出。
 */
import { join } from "node:path";
import { utilityProcess, type UtilityProcess } from "electron";

export type RuntimeRole = "first-party" | "third-party" | "external-app" | "package-manager";

/** 引擎请求 `runtime.start` 的参数。 */
export interface RuntimeStart {
  id: number;
  role: RuntimeRole;
  /** 连引擎用的端口与票据；pnpm 不连，没有。 */
  link: { port: number; ticket: string } | null;
  args: string[];
  cwd: string | null;
  /** 进程的全部环境变量。 */
  env: Record<string, string>;
}

export interface RuntimeProcessesOptions {
  /** 插件运行时目录（bundle.ts 的 `firstPartyTsDir`）。 */
  runtimeDir: string;
  onOutput: (id: number, data: Buffer) => void;
  /** 起来过的进程各报一次，在它的输出都报完之后。 */
  onExit: (id: number, code: number) => void;
}

/** 进程列表与崩溃记录里的名字。 */
const SERVICE_NAMES: Record<RuntimeRole, string> = {
  "first-party": "FtAi Plugins",
  "third-party": "FtAi User Plugins",
  "external-app": "FtAi External App",
  "package-manager": "FtAi Plugin Installer",
};

/** 退出之后等最后的输出读完的上限。 */
const DRAIN_MS = 500;
/** 引擎不在了之后等它们自己收尾的上限；运行时自己的时限是 2.5 秒（packages/plugin-runtime/src/runner.ts）。 */
const WIND_DOWN_MS = 3_000;

/** 用户装的插件才可能带别人签名的原生模块；一方插件与 pnpm 的进程照常要求本应用的签名。 */
function runsUserCode(role: RuntimeRole): boolean {
  return role === "third-party" || role === "external-app";
}

export function parseRuntimeStart(params: unknown): RuntimeStart {
  const start = params as Partial<RuntimeStart> | null;
  if (typeof start?.id !== "number" || typeof start.role !== "string" || !Object.hasOwn(SERVICE_NAMES, start.role)
    || !Array.isArray(start.args) || typeof start.env !== "object") {
    throw new Error("invalid runtime.start");
  }
  return start as RuntimeStart;
}

export class RuntimeProcesses {
  private readonly running = new Map<number, UtilityProcess>();

  constructor(private readonly options: RuntimeProcessesOptions) {}

  /** 起一个进程，起来后兑现。没起来时抛错，不另报退出。 */
  start({ id, role, link, args, cwd, env }: RuntimeStart): Promise<{ pid: number }> {
    const entry = join(this.options.runtimeDir, "lib", role === "package-manager" ? "pnpm.js" : "main.js");
    const child = utilityProcess.fork(entry, args, {
      env,
      ...(cwd === null ? {} : { cwd }),
      stdio: ["ignore", "pipe", "pipe"],
      serviceName: SERVICE_NAMES[role],
      allowLoadingUnsignedLibraries: runsUserCode(role),
    });
    this.running.set(id, child);
    const output = (data: Buffer): void => { this.options.onOutput(id, data); };
    const drained = [child.stdout, child.stderr].map((stream) => new Promise<void>((resolve) => {
      if (stream === null) {
        resolve();
        return;
      }
      stream.on("data", output);
      stream.once("close", resolve);
    }));
    // V8 的致命错误（如内存不足）随后就退出，原因只在这里有
    child.on("error", (type, location) => { output(Buffer.from(`${type}: ${location}\n`)); });
    return new Promise((resolve, reject) => {
      let spawned = false;
      child.once("spawn", () => {
        spawned = true;
        if (link !== null) child.postMessage({ type: "connect", ...link });
        resolve({ pid: child.pid ?? 0 });
      });
      child.once("exit", (code) => {
        this.running.delete(id);
        if (!spawned) {
          reject(new Error(`the process exited before it started (code ${String(code)})`));
          return;
        }
        const timeout = new Promise<void>((done) => { setTimeout(done, DRAIN_MS); });
        void Promise.race([Promise.all(drained), timeout]).then(() => { this.options.onExit(id, code); });
      });
    });
  }

  /** 立即强行结束。`UtilityProcess.kill` 发的是 SIGTERM，插件能拦下它。 */
  stop(id: number): void {
    const child = this.running.get(id);
    if (child === undefined) return;
    if (child.pid === undefined) child.kill();
    else {
      try {
        process.kill(child.pid, "SIGKILL");
      } catch {
        // 已经退出，退出事件随后就到
      }
    }
  }

  /** 引擎不在了：连接一断它们各自收尾退出，等它们都不在了；到时还在的强行结束。 */
  async windDown(): Promise<void> {
    const deadline = Date.now() + WIND_DOWN_MS;
    while (this.running.size > 0 && Date.now() < deadline) await new Promise((resolve) => { setTimeout(resolve, 50); });
    for (const id of this.running.keys()) this.stop(id);
  }
}
