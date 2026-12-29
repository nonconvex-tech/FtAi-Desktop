/** 生命线页什么时候出来、显示哪一种：只看状况，不碰窗口（窗口见 lifeline.ts）。 */
import type { LifelineScene } from "@shared/ipc/lifeline";
import type { HostStatus } from "../host/host-manager";

/** 工作区页面的状况。 */
export type PageStatus = { kind: "loading" } | { kind: "running" } | { kind: "failed"; detail: string } | { kind: "crashed" };

export interface LifelineSituation {
  host: HostStatus;
  page: PageStatus;
  /** 等得太久了。 */
  slow: boolean;
  /** 页面没有响应，要问用户怎么办。 */
  unresponsive: boolean;
  /** 页面没有响应；用户选了继续等也还算，恢复了或换了页面才清掉。 */
  hung: boolean;
  /** 页面说它能接应用菜单的「检查更新」：主界面在用，更新插件也在。 */
  takesUpdates: boolean;
  /** 用户打开了「更新与反馈」。 */
  tools: boolean;
  /** 用户在写反馈。 */
  feedback: boolean;
  /** 用户看过安全模式的说明了。 */
  safeModeSeen: boolean;
}

/**
 * 另一份安装怎么称呼：应用包或安装目录，不带里面那个可执行文件的位置；命令行的就是它自己。
 *
 * Windows 上登记的是带 `\\?\` 的扩展写法，只在显示时换回平常的（网络位置的 `\\?\UNC\` 换回 `\\`）：登记里的写法各版本之间要一致，
 * 宿主据此认出同一份安装。
 */
export function installationOf(executable: string, version: string | null): string {
  const location = executable.replace(/^\\\\\?\\(UNC\\)?/i, (_prefix, network?: string) => (network ? "\\\\" : "")).replace(/[\\/](Contents[\\/]Resources|resources)[\\/]binaries[\\/][^\\/]+$/, "");
  return version === null ? location : `${location} (${version})`;
}

/** 应用菜单的「检查更新」交给工作区自己的更新弹窗。工作区没有照常在用（含安全模式、停在登录页、生命线页显示着）时不交，由生命线页接。 */
export function workspaceTakesUpdates(situation: LifelineSituation): boolean {
  const { host, page, hung, takesUpdates } = situation;
  return takesUpdates && !hung && page.kind === "running" && host.kind === "ready" && host.safeMode === null && sceneOf(situation) === null;
}

/** 该显示哪一种；不用显示时为 null。 */
export function sceneOf({ host, page, slow, unresponsive, tools, feedback, safeModeSeen }: LifelineSituation): LifelineScene | null {
  // 用户自己打开的两页不被任何状况顶掉，包括应用自己恢复了；返回时再看当时的状况。反馈是从「更新与反馈」进来的，先看它
  if (feedback) return { kind: "feedback" };
  if (tools) return { kind: "tools" };
  switch (host.kind) {
    case "waiting":
    case "outdated":
      return { kind: host.kind };
    case "busy":
      return { kind: "busy", detail: host.detail };
    case "occupied":
      return { kind: "occupied", installation: installationOf(host.executable, host.version) };
    case "failed":
      return { kind: "engineFailed", detail: host.detail };
    default:
  }
  if (page.kind === "crashed") return { kind: "pageCrashed", engineRunning: host.kind === "ready" };
  // 界面还没起来过的，是启动没成功又在重试，照「正在启动」说
  if (host.kind === "restarting" && page.kind !== "loading" && slow) return { kind: "restarting", detail: host.detail };
  if (host.kind === "ready") {
    if (page.kind === "failed") return { kind: "pageFailed", detail: page.detail };
    if (host.safeMode && !safeModeSeen) return { kind: "safeMode", disabled: host.safeMode, chosen: host.safeModeChosen === true };
    if (page.kind === "running") return unresponsive ? { kind: "unresponsive" } : null;
  }
  return slow ? { kind: "starting" } : null;
}
