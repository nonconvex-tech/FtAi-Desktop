#!/usr/bin/env node
/**
 * Electron 开发环境：Rust 宿主、界面插件与主进程，一条命令拉起。
 *
 * - 页面挂在固定来源 ftai-app://app 上，入口页由主进程提供、插件产物由 Rust 宿主提供（见 apps/electron/main/host/），不经 Vite 开发服务器。
 * - 宿主凭据存在 FTAI_HOST_HOME 下的文件里，不用系统钥匙串（FTAI_DEV_FILE_CREDENTIALS=1）；打包版始终用钥匙串。
 * - 数据目录与打包版分开：FTAI_HOST_HOME 默认 `~/.ftai/harness-dev`，Electron userData 默认是系统应用数据目录下的
 *   「FtAi Desktop Dev」，开发版与打包版可以同时运行、互不读写对方的会话与登录状态。显式给出 FTAI_HOST_HOME 或
 *   `--user-data-dir` 时以给出的为准。
 * - 前端（@ftai/client-app，源码在 packages/client/app/src/client/）以开发模式持续构建；产物一变，Rust 宿主经 `/client/events`
 *   通知页面，页面的启动壳（packages/client/shell）把它与引用它的插件界面一并换成新代码：页面不刷新，当前框架的应用重新挂载
 *   （内存里的状态重置，localStorage 里的保留）。插件的界面一半同样就地换上：在插件目录里 `vite build --watch`
 *   （docs/architecture.md 第 4 步）。
 * - 共享 React/ReactDOM 同样构建为开发版，让 StrictMode 的重复 effect 与开发诊断实际生效。
 * - Rust 宿主、TS 插件与启动壳（apps/rust-host、packages/plugins/*、packages/client/vue、packages/client/react、packages/client/shell）只在启动时构建一次，
 *   改动后重跑本命令。宿主是后台服务，Electron 退出后还留在后台：本命令每次启动先停掉这个数据目录上的宿主（stopRunningHost），
 *   构建完再拉起新的。
 * - 主进程、preload 变更后重启 Electron，重启后连回同一个宿主。
 *
 * 命令行上多给的参数原样交给 Electron，例如 `pnpm dev:electron --user-data-dir=<目录> --remote-debugging-port=0`（端口由系统选，见 AGENTS.md「e2e 与走查」）。
 */
