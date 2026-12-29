/**
 * 一个 Rust 宿主进程（引擎），主进程的直接子进程：以 `--managed` 拉起，经它的 stdin、stdout 通信，每行一条 JSON（宿主侧
 * `apps/rust-host/crates/host/src/broker.rs`，消息的顺序与含义写在那里）。这里只管一个进程从拉起到退出，什么时候起、起不来怎么办见
 * host-manager.ts。
 *
 * 引擎跟着主进程：主进程不论怎么没的，引擎的 stdin 随之读到结尾，它自己收尾退出。
 */
import { spawn, type ChildProcess } from "node:child_process";
import { statSync } from "node:fs";
import { basename } from "node:path";
import { createInterface } from "node:readline";
import { classifiedError, redact } from "@shared/errors";
import type { SafeModeFeature } from "@shared/ipc/lifeline";
import { atBoundary } from "../failure-boundary";
import { mainLog } from "../main-log";

/** 与引擎之间的约定的版本，只跟同一版的引擎一起工作（broker.rs 的 `SHELL_API_VERSION`）。 */
export const SHELL_API_VERSION = 4;

/** 引擎发来的通知。 */
export type EngineEvent =
  | { event: "hello"; shellApiVersion: number; appVersion: string | null }
  /** 数据目录还被上一个宿主占着，正在等它退出。它已经撤了登记时说不出是谁，`pid` 为 null。 */
  | { event: "waiting"; pid: number | null; version: string | null }
  /** 另一份安装在用数据目录，没动它；引擎随即退出。 */
  | { event: "occupied"; pid: number; executable: string; version: string | null }
  /** 占着数据目录的后台服务一直没退出，也没能强行结束它；引擎随即退出。 */
  | { event: "busy"; message: string }
  /** `endpoint` 是页面连的宿主协议地址，带令牌与页面的票据；`disabled` 是安全模式下停用的功能。 */
  | { event: "ready"; endpoint: string; disabled: SafeModeFeature[] }
  /** 插件都启动完了。 */
  | { event: "started" }
  /** 有人请引擎退出（命令行的停止、另一份安装确认接管）或重启：引擎跟着应用，由主进程退出整个应用，重启时再打开。 */
  | { event: "stopRequested"; restart: boolean }
  /** 立即结束一个插件进程（runtime-processes.ts）。 */
  | { event: "runtimeStop"; id: number }
  | { event: "fatal"; message: string; diagnostic: string };

export type EngineFrame = { kind: "event"; event: EngineEvent } | { kind: "request"; id: number; method: string; params: unknown };

export interface EngineExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** 没能拉起时的错误，如被系统拦下（Windows 上的 `spawn UNKNOWN`）、文件缺失。 */
  spawnError?: { code: string | undefined; message: string; diagnostic: string };
  /** stderr 末尾。引擎装上日志之后的都在日志里，这里只有它来不及记的。 */
  stderr: string;
}

export interface EngineProcessOptions {
  binary: string;
  args: readonly string[];
  env: NodeJS.ProcessEnv;
  onEvent: (event: EngineEvent) => void;
  /** 只调一次，之后不再有别的回调。 */
  onExit: (exit: EngineExit) => void;
  onStderr: (line: string) => void;
  /** 引擎的请求。抛错时把说明交给引擎。 */
  answer: (method: string, params: unknown) => Promise<unknown>;
}

const MAX_STDERR_CHARS = 64 * 1024;
/** 退出之后等 stdout、stderr 读完的时间：留在后台的孙进程可能还占着 stderr。 */
const DRAIN_MS = 500;

export type ShutdownMode = "graceful" | "abort";

/** 解析引擎写在 stdout 上的一行；不是合法的帧时为 undefined。 */
export function parseEngineFrame(line: string): EngineFrame | undefined {
  let frame: unknown;
  try {
    frame = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!isRecord(frame)) return undefined;
  if (typeof frame.id === "number") {
    return typeof frame.method === "string" ? { kind: "request", id: frame.id, method: frame.method, params: frame.params } : undefined;
  }
  const event = readEvent(frame.event, isRecord(frame.params) ? frame.params : {});
  return event && { kind: "event", event };
}

