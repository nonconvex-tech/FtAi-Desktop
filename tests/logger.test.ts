import { test, expect } from "vitest";
import {
  FrontendLoggerBridge,
  serializeLogArguments,
  type FrontendLogEntry,
} from "@/lib/logger.ts";

function createConsoleRecorder() {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const recorder = Object.fromEntries(
    ["log", "debug", "info", "warn", "error"].map((method) => [
      method,
      (...args: unknown[]) => calls.push({ method, args }),
    ]),
  ) as unknown as Console;
  return { recorder, calls };
}

function createBridge(
  transport: (entries: FrontendLogEntry[]) => Promise<void>,
  options: ConstructorParameters<typeof FrontendLoggerBridge>[0] = {},
) {
  const { recorder, calls } = createConsoleRecorder();
  const bridge = new FrontendLoggerBridge({
    transport,
    isTauriRuntime: () => true,
    console: recorder,
    flushDelayMs: 60_000,
    ...options,
  });
  return { bridge, recorder, calls };
}

test("热替换的新 bridge 在旧 wrapper 撤销后安装，不继续调用旧 bridge", async () => {
  const { recorder, calls } = createConsoleRecorder();
  const oldBatches: FrontendLogEntry[][] = [];
  const newBatches: FrontendLogEntry[][] = [];
  const previous = new FrontendLoggerBridge({ console: recorder, isTauriRuntime: () => true, transport: async entries => { oldBatches.push(entries); } });
  previous.installConsoleForwarding(recorder);
  // 模拟模块先求值、旧插件随后撤销、新插件最后挂载的加载顺序。
  const next = new FrontendLoggerBridge({ console: recorder, isTauriRuntime: () => true, transport: async entries => { newBatches.push(entries); } });
  previous.dispose();
  next.installConsoleForwarding(recorder);
  next.write("info", "logger", ["once"]);
  await next.flush();
  await previous.flush();
  expect(calls).toEqual([{ method: "info", args: ["once"] }]);
  expect(newBatches.flat().map(entry => entry.message)).toEqual(["once"]);
  expect(oldBatches).toEqual([]);
  next.dispose();
});

test("序列化 Error、BigInt、循环引用和异常 getter 时不会抛错", () => {
  const cyclic: Record<string, unknown> = { bigint: 42n };
  cyclic.self = cyclic;
  Object.defineProperty(cyclic, "broken", {
    enumerable: true,
    get() {
      throw new Error("getter failed");
    },
  });
  const error = new Error("boom", { cause: cyclic });

  const message = serializeLogArguments(["failure", error, cyclic]);

  expect(message).toMatch(/^failure /);
  expect(message).toMatch(/boom/);
  expect(message).toMatch(/42n/);
  expect(message).toMatch(/Circular/);
  expect(message).toMatch(/Property access failed/);
});

test("序列化结果遵守长度上限并避免拆开 UTF-16 代理对", () => {
  const message = serializeLogArguments(["😀".repeat(20)], 12);

  expect(message.length <= 12).toBeTruthy();
  expect(message.endsWith("…")).toBeTruthy();
  expect(message).not.toMatch(/\ud800|\udbff$/u);
});

test("重复引用不会被误报为循环引用", () => {
  const shared = { value: 1 };
  const message = serializeLogArguments([{ first: shared, second: shared }, shared]);

  expect(message).not.toMatch(/Circular/);
  expect(message).toBe('{"first":{"value":1},"second":{"value":1}} {"value":1}');
});

test("队列按批次发送并报告被容量限制丢弃的日志", async () => {
  const batches: FrontendLogEntry[][] = [];
  const { bridge } = createBridge(async (entries) => {
    batches.push(entries);
  }, { queueLimit: 2, batchSize: 2 });

  bridge.write("info", "logger", ["first"]);
  bridge.write("debug", "logger", ["second"]);
  bridge.write("warn", "logger", ["third"]);
  await bridge.flush();

  expect(batches.map((batch) => batch.map((entry) => entry.message))).toStrictEqual([
      ["1 frontend log entries were dropped because the queue was full", "second"],
      ["third"],
    ]);
  bridge.dispose();
});