import { context } from "esbuild";
import { spawn, execFileSync } from "node:child_process";
import { existsSync, copyFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import electronBin from "electron";
import { build as viteBuild } from "vite";
import { prepareRustHost, rustHostBinary } from "../package/prepare-rust-host.mjs";
import { copyMcpAppVendor } from "../build/copy-mcp-app-vendor.mjs";
import { copyArtifactRuntime } from "../build/copy-artifact-runtime.mjs";
import { browserExtensionDefines } from "../lib/browser-extension-build.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const rootDir = resolve(__dirname, "../..");
const { version } = createRequire(import.meta.url)("../../package.json");

// 更新决策接口在主进程调用（检查更新发生在登录之前，拿不到渲染层的配置），
// 基址与渲染层的 VITE_FTAI_BASE_URL 同源，构建时注入。
const FTAI_BASE_URL = process.env.VITE_FTAI_BASE_URL || "https://ftai.chat";
const FTAI_BROWSER_CHANNEL = process.env.FTAI_BROWSER_CHANNEL === "production" ? "production" : "dev";

const isWindows = process.platform === "win32";
const clientAppDir = resolve(rootDir, "packages/client/app");
const electronArgs = process.argv.slice(2);

/**
 * 开发版的 Electron userData：系统应用数据目录（与 Electron 的 `appData` 相同）下的「FtAi Desktop Dev」。
 * 打包版用内部名「FtAi Desktop」（packages/shared/app-name.ts 的 APP_INTERNAL_NAME），两者并列。
 */
function devUserDataDir() {
  const appData = process.platform === "darwin"
    ? join(homedir(), "Library", "Application Support")
    : process.platform === "win32"
      ? process.env.APPDATA || join(homedir(), "AppData", "Roaming")
      : process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(appData, "FtAi Desktop Dev");
}

if (!electronArgs.some((arg) => arg.startsWith("--user-data-dir="))) {
  electronArgs.push(`--user-data-dir=${devUserDataDir()}`);
}
/** 开发版的宿主数据目录，与打包版的 `~/.ftai/harness` 分开。 */
const hostHome = process.env.FTAI_HOST_HOME || join(homedir(), ".ftai", "harness-dev");
let electronProcess = null;
let isShuttingDown = false;
let initialBuildDone = false;

/**
 * 停掉这个数据目录上还留在后台的宿主（上一次开发留下的）。可执行文件没变时，下次拉起连上的还是它
 * （apps/rust-host/crates/host/src/daemon.rs 的构建标识），重新构建的 TS 插件与插件运行时不会被加载；Windows 上运行中的
 * 可执行文件也换不掉。所以每次启动都先停，宿主与插件进程都从这一次的构建起。
 *
 * `--stop` 等在跑的轮次跑完（最多 60 秒）、宿主退出完才返回（最多 90 秒），没有宿主在跑时立即返回；停不掉时退出码非 0，
 * 这里抛错、不再往下启动（拉起新宿主同样会等到超时）。stdin 给空设备：后台服务之前编出的可执行文件不认 `--stop`，会照常起
 * 一个宿主，stdin 结束时随即退出。
 */
function stopRunningHost() {
  if (!existsSync(rustHostBinary)) return;
  execFileSync(rustHostBinary, ["--stop"], {
    env: { ...process.env, FTAI_HOST_HOME: hostHome },
    stdio: ["ignore", "inherit", "inherit"],
  });
}

/**
 * 在 macOS 开发环境下，将 node_modules/electron/dist/Electron.app 的 Info.plist 和应用图标
 * 修补为 FtAi Desktop Beta，解决 macOS 顶部应用菜单和 Dock 在开发模式下显示为 "Electron" 的问题。
 * CFBundleName 保持内部名，CFBundleDisplayName 使用展示名；两者不能混用，否则打包态会找不到 Helper。
 */
function patchElectronBundleForDev() {
  if (process.platform !== "darwin") return;

  try {
    const electronAppPath = resolve(rootDir, "node_modules/electron/dist/Electron.app");
    const plistPath = resolve(electronAppPath, "Contents/Info.plist");
    const iconDestPath = resolve(electronAppPath, "Contents/Resources/electron.icns");
    const iconSrcPath = resolve(rootDir, "resources/icons/icon.icns");

    if (existsSync(plistPath)) {
      // 1. 更新 Info.plist 中的 Bundle 标识名称
      execFileSync("plutil", ["-replace", "CFBundleDisplayName", "-string", "FtAi Desktop Beta", plistPath], { stdio: "ignore" });
      execFileSync("plutil", ["-replace", "CFBundleName", "-string", "FtAi Desktop", plistPath], { stdio: "ignore" });

      // 2. 复制应用图标
      if (existsSync(iconSrcPath)) {
        copyFileSync(iconSrcPath, iconDestPath);
      }

      // 3. 重新进行本地签名
      execFileSync("codesign", ["--force", "--deep", "--sign", "-", electronAppPath], { stdio: "ignore" });
    }
  } catch (err) {
    // 忽略在无法签名或只读环境下的异常
  }
}

/**
 * 构建 Rust 宿主组合进来的全部 workspace 包（按依赖顺序）：TS 插件运行时带的插件（连同界面一半）、应用及共享运行时，以及页面启动壳。
 * client-app 除外：交给随后的开发模式持续构建，免得先做一遍用不上的生产构建。
 */
function buildWorkspace() {
  const run = (args) => new Promise((resolveRun) => {
    // Windows 上 pnpm 是 .cmd 脚本，只能经 shell 启动；参数都是固定字面量
    const child = spawn("pnpm", args, { cwd: rootDir, stdio: "inherit", shell: isWindows });
    child.on("close", (code) => resolveRun(code === 0));
    child.on("error", (err) => {
      console.error("[DevRunner] 执行 pnpm 失败:", err);
      resolveRun(false);
    });
  });
  console.log("[DevRunner] 正在构建插件与启动壳...");
  return run(["--filter", "@ftai/plugin-runtime...", "--filter", "@ftai/client-shell", "--filter", "!@ftai/client-app", "run", "build"])
    .then(async (built) => {
      if (!built) return false;
      // workspace 的 build 默认产出正式运行时；仅把应用改成开发构建不会开启 React 的开发行为。
      // 共享提供方必须整体切换，不能让消费者自行内联开发版 React，造成两份运行时。
      return run(["--filter", "@ftai/client-react", "exec", "vite", "build", "--mode", "development"]);
    });
}

/**
 * 以开发模式持续构建 client-app 的浏览器一半，首次构建完成后返回监听器。
 * 构建出错时保留上一份产物（宿主照旧提供），修好后的下一次构建会被宿主换上。
 */
async function watchClientApp() {
  console.log("[DevRunner] 正在构建前端（client-app，开发模式）...");
  // `import.meta.env.DEV` / `PROD` 跟的是 NODE_ENV，不是 mode：`vite build` 在没设 NODE_ENV 时一律按 production，
  // 开发版会照正式版上报埋点与渲染进程的 Sentry、也不加载开发工作台。Vite 在这里读一次并写回 process.env，
  // 本进程之后拉起的 Electron 自己设了 NODE_ENV，不受影响。
  process.env.NODE_ENV = "development";
  const watcher = await viteBuild({
    root: clientAppDir,
    configFile: resolve(clientAppDir, "vite.config.ts"),
    mode: "development",
    logLevel: "warn",
    build: { watch: {} },
  });
  let first = true;
  await new Promise((resolveFirst, rejectFirst) => {
    watcher.on("event", (event) => {
      if (event.code === "BUNDLE_END" || event.code === "ERROR") event.result?.close();
      if (event.code === "ERROR") {
        console.error("[DevRunner] 前端构建出错:", event.error?.message ?? event.error);
        if (first) rejectFirst(event.error);
      }
      if (event.code === "END") {
        if (first) {
          first = false;
          resolveFirst();
        } else {
          console.log("[DevRunner] 前端已重新构建，窗口里的应用会就地更新");
        }
      }
    });
  });
  return watcher;
}

/** 重启排队执行：上一次重启还在等旧实例退出时，下一次接在它后面。 */
let electronRestart = Promise.resolve();

function startElectron() {
  electronRestart = electronRestart
    .then(restartElectron)
    .catch((error) => { console.error("[DevRunner] 重启 Electron 失败:", error); });
}

async function restartElectron() {
  const previous = electronProcess;
  electronProcess = null;
  if (previous && previous.exitCode === null && previous.signalCode === null) {
    // 旧实例退出前还占着单实例锁与调试端口，这时起的新实例拿不到锁会立即退出（退出码 0，开发环境随之结束），
    // 所以等它退干净再起。连续改两次主进程代码时就会撞上。
    previous.removeAllListeners("close");
    const exited = new Promise((resolve) => { previous.once("exit", resolve); });
    previous.kill();
    await exited;
  }
  if (isShuttingDown) return;

  console.log("[DevRunner] 正在启动 Electron 主进程...");
  electronProcess = spawn(
    electronBin,
    [resolve(rootDir, "dist-electron/main/index.js"), ...electronArgs],
    {
      stdio: "inherit",
      env: {
        ...process.env,
        NODE_ENV: "development",
        // 钥匙串条目只信任创建它的程序：开发用的 Electron 写下的条目，打包版读取时会弹出要密码的授权框
        // （开关见 apps/rust-host/crates/host/src/lib.rs 的 credentials）
        FTAI_DEV_FILE_CREDENTIALS: "1",
        FTAI_HOST_HOME: hostHome,
      },
    }
  );

  electronProcess.on("close", (code) => {
    if (!isShuttingDown) {
      console.log(`[DevRunner] Electron 窗口已关闭 (退出码: ${code})`);
      process.exit(code ?? 0);
    }
  });
}

async function startDev() {
  console.log("=".repeat(60));
  console.log("  启动 FtAi Electron 开发环境");
  console.log("=".repeat(60));

  // 0. 先停掉上一次留在后台的宿主：之后构建出的插件与宿主才会被用上
  stopRunningHost();

  // 1. 构建插件与启动壳，再起前端的持续构建；两者都就绪后宿主才有完整的产物可提供
  if (!(await buildWorkspace())) {
    console.error("[DevRunner] 构建插件与启动壳失败，请检查构建日志。");
    process.exit(1);
  }
  const clientWatcher = await watchClientApp();
  // Rust 宿主（docs/architecture.md）；改动后重跑本命令
  prepareRustHost({ debug: true });

  // 2. 编译 Preload 模块并监听
  const preloadCtx = await context({
    entryPoints: [resolve(rootDir, "apps/electron/preload/index.ts")],
    tsconfig: resolve(rootDir, "apps/electron/tsconfig.json"),
    outfile: resolve(rootDir, "dist-electron/preload/index.cjs"),
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    external: ["electron"],
    sourcemap: true,
  });
  await preloadCtx.watch();
  await preloadCtx.rebuild();

  // 3. 准备沙箱同源离线静态库与文档产物舞台运行时，编译 Main 模块并监听热重启
  copyMcpAppVendor();
  copyArtifactRuntime();
  const mainCtx = await context({
    entryPoints: [resolve(rootDir, "apps/electron/main/index.ts")],
    tsconfig: resolve(rootDir, "apps/electron/tsconfig.json"),
    outfile: resolve(rootDir, "dist-electron/main/index.js"),
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    external: ["electron"],
    sourcemap: true,
    // 与 scripts/build/build-electron.mjs 保持一致；主进程代码引用 __APP_VERSION__。
    define: {
      __APP_VERSION__: JSON.stringify(version),
      // Chrome 扩展的下载目录与配套版本，同正式构建（开不开放跟随宿主的能力键，FTAI_BROWSER_EXTENSION=1/0 经安装说明强制开/关）
      ...browserExtensionDefines(),
      __FTAI_BROWSER_CHANNEL__: JSON.stringify(FTAI_BROWSER_CHANNEL),
      __FTAI_BASE_URL__: JSON.stringify(FTAI_BASE_URL),
      __FTAI_SENTRY_DSN__: JSON.stringify((process.env.FTAI_SENTRY_MAIN_DSN || process.env.FTAI_SENTRY_DSN || "").trim()),
      __FTAI_UPDATE_FEED_URL__: JSON.stringify((process.env.FTAI_UPDATE_FEED_URL || "").trim()),
      // 开源开发构建默认允许跳过登录；运行时由主进程按 FTAI_ALLOW_SKIP_LOGIN 覆写。
      __FTAI_ALLOW_SKIP_LOGIN__: JSON.stringify(!["0", "false"].includes((process.env.FTAI_ALLOW_SKIP_LOGIN || "").trim().toLowerCase())),
    },
    // banner 里的 createRequire 是必需的：@sentry/node 依赖的 OpenTelemetry
    // 是 CJS，在 ESM 产物里靠它完成动态 require，去掉会导致主进程启动即崩。
    banner: {
      js: [
        'import { fileURLToPath as __fileURLToPath } from "node:url";',
        'import { dirname as __dirnameFunction } from "node:path";',
        'import { createRequire as __createRequire } from "node:module";',
        "const __filename = __fileURLToPath(import.meta.url);",
        "const __dirname = __dirnameFunction(__filename);",
        "const require = __createRequire(import.meta.url);",
      ].join("\n"),
    },
    plugins: [
      {
        name: "electron-restart-plugin",
        setup(build) {
          build.onEnd((result) => {
            if (result.errors.length > 0) {
              console.error("[DevRunner] 主进程编译出错:", result.errors);
              return;
            }
            if (initialBuildDone) {
              console.log("[DevRunner] 主进程代码变更，正在重启 Electron...");
              startElectron();
            }
          });
        },
      },
    ],
  });
  await mainCtx.watch();
  await mainCtx.rebuild();

  initialBuildDone = true;

  // 4. 修补 macOS 开发环境 App Bundle 元数据并启动 Electron
  patchElectronBundleForDev();
  startElectron();

  // Ctrl+C 会同时给整个进程组发 SIGINT，pnpm 还会再转发一次信号：清理只做一遍
  const cleanup = async () => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    console.log("\n[DevRunner] 正在清理退出...");
    if (electronProcess && !electronProcess.killed) {
      electronProcess.kill();
    }
    await mainCtx.dispose();
    await preloadCtx.dispose();
    await clientWatcher.close();
    process.exit(0);
  };

  process.on("SIGINT", cleanup);
  process.on("SIGTERM", cleanup);
}

startDev().catch((err) => {
  console.error("[DevRunner] 启动开发环境失败:", err);
  process.exit(1);
});
