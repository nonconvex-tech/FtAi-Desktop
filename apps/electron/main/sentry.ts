import { app } from "electron";
import { captureException, captureMessage, init } from "@sentry/electron/main";
import { redactEvent, type ErrorCategory } from "@shared/errors";
import { getDeviceId } from "./device-id";
import { setFailureSink } from "./failure-boundary";

/** 宿主故障诊断附在事件上的上限（取末尾：未捕获异常在最后）。 */
const MAX_HOST_DIAGNOSTIC_CHARS = 16 * 1024;

/**
 * 主进程 Sentry DSN：由构建期环境变量（FTAI_SENTRY_MAIN_DSN / FTAI_SENTRY_DSN）注入，
 * 也可在运行时以同名环境变量覆盖；留空时默认不上报（开源/社区自编译构建不连官方 Sentry）。
 */
function resolveMainDsn(): string {
  const runtime = (process.env.FTAI_SENTRY_MAIN_DSN || process.env.FTAI_SENTRY_DSN || "").trim();
  if (runtime) return runtime;
  return typeof __FTAI_SENTRY_DSN__ === "string" ? __FTAI_SENTRY_DSN__.trim() : "";
}

/**
 * 上报开关：必须配置 DSN，且默认只在打包版启用，避免开发期噪音；
 * FTAI_SENTRY_ENABLED=1/0 可显式覆盖，用于本地验证上报链路。
 */
export function isCrashReportingEnabled(): boolean {
  if (!resolveMainDsn()) return false;
  const override = process.env.FTAI_SENTRY_ENABLED;
  if (override === "1") return true;
  if (override === "0") return false;
  return app.isPackaged;
}

/**
 * 主进程与渲染进程必须共用同一 release，否则 sourcemap 对不上。
 * 版本号由构建脚本注入，与 sourcemap 上传时用的 package.json 版本严格同源。
 */
export function getSentryRelease(): string {
  return `ftai-desktop@${__APP_VERSION__}`;
}

export function getSentryEnvironment(): string {
  return app.isPackaged ? "production" : "development";
}

/**
 * 主进程上报入口，必须在其他初始化之前调用，但要在设好应用内部名之后：
 * 默认集成会接管 Electron crashReporter，主/渲染/GPU 进程的原生崩溃都由它捕获；它与设备标识都会读 userData，
 * 而 Electron 第一次取 userData 就把目录定下来（index.ts）。
 */
export function initMainSentry(): void {
  const dsn = resolveMainDsn();
  if (!dsn || !isCrashReportingEnabled()) return;
  init({
    dsn,
    release: getSentryRelease(),
    environment: getSentryEnvironment(),
    // 设备标识同时是灰度分桶的输入，带上它才能按 rollout 看崩溃分布。
    // 渲染进程要单独设一次，否则渲染层的异常关联不到同一台机器。
    initialScope: { user: { id: getDeviceId() } },
    // 离开本机前最后一道：说明与报错里可能带着用户目录、网址参数和令牌
    beforeSend: redactEvent,
  });
  setFailureSink((error, failure) => {
    captureException(error, {
      tags: { operation: failure.diagnostic.operation, category: failure.category, code: failure.code },
      extra: { diagnostic: JSON.stringify(failure.diagnostic) },
    });
  });
}

export interface ReportHostFailureOptions {
  tags?: Record<string, string>;
  fingerprint?: string[];
}

/** 宿主启动失败或运行中退出（对应旧版 Rust 服务的 panic 上报）；诊断是宿主自报的错误或 stderr 末尾。 */
export function reportHostFailure(category: ErrorCategory, message: string, diagnostic: string, options?: ReportHostFailureOptions): void {
  if (!isCrashReportingEnabled()) return;
  captureMessage(`host failed: ${message}`, {
    level: "fatal",
    tags: { process: "host", category, ...options?.tags },
    ...(options?.fingerprint ? { fingerprint: options.fingerprint } : {}),
    extra: { diagnostic: diagnostic.slice(-MAX_HOST_DIAGNOSTIC_CHARS) },
  });
}

/**
 * 生命线页自己的进程没了：它是别的都坏了时的退路，它也坏了用户就看不到说明。进程崩溃的转储由默认集成另外捕获，这里补上是哪一页、
 * 因为什么（被系统结束、没能拉起时没有转储）。
 */
export function reportLifelineGone(reason: string, exitCode: number): void {
  if (!isCrashReportingEnabled()) return;
  captureMessage(`lifeline page is gone: ${reason}`, {
    level: "fatal",
    tags: { process: "lifeline", category: "unknown" satisfies ErrorCategory, lifeline_exit_reason: reason },
    fingerprint: ["lifeline-gone", reason],
    extra: { exitCode },
  });
}
