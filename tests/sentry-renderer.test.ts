import { afterEach, expect, test, vi } from "vitest";

const initMock = vi.fn();
const captureExceptionMock = vi.fn();
const getClientMock = vi.fn();
const fetchTransportMarker = vi.fn();

vi.mock("@sentry/electron/renderer", () => ({
  init: (options: unknown) => initMock(options),
  captureException: (error: unknown, hint: unknown) => captureExceptionMock(error, hint),
  getClient: () => getClientMock(),
}));

vi.mock("@sentry/browser", () => ({
  makeFetchTransport: fetchTransportMarker,
}));

async function loadModules() {
  vi.resetModules();
  const logger = await import("@/lib/logger.ts");
  const sentry = await import("@/lib/sentry.ts");
  return { logger, sentry };
}

afterEach(() => {
  vi.unstubAllEnvs();
  initMock.mockClear();
  captureExceptionMock.mockClear();
  getClientMock.mockReset();
});

const TEST_RENDERER_DSN = "https://public@sentry.example.com/123456";

test("开发构建默认不初始化上报", async () => {
  vi.stubEnv("VITE_SENTRY_RENDERER_DSN", TEST_RENDERER_DSN);
  const { sentry } = await loadModules();
  sentry.initRendererSentry();
  expect(initMock).not.toHaveBeenCalled();
});

test("未配置 DSN 时即使显式开启也不初始化上报", async () => {
  vi.stubEnv("VITE_SENTRY_ENABLED", "1");
  vi.stubEnv("VITE_SENTRY_RENDERER_DSN", "");
  const { sentry } = await loadModules();
  sentry.initRendererSentry();
  expect(initMock).not.toHaveBeenCalled();
});

test("VITE_SENTRY_ENABLED=0 显式关闭上报", async () => {
  vi.stubEnv("VITE_SENTRY_RENDERER_DSN", TEST_RENDERER_DSN);
  vi.stubEnv("VITE_SENTRY_ENABLED", "0");
  const { sentry } = await loadModules();
  sentry.initRendererSentry();
  expect(initMock).not.toHaveBeenCalled();
});

test("同一代共享上报回调，最后一次释放撤销回调，重挂复用页面的 SDK 客户端", async () => {
  vi.stubEnv("VITE_SENTRY_RENDERER_DSN", TEST_RENDERER_DSN);
  vi.stubEnv("VITE_SENTRY_ENABLED", "1");
  const { sentry, logger } = await loadModules();
  const first = sentry.initRendererSentry();
  getClientMock.mockReturnValue({});
  const second = sentry.initRendererSentry();
  expect(initMock).toHaveBeenCalledTimes(1);
  const bridge = new logger.FrontendLoggerBridge({ isTauriRuntime: () => false });
  first();
  first();
  bridge.captureException("vue", new Error("still reporting"), "test");
  expect(captureExceptionMock).toHaveBeenCalledTimes(1);
  second();
  bridge.captureException("vue", new Error("released"), "test");
  expect(captureExceptionMock).toHaveBeenCalledTimes(1);
  const next = sentry.initRendererSentry();
  second();
  bridge.captureException("vue", new Error("next"), "test");
  expect(captureExceptionMock).toHaveBeenCalledTimes(2);
  expect(initMock).toHaveBeenCalledTimes(1);
  next();
});

test("启用后直发渲染端 DSN，并关掉与 logger 重复的全局监听", async () => {
  vi.stubEnv("VITE_SENTRY_RENDERER_DSN", TEST_RENDERER_DSN);
  vi.stubEnv("VITE_SENTRY_ENABLED", "1");
  const { sentry } = await loadModules();
  sentry.initRendererSentry();

  expect(initMock).toHaveBeenCalledTimes(1);
  const options = initMock.mock.calls[0]?.[0] as {
    dsn: string;
    transport: unknown;
    integrations: (defaults: Array<{ name: string }>) => Array<{ name: string }>;
  };
  // 默认 transport 会把事件经 IPC 交给主进程，从而落到主进程的项目里。
  expect(options.transport).toBe(fetchTransportMarker);
  expect(options.dsn).toBe(TEST_RENDERER_DSN);
  expect(
    options.integrations([{ name: "GlobalHandlers" }, { name: "Breadcrumbs" }]),
  ).toEqual([{ name: "Breadcrumbs" }]);
});

test("三类前端异常都经 logger 转发上报，并且只报一次", async () => {
  vi.stubEnv("VITE_SENTRY_RENDERER_DSN", TEST_RENDERER_DSN);
  vi.stubEnv("VITE_SENTRY_ENABLED", "1");
  const { logger, sentry } = await loadModules();
  sentry.initRendererSentry();

  const bridge = new logger.FrontendLoggerBridge({
    transport: async () => {},
    isTauriRuntime: () => false,
  });
  const error = new Error("boom");
  bridge.captureException("vue", error, "Unhandled Vue error (render)");
  bridge.captureException("windowError", error, "Unhandled window error");

  expect(captureExceptionMock).toHaveBeenCalledTimes(1);
  expect(captureExceptionMock.mock.calls[0]?.[0]).toBe(error);
  expect(captureExceptionMock.mock.calls[0]?.[1]).toMatchObject({
    tags: { source: "vue" },
  });
});

test("logger.error / console.error 也上报，与全局钩子共用去重", async () => {
  vi.stubEnv("VITE_SENTRY_RENDERER_DSN", TEST_RENDERER_DSN);
  vi.stubEnv("VITE_SENTRY_ENABLED", "1");
  const { logger, sentry } = await loadModules();
  sentry.initRendererSentry();

  const bridge = new logger.FrontendLoggerBridge({
    transport: async () => {},
    isTauriRuntime: () => false,
    console: { log() {}, debug() {}, info() {}, warn() {}, error() {} } as unknown as Console,
  });

  // 上下文对象第一层里的 Error 会被挑出来作为上报对象，整条日志文本作为 context。
  const nested = new Error("An object could not be cloned.");
  bridge.write("error", "logger", ["[approval-flow] response failed", { requestId: 0, error: nested }]);
  expect(captureExceptionMock).toHaveBeenCalledTimes(1);
  expect(captureExceptionMock.mock.calls[0]?.[0]).toBe(nested);
  expect(captureExceptionMock.mock.calls[0]?.[1]).toMatchObject({
    tags: { source: "logger" },
    extra: { context: expect.stringContaining("[approval-flow] response failed") },
  });

  // 同一实例随后被全局钩子接住不重复上报。
  bridge.captureException("unhandledRejection", nested, "Unhandled promise rejection");
  expect(captureExceptionMock).toHaveBeenCalledTimes(1);

  // console.error 同样上报；纯文本回退为序列化后的字符串。
  bridge.write("error", "console", ["plain failure", 42]);
  expect(captureExceptionMock).toHaveBeenCalledTimes(2);
  expect(captureExceptionMock.mock.calls[1]?.[0]).toBe("plain failure 42");
  expect(captureExceptionMock.mock.calls[1]?.[1]).toMatchObject({ tags: { source: "console" } });

  // warn 及以下不上报。
  bridge.write("warn", "logger", [new Error("just a warning")]);
  expect(captureExceptionMock).toHaveBeenCalledTimes(2);
});