test("默认批次大小始终低于 Rust command 的 100 条上限", async () => {
  const batches: FrontendLogEntry[][] = [];
  const { bridge } = createBridge(async (entries) => {
    batches.push(entries);
  });

  for (let index = 0; index < 101; index += 1) {
    bridge.write("info", "logger", [`entry-${index}`]);
  }
  await bridge.flush();

  expect(batches.map((batch) => batch.length)).toStrictEqual([50, 50, 1]);
  expect(batches.every((batch) => batch.length <= 100)).toBeTruthy();
  bridge.dispose();
});

test("error 日志不等待定时器并在微任务中立即刷新", async () => {
  let resolveDelivery: (() => void) | undefined;
  const delivered = new Promise<void>((resolve) => {
    resolveDelivery = resolve;
  });
  const batches: FrontendLogEntry[][] = [];
  const { bridge } = createBridge(async (entries) => {
    batches.push(entries);
    resolveDelivery?.();
  });

  bridge.write("error", "logger", ["urgent"]);
  await delivered;

  expect(batches.length).toBe(1);
  expect(batches[0][0].message).toBe("urgent");
  bridge.dispose();
});

test("console 转发安装幂等，保留原始输出且只转发一次", async () => {
  const batches: FrontendLogEntry[][] = [];
  const { bridge, recorder, calls } = createBridge(async (entries) => {
    batches.push(entries);
  });

  const firstCleanup = bridge.installConsoleForwarding(recorder);
  const wrappedLog = recorder.log;
  const secondCleanup = bridge.installConsoleForwarding(recorder);
  expect(recorder.log).toBe(wrappedLog);
  expect(firstCleanup).toBe(secondCleanup);

  recorder.log("hello", { value: 1 });
  await bridge.flush();

  expect(calls.filter((call) => call.method === "log").length).toBe(1);
  expect(batches.flat().length).toBe(1);
  expect(batches[0][0].level).toBe("info");
  expect(batches[0][0].source).toBe("console");
  expect(batches[0][0].message).toBe('hello {"value":1}');
  bridge.dispose();
});

test("React 应用日志与全局错误入口按同一个 Error 实例去重", async () => {
  const entries: FrontendLogEntry[] = [];
  const { bridge } = createBridge(async batch => { entries.push(...batch); });
  const error = new Error("render failed");
  bridge.captureException("logger", error, "Unhandled render error");
  bridge.captureException("windowError", error, "Unhandled window error");
  await bridge.flush();
  expect(entries).toHaveLength(1);
  expect(entries[0].source).toBe("logger");
  expect(entries[0].message).toMatch(/render failed/);
  bridge.dispose();
});

test("IPC 失败不会递归入队，恢复后再次失败会重新提示", async () => {
  let shouldFail = true;
  const delivered: FrontendLogEntry[] = [];
  const { bridge, calls } = createBridge(async (entries) => {
    if (shouldFail) throw new Error("IPC unavailable");
    delivered.push(...entries);
  });

  bridge.write("info", "logger", ["first"]);
  await bridge.flush();
  bridge.write("info", "logger", ["second"]);
  await bridge.flush();
  expect(calls.filter((call) => call.method === "warn").length).toBe(1);

  shouldFail = false;
  bridge.write("info", "logger", ["recovered"]);
  await bridge.flush();
  expect(delivered.map((entry) => entry.message)).toStrictEqual(["recovered"]);

  shouldFail = true;
  bridge.write("info", "logger", ["failed again"]);
  await bridge.flush();

  expect(calls.filter((call) => call.method === "warn").length).toBe(2);
  bridge.dispose();
});