function readEvent(name: unknown, params: Record<string, unknown>): EngineEvent | undefined {
  const text = (key: string): string | null => (typeof params[key] === "string" ? params[key] : null);
  const { pid } = params;
  switch (name) {
    case "hello":
      return typeof params.shellApiVersion === "number"
        ? { event: name, shellApiVersion: params.shellApiVersion, appVersion: text("appVersion") }
        : undefined;
    case "waiting":
      return { event: name, pid: typeof pid === "number" ? pid : null, version: text("version") };
    case "occupied":
      return typeof pid === "number" ? { event: name, pid, executable: text("executable") ?? "", version: text("version") } : undefined;
    case "busy":
      return { event: name, message: text("message") ?? "" };
    case "ready": {
      const url = text("url");
      const ticket = text("ticket");
      if (url === null || ticket === null || !URL.canParse(url)) return undefined;
      const endpoint = new URL(url);
      endpoint.searchParams.set("desktopTicket", ticket);
      return { event: name, endpoint: endpoint.toString(), disabled: readFeatures(params.disabled) };
    }
    case "started":
      return { event: name };
    case "stopRequested":
      return { event: name, restart: params.restart === true };
    case "runtimeStop":
      return typeof params.id === "number" ? { event: name, id: params.id } : undefined;
    case "fatal":
      return { event: name, message: text("message") ?? "", diagnostic: text("diagnostic") ?? "" };
    default:
      return undefined;
  }
}

