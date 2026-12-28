// @sentry/browser 必须与 @sentry/electron 内部依赖的版本严格一致，
// 升级 @sentry/electron 时要同步这个直接依赖，否则两边的 SDK 类型会对不上。
import { makeFetchTransport } from "@sentry/browser";
import { captureException, getClient, init, setUser } from "@sentry/electron/renderer";
import { redactEvent } from "@shared/errors";
import { appIpc } from "@shared/ipc/app";
import { call, hasDesktopBridge } from "@/lib/ipc";
import { setExceptionReporter } from "@/lib/logger";

/**
 * 渲染进程 Sentry DSN：由构建期环境变量 VITE_SENTRY_RENDERER_DSN 注入；
 * 留空时默认不上报（开源/社区自编译构建不连官方 Sentry）。
 */
function resolveRendererDsn(): string {
  const raw = import.meta.env.VITE_SENTRY_RENDERER_DSN;
  return typeof raw === "string" ? raw.trim() : "";
}

/**
 * 上报开关：必须配置 DSN，且默认只在生产构建启用；VITE_SENTRY_ENABLED=1/0 可显式覆盖，
 * 与主进程的 FTAI_SENTRY_ENABLED 对应，便于本地验证上报链路。
 */
function isCrashReportingEnabled(dsn: string): boolean {
  if (!dsn) return false;
  const override = import.meta.env.VITE_SENTRY_ENABLED;
  if (override === "1") return true;
  if (override === "0") return false;
  return import.meta.env.PROD;
}

/** 当前上报会话：多次调用共享同一份，最后一个调用方释放时才解除异常回调。 */
let reporting: { users: number; dispose: () => void } | undefined;

/**
 * 渲染进程上报入口，必须在 installFrontendLogging 之前调用。
 *
 * 渲染端有独立的 Sentry 项目与独立的 sourcemap，因此不能沿用默认 transport
 * ——它会把事件经 IPC 交给主进程，最终落到主进程项目里，符号也就对不上了。
 */
export function initRendererSentry(): () => void {
  const dsn = resolveRendererDsn();
  if (!isCrashReportingEnabled(dsn)) return () => {};
  if (reporting) return acquireReporting(reporting);

  // Electron SDK 的 init 只允许每页一次；客户端由页面持有，不随应用热替换关闭。
  // 新应用实例只重接本模块的异常上报回调，避免 SDK 拒绝二次初始化后留下已关闭的客户端。
  if (!getClient()) init({
    dsn,
    release: `ftai-desktop@${__APP_VERSION__}`,
    environment: import.meta.env.PROD ? "production" : "development",
    transport: makeFetchTransport,
    // 离开本机前最后一道：说明与报错里可能带着用户目录、网址参数和令牌
    beforeSend: redactEvent,
    // window error 与 unhandledrejection 统一由 logger 转发，这里关掉默认全局监听避免重复上报。
    integrations: (defaults) =>
      defaults.filter((integration) => integration.name !== "GlobalHandlers"),
  });
  let disposed = false;

  // 设备标识存在主进程，只能异步取；init 之后补设，早于它的事件缺 user id 可以接受。
  // 不设的话渲染层异常关联不到机器，「按 rollout 看崩溃」就只剩主进程一半数据。
  if (hasDesktopBridge()) {
    void call(appIpc.getDeviceId)
      .then((deviceId) => {
        if (!disposed && deviceId) setUser({ id: deviceId });
      })
      .catch(() => undefined);
  }

  setExceptionReporter((source, error, context) => {
    captureException(error, { tags: { source }, extra: { context } });
  });

  const owner = {
    users: 0,
    dispose() {
      disposed = true;
      setExceptionReporter(undefined);
    },
  };
  reporting = owner;
  return acquireReporting(owner);
}

function acquireReporting(owner: NonNullable<typeof reporting>): () => void {
  owner.users += 1;
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    if (--owner.users !== 0) return;
    if (reporting === owner) reporting = undefined;
    owner.dispose();
  };
}
