/**
 * 应用此刻用的那一套内容在哪里：界面、宿主与随应用分发的插件运行时总是同一次构建的一套，成套更换。主进程的别处都从这里取位置，
 * 不各自拼路径。现在只有安装包自带的这一套，只读。
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { app } from "electron";
import { resolveBinaryPath } from "../binaries";

export interface ActiveBundle {
  /** 页面的静态文件。 */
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
 * 页面启动壳（packages/client/shell）的 dist 目录：打包后在 Resources/host-runtime/client-shell（见 scripts/package/prepare-host-runtime.mjs），
 * 开发时优先读取下游发行版通过 `ELECTRON_DEV_CLIENT_SHELL_DIR` 传入的目录，缺省直接用当前仓 workspace 里的。
 */
function uiDir(): string {
  if (app.isPackaged) return resolve(process.resourcesPath, "host-runtime", "client-shell");
  const override = process.env.ELECTRON_DEV_CLIENT_SHELL_DIR?.trim();
  return override ? resolve(override) : resolve(__dirname, "../../packages/client/shell/dist");
}

/** 读不出来时当作没有：说明坏了宿主自己会报（crates/host 的 install.rs），这里抛出去的话连生命线页都出不来。 */
function readInstall(hostBinary: string): { version?: string; paths?: { pluginRuntime?: string } } {
  try {
    return JSON.parse(readFileSync(resolve(dirname(hostBinary), INSTALL_FILE), "utf8")) as ReturnType<typeof readInstall>;
  } catch (error) {
    console.error(`[BundleResolver] cannot read ${INSTALL_FILE}:`, error);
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
