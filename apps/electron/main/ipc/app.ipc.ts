import { homedir } from "node:os";
import { app } from "electron";
import { appIpc } from "@shared/ipc/app";
import { getDeviceId } from "../device-id";
import { handle } from "./handle";

/**
 * 解析是否允许免登录跳过欢迎页：
 * 运行时 `FTAI_ALLOW_SKIP_LOGIN`（1/true 开、0/false 关）优先于构建期默认值，
 * 由主进程直接读取，避免后台常驻 Rust 宿主不重启导致环境变量不生效。
 */
export function resolveAllowSkipLogin(
  buildDefault: boolean = typeof __FTAI_ALLOW_SKIP_LOGIN__ === "boolean" ? __FTAI_ALLOW_SKIP_LOGIN__ : true,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const raw = env.FTAI_ALLOW_SKIP_LOGIN?.trim().toLowerCase();
  if (raw === "1" || raw === "true") return true;
  if (raw === "0" || raw === "false") return false;
  return buildDefault;
}

export function registerAppIpc(): void {
  handle(appIpc.getVersion, () => app.getVersion());

  // 渲染进程的 Sentry 用它设 user id，与主进程保持同一台机器。
  handle(appIpc.getDeviceId, () => getDeviceId());

  handle(appIpc.getHomeDirectory, () => homedir());

  handle(appIpc.getAuthPolicy, () => ({
    allowSkipLogin: resolveAllowSkipLogin(),
  }));

  // 渲染层「退出应用」入口：与 macOS 原生 Quit 菜单同路，交给 before-quit 完成
  // 托盘销毁与宿主优雅停机（用户终端随宿主卸载结束）。不能复用 window:close——那个会被
  // WindowManager 拦截成「收进托盘」，导致应用看似退出、实际仍在后台运行。
  handle(appIpc.quit, () => {
    app.quit();
  });

  // 只登记「退出后重新拉起」，退出本身仍交给 before-quit 完成同样的优雅停机，
  // 停机结束时的 app.exit 才真正触发重启。
  handle(appIpc.relaunch, () => {
    app.relaunch();
    app.quit();
  });
}
