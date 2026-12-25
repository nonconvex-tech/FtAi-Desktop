/**
 * Rust 宿主的安装说明 `ftai-rust-host.json`：写在宿主可执行文件旁，宿主按它找应用的其余部分、取构建时的值，不由拉起它的进程经
 * 环境变量给出（apps/rust-host/crates/host/src/install.rs）。路径相对这个文件所在的目录。
 *
 * - 开发版：scripts/package/prepare-rust-host.mjs 写进仓库的 binaries/，指向仓库里的插件运行时与 node_modules 里的 Electron；
 * - 打包版：scripts/package/after-pack.cjs 写进 Resources/binaries/，指向包里的各部分（仓库 binaries/ 里的那份不进包）；
 * - 命令行安装包：scripts/package/package-cli.mjs 写在包里的宿主旁，只有内置 Skill 与能力包，没有应用主程序与插件运行时。
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative } from "node:path";

export const INSTALL_FILE = "ftai-rust-host.json";
/** 应用内部名，决定 userData 与日志目录（packages/shared/app-name.ts 的 APP_INTERNAL_NAME，开发版也用它）。 */
const PRODUCT_NAME = "FtAi Desktop";

/**
 * 构建时的值，与主进程的 esbuild 注入同源（scripts/build/build-electron.mjs、scripts/dev/dev-electron.mjs）。
 *
 * `browserExtension` 是 Chrome 扩展的强制开关（宿主的能力键 `@ftai/browser-extension`）：`FTAI_BROWSER_EXTENSION=1` 强制开、`=0` 强制关，
 * 其余（不设、空串、别的值）不写，跟随管理端开关。开发版与正式构建同一规则；命令行安装包没有浏览器，不用它。
 */
function buildValues(version) {
  const value = process.env.FTAI_BROWSER_EXTENSION;
  const forced = value === "1" ? true : value === "0" ? false : undefined;
  return {
    version,
    ftaiBaseUrl: process.env.VITE_FTAI_BASE_URL || "https://ftai.chat",
    accountBaseUrl: process.env.VITE_ACCOUNT_BASE_URL || "https://account.ft.tech",
    ...(forced === undefined ? {} : { browserExtension: forced }),
  };
}

/** TS 插件运行时用的 Node：macOS 上是关掉了库校验的 `<名字> Helper (Plugin)`（理由见 scripts/package/mac-sign.cjs），没有时退回主程序。 */
function pluginNode(app, platform, exists = existsSync) {
  if (platform !== "darwin") return app;
  const helper = `${basename(app)} Helper (Plugin)`;
  const path = join(dirname(dirname(app)), "Frameworks", `${helper}.app`, "Contents", "MacOS", helper);
  return exists(path) ? path : app;
}

function exe(name, platform) {
  return platform === "win32" ? `${name}.exe` : name;
}

/**
 * 开发版的电脑操控小程序：`pnpm dev:computer-use` 把它装在用户目录。
 * - macOS：按应用包签名拿系统权限，给出 `.app` 路径；
 * - Windows：装在 `%LOCALAPPDATA%\FtAi Computer Use Dev\ftai-computer-use.exe`。
 * 没装就不写这一项，宿主只连已经在运行的小程序。
 */
function computerUseDev(platform, exists) {
  if (platform === "darwin") {
    const app = join(homedir(), "Library", "Application Support", "FtAi Computer Use Dev", "FtAi Computer Use Dev.app");
    return exists(join(app, "Contents", "MacOS", "ftai-computer-use")) ? app : undefined;
  }
  if (platform === "win32") {
    const base = process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local");
    const app = join(base, "FtAi Computer Use Dev", "ftai-computer-use.exe");
    return exists(app) ? app : undefined;
  }
  return undefined;
}

/**
 * 电脑操控小程序的位置：支持 macOS（`.app`）与 Windows（`.exe`），其他平台不写；
 * `app` 为 undefined 时也不写（开发版没装），宿主只连已经在运行的小程序。
 * @param {string} platform - `process.platform`。
 * @param {string | undefined} app - 打包版是相对 binaries 的名字，开发版是绝对路径。
 */
