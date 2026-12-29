/**
 * 应用此刻用的那一套内容在哪里：界面、宿主与随应用分发的插件运行时总是同一次构建的一套，成套更换。主进程的别处都从这里取位置，
 * 不各自拼路径。现在只有安装包自带的这一套，只读。
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { app } from "electron";
import { resolveBinaryPath } from "../binaries";
import { atBoundary } from "../failure-boundary";
import { mainLog } from "../main-log";

export interface ActiveBundle {
  /** 页面的静态文件：启动壳、应用自己与一方插件的界面一半。 */
  uiDir: string;
  /** 宿主可执行文件。 */
  hostBinary: string;
  /** 读旧版本钥匙串条目的原生模块，只有 macOS 上有。 */
  legacyKeyringModule: string;
  /** 插件运行时：一方插件的宿主一半在它的 `node_modules/` 里。 */
  firstPartyTsDir: string;
  bundleId: string;
}

/** 宿主可执行文件旁的安装说明（scripts/lib/host-install.mjs）；宿主自己也按它找插件运行时，两边不会找到不同的地方。 */
const INSTALL_FILE = "ftai-rust-host.json";

/**
 * 页面的静态文件（scripts/lib/ui-bundle.mjs 生成）：打包后在 Resources/host-runtime/ui，开发时是装配应用的仓库根目录下的 dist-ui，
 * 与主进程的产物 dist-electron 并列。
 */
function uiDir(): string {
  return app.isPackaged ? resolve(process.resourcesPath, "host-runtime", "ui") : resolve(__dirname, "../../dist-ui");
}

/** 读不出来时当作没有：说明坏了宿主自己会报（crates/host 的 install.rs），这里抛出去的话连生命线页都出不来。 */
function readInstall(hostBinary: string): { version?: string; paths?: { pluginRuntime?: string } } {
  try {
    return JSON.parse(readFileSync(resolve(dirname(hostBinary), INSTALL_FILE), "utf8")) as ReturnType<typeof readInstall>;
  } catch (error) {
    mainLog("error", `[BundleResolver] cannot read ${INSTALL_FILE}:`, error);
    atBoundary("engine.install", error);
    return {};
  }
}

export const BundleResolver = {
  resolveActiveBundle(): ActiveBundle {
    const hostBinary = resolveBinaryPath("ftai-rust-host");
    const { version, paths } = readInstall(hostBinary);
    return {
      uiDir: uiDir(),
      hostBinary,
      legacyKeyringModule: resolve(dirname(hostBinary), "ftai-keyring.node"),
      firstPartyTsDir: resolve(dirname(hostBinary), paths?.pluginRuntime ?? "../host-runtime/plugin-runtime"),
      bundleId: `builtin@${version ?? "unknown"}`,
    };
  },
};