function readFeatures(value: unknown): SafeModeFeature[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isRecord).flatMap(({ zhCN, enUS }) => (typeof zhCN === "string" && typeof enUS === "string" ? [{ zhCN, enUS }] : []));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export class EngineProcess {
  private readonly child: ChildProcess | undefined;
  private stderr = "";
  private exited = false;

  constructor(private readonly options: EngineProcessOptions) {
    // 不加 detached：Windows 上它会让引擎没有控制台，引擎再起的控制台程序各弹一个窗口。
    // Windows 上被系统拦下时会同步抛错而不是发 error 事件，两种都要接
    try {
      this.child = spawn(options.binary, options.args, { env: options.env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    } catch (error) {
      queueMicrotask(() => { this.finish({ code: null, signal: null, spawnError: spawnFailure(options.binary, error) }); });
      return;
    }
    this.listen(this.child);
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  welcome(): void {
    this.send({ event: "welcome", params: {} });
  }

  /** 版本对不上：引擎不碰数据目录，随即退出。 */
  refuse(): void {
    this.send({ event: "refuse", params: {} });
  }

  /** 请引擎收尾退出。`graceful` 先等在跑的对话最多 `deadlineMs`，`abort` 立即中止它们。 */
  shutdown(mode: ShutdownMode, deadlineMs = 0): void {
    this.send({ event: "shutdown", params: { mode, deadlineMs } });
  }

  /** 一个插件进程写出的一段。 */
  runtimeOutput(id: number, data: Buffer): void {
    this.send({ event: "runtimeOutput", params: { id, data: data.toString("base64") } });
  }

  runtimeExited(id: number, code: number): void {
    this.send({ event: "runtimeExited", params: { id, code } });
  }

  /** 立即强行结束。它起的进程由 {@link reapEngine} 收拾。 */
  kill(): void {
    this.child?.kill("SIGKILL");
  }

  private listen(child: ChildProcess): void {
    child.once("error", (error) => {
      // 起来之后的 error 事件是发信号之类失败，进程还在
      if (child.pid === undefined) this.finish({ code: null, signal: null, spawnError: spawnFailure(this.options.binary, error) });
    });
    child.stdin?.on("error", () => {
      // 引擎已经退出，写不进去；退出事件随后就到
    });
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    if (child.stdout) createInterface({ input: child.stdout, terminal: false }).on("line", (line) => { this.receive(line); });
    if (child.stderr) {
      createInterface({ input: child.stderr, terminal: false }).on("line", (line) => {
        if (this.exited || !line.trim()) return;
        this.stderr = `${this.stderr}${line}\n`.slice(-MAX_STDERR_CHARS);
        this.options.onStderr(line);
      });
    }
    // `exit` 可能先于最后几行到达（如 fatal），等管道也读完
    child.once("exit", (code, signal) => {
      const drained = setTimeout(() => { this.finish({ code, signal }); }, DRAIN_MS);
      child.once("close", () => {
        clearTimeout(drained);
        this.finish({ code, signal });
      });
    });
  }

  private receive(line: string): void {
    if (this.exited || !line.trim()) return;
    const frame = parseEngineFrame(line);
    if (frame === undefined) {
      // 主进程与引擎是同一个安装包里的一套，读不懂就是坏了
      // 帧里可能带着宿主协议的令牌
      const message = `[EngineProcess] the engine sent an invalid frame: ${redact(line.slice(0, 200))}`;
      mainLog("error", message);
      atBoundary("engine.frame", classifiedError("engine/invalid-frame", "engine", [], { message }));
      this.kill();
    } else if (frame.kind === "event") {
      this.options.onEvent(frame.event);
    } else {
      this.options.answer(frame.method, frame.params).then(
        (result) => { this.send({ id: frame.id, result: result ?? null }); },
        (error: unknown) => { this.send({ id: frame.id, error: failureOf(error) }); },
      );
    }
  }

  private send(frame: unknown): void {
    const stdin = this.child?.stdin;
    if (this.exited || !stdin?.writable) return;
    stdin.write(`${JSON.stringify(frame)}\n`);
  }

  private finish(exit: Omit<EngineExit, "stderr">): void {
    if (this.exited) return;
    this.exited = true;
    this.options.onExit({ ...exit, stderr: this.stderr.trim() });
  }
}

/**
 * 引擎异常退出之后，结束它没来得及结束的进程（模型在跑的命令、终端、插件的子进程）。Windows 上系统已经随引擎一起结束了它们。
 * 失败不影响后面的事：下一个引擎启动时会再清理一次。
 */
export function reapEngine(binary: string, env: NodeJS.ProcessEnv): Promise<void> {
  if (process.platform === "win32") return Promise.resolve();
  return new Promise((resolve) => {
    const child = spawn(binary, ["--reap"], { env, stdio: "ignore", timeout: 10_000 });
    child.once("error", (error) => {
      mainLog("warn", `[EngineProcess] could not clean up after the engine: ${error.message}`);
      resolve();
    });
    child.once("exit", () => { resolve(); });
  });
}

/** 有错误码的带上，引擎据此分清情形。 */
function failureOf(error: unknown): { message: string; code?: string } {
  const message = error instanceof Error ? error.message : String(error);
  return isRecord(error) && typeof error.code === "string" ? { message, code: error.code } : { message };
}

/** 说明里只带可执行文件的名字、在不在、多大：分得出被拦下与文件缺失、损坏，不带用户目录。 */
function spawnFailure(binary: string, error: unknown): NonNullable<EngineExit["spawnError"]> {
  const { code, errno } = isRecord(error) ? error : {};
  let file: string;
  try {
    file = `size=${String(statSync(binary).size)}`;
  } catch (statError) {
    file = `missing (${isRecord(statError) ? String(statError.code) : "unknown"})`;
  }
  const message = error instanceof Error ? error.message : String(error);
  return {
    code: typeof code === "string" ? code : undefined,
    message,
    diagnostic: [
      `binary=${basename(binary)} ${file} platform=${process.platform} arch=${process.arch}`,
      `code=${String(code)} errno=${String(errno)}`,
      message,
    ].join("\n"),
  };
}