function computerUse(platform, app) {
  if ((platform !== "darwin" && platform !== "win32") || app === undefined) return {};
  return { computerUse: app };
}

/**
 * 钥匙串小助手与它加载的原生模块（apps/rust-host/crates/host/keyring-helper.cjs）。Windows 上没有这两项：宿主自己读写凭据管理器
 * （apps/rust-host/crates/host/src/windows_keyring.rs）。
 */
function keyringHelper(platform) {
  if (platform === "win32") return {};
  return { keyringModule: "ftai-keyring.node", keyringHelper: "ftai-keyring-helper.cjs" };
}

/**
 * 仓库 binaries/ 里的开发版说明。
 * @param {string} root - 仓库根目录。
 * @param {string} electron - 开发用的 Electron 可执行文件（`require("electron")`）。
 * @param {NodeJS.Platform} platform - 默认 `process.platform`。
 * @param {(path: string) => boolean} exists - 默认 `existsSync`。
 */
export function devInstall(root, electron, platform = process.platform, exists = existsSync) {
  const dir = join(root, "binaries");
  const at = (path) => relative(dir, path);
  const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  return {
    channel: "dev",
    productName: PRODUCT_NAME,
    ...buildValues(version),
    paths: {
      app: at(electron),
      pluginNode: at(pluginNode(electron, platform)),
      pluginRuntime: at(join(root, "packages", "plugin-runtime")),
      skills: at(join(root, "apps", "rust-host", "builtin", "skills")),
      packs: at(join(root, "apps", "rust-host", "builtin", "packs")),
      officecli: exe("officecli", platform),
      ...keyringHelper(platform),
      ...computerUse(platform, computerUseDev(platform, exists)),
    },
  };
}

/**
 * 安装包里 Resources/binaries/ 的说明。主程序与 Resources 的相对位置：macOS 是 `<App>.app/Contents/{MacOS,Resources}`，
 * Windows 是 `<安装目录>/{<名字>.exe,resources}`，从 binaries/ 往上都是两级。
 * @param {{ platform: string, executable: string, version: string }} app - `executable` 是主程序的文件名（不带 .exe）。
 */
export function packagedInstall({ platform, executable, version }) {
  const app = platform === "darwin" ? join("..", "..", "MacOS", executable) : join("..", "..", exe(executable, platform));
  const helper = `${executable} Helper (Plugin)`;
  return {
    channel: "packaged",
    edition: "oss",
    productName: PRODUCT_NAME,
    ...buildValues(version),
    paths: {
      app,
      pluginNode: platform === "darwin" ? join("..", "..", "Frameworks", `${helper}.app`, "Contents", "MacOS", helper) : app,
      pluginRuntime: join("..", "host-runtime", "plugin-runtime"),
      skills: join("..", "builtin", "skills"),
      packs: join("..", "builtin", "packs"),
      officecli: exe("officecli", platform),
      ...keyringHelper(platform),
      // 打包时一定打进了同一个 binaries 目录（electron-builder.yml 的 extraResources）。
      ...computerUse(platform, platform === "win32" ? "ftai-computer-use.exe" : "FtAi Computer Use.app"),
    },
  };
}

/**
 * 命令行安装包里的说明：宿主、`ftai`、内置 Skill 与能力包在同一个目录里。没有应用名（没有桌面端的 userData 与日志目录，日志写在
 * 数据目录里）、没有浏览器扩展。
 * @param {string} version - 应用版本。
 */
export function cliInstall(version) {
  const { ftaiBaseUrl, accountBaseUrl } = buildValues(version);
  return {
    channel: "cli",
    version,
    ftaiBaseUrl,
    accountBaseUrl,
    paths: { skills: "skills", packs: "packs" },
  };
}

export function writeInstallFile(dir, install) {
  writeFileSync(join(dir, INSTALL_FILE), `${JSON.stringify(install, null, 2)}\n`);
}
