import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { devInstall, writeInstallFile } from "../lib/host-install.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

const exe = process.platform === "win32" ? ".exe" : "";

/** 仓库里的宿主可执行文件：开发版从这里拉起它。 */
export const rustHostBinary = join(root, "binaries", `ftai-rust-host${exe}`);

/** 仓库里的命令行工具 `ftai`（apps/rust-host/crates/cli）：放在宿主旁边，它按自己的位置找同目录的宿主。 */
export const cliBinary = join(root, "binaries", `ftai${exe}`);

/**
 * 先删再拷：还有进程在跑旧文件时，原地覆盖会让 macOS 按签名失效杀掉之后启动的进程（SIGKILL），换成新文件就没事。内容没变时不动：
 * 宿主是后台服务，可执行文件换了，在跑的那个就过期：它自己会退出，下次拉起也会催它退出、起新的
 * （apps/rust-host/crates/host/src/daemon.rs）。
 */
function replaceFile(source, target) {
  if (existsSync(target) && readFileSync(source).equals(readFileSync(target))) return;
  rmSync(target, { force: true });
  copyFileSync(source, target);
}

/**
 * 编一个可执行文件放到 `target`。一次只编一个 package：不指定时 cargo 按整个工作区合并依赖的特性，没进这个产物的 crate 打开的特性
 * 也会编进来，宿主就和单独编出来的不一样了。
 */
function buildExecutable(pkg, bin, target, debug) {
  const args = ["build", "--manifest-path", "apps/rust-host/Cargo.toml", "--locked", "-p", pkg, "--bin", bin, "--message-format=json-render-diagnostics"];
  // 只在桌面宿主里提供订阅，独立 CLI 的打包入口不启用。
  if (pkg === "ftai-host") args.push("--features", "chatgpt");
  if (!debug) args.push("--release");
  // 读取 Cargo 返回的真实 executable，兼容 target triple 与 CARGO_TARGET_DIR，避免猜路径拷错
  const output = execFileSync("cargo", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], maxBuffer: 32 * 1024 * 1024 });
  const artifact = output.trim().split("\n").map((line) => JSON.parse(line))
    .find((message) => message.reason === "compiler-artifact" && message.target.name === bin && message.executable);
  if (!artifact) throw new Error(`rust_artifact_missing: ${bin}`);
  mkdirSync(dirname(target), { recursive: true });
  replaceFile(artifact.executable, target);
  if (process.platform !== "win32") chmodSync(target, 0o755);
  console.log(`${bin} 已就绪：${target}`);
}

/**
 * 编译 Rust 宿主（apps/rust-host，docs/architecture.md）与命令行工具 `ftai` 并放进 binaries/：开发版从仓库根的 binaries/ 启动宿主，
 * 打包时两者随 extraResources 进 Resources/binaries（见 electron-builder.yml）。macOS 与 Linux 的钥匙串小助手与它用的原生模块一并放进去，
 * 再写下开发版的安装说明（scripts/lib/host-install.mjs）。
 * @param {{ debug?: boolean }} options - debug 为 true 时编 debug 产物（开发与 package:dir）。
 */
export function prepareRustHost({ debug = false } = {}) {
  buildExecutable("ftai-host", "ftai-rust-host", rustHostBinary, debug);
  buildExecutable("ftai-cli", "ftai", cliBinary, debug);
  prepareKeyringHelper();
  const electron = createRequire(join(root, "package.json"))("electron");
  writeInstallFile(join(root, "binaries"), devInstall(root, electron));
}

/** napi-rs 平台包的后缀，与 `@napi-rs/keyring` 的 optionalDependencies 同名。 */
function napiPlatform() {
  switch (process.platform) {
    case "darwin": return `darwin-${process.arch}`;
    case "linux": return `linux-${process.arch}-gnu`;
    default: throw new Error(`keyring_platform_unsupported: ${process.platform}-${process.arch}`);
  }
}

/**
 * 钥匙串小助手（apps/rust-host/crates/host/keyring-helper.cjs）与它用的 `@napi-rs/keyring` 原生模块：
 * app.asar 不收 node_modules，所以把当前平台的 `.node` 拷成 binaries/ftai-keyring.node，由小助手按路径加载；
 * macOS 上由 electron-builder 按 mac.binaries 签名。版本由根 package.json 锁定，与 0.12 宿主插件用的相同。
 *
 * Windows 上宿主自己读写凭据管理器，不用这两个文件：不准备，并删掉以前的构建留下的，免得随 electron-builder.yml 的 filter 进包。
 */
function prepareKeyringHelper() {
  if (process.platform === "win32") {
    for (const name of ["ftai-keyring.node", "ftai-keyring-helper.cjs"]) rmSync(join(root, "binaries", name), { force: true });
    return;
  }
  const require = createRequire(join(root, "package.json"));
  const fromKeyring = createRequire(require.resolve("@napi-rs/keyring/package.json"));
  const platformDir = dirname(fromKeyring.resolve(`@napi-rs/keyring-${napiPlatform()}/package.json`));
  const module = readdirSync(platformDir).find((name) => name.endsWith(".node"));
  if (!module) throw new Error(`keyring_module_missing: ${platformDir}`);
  mkdirSync(join(root, "binaries"), { recursive: true });
  const target = join(root, "binaries", "ftai-keyring.node");
  replaceFile(join(platformDir, module), target);
  replaceFile(join(root, "apps", "rust-host", "crates", "host", "keyring-helper.cjs"), join(root, "binaries", "ftai-keyring-helper.cjs"));
  console.log(`钥匙串小助手已就绪：${target}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  prepareRustHost({ debug: process.argv.includes("--debug") });
}
