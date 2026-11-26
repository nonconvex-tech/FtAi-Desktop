/**
 * 打出命令行安装包（Linux x64）：`ftai`（apps/rust-host/crates/cli）、宿主 `ftai-rust-host`、安装说明与内置 Skill、能力包，放在
 * 同一个目录里，再打成 dist-cli/ 下的 tar.gz。装法是解包后把 `ftai` 链接进 PATH：`ftai` 按自己的真实位置找同目录的宿主，宿主按
 * 安装说明找其余部分（scripts/lib/host-install.mjs）。
 *
 * 用 cargo-zigbuild 编译（要装 zig 与 cargo-zigbuild，并给 apps/rust-host 的工具链加上这个 target）：在 macOS 上也能编出 Linux
 * 的产物，glibc 的最低版本固定在 2.28，不随编译机器的系统而变。
 *
 * 用法：node scripts/package/package-cli.mjs [--debug]
 */
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, cpSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cliInstall, writeInstallFile } from "../lib/host-install.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const rustHostDir = join(root, "apps", "rust-host");
const TARGET = "x86_64-unknown-linux-gnu";
const GLIBC = "2.28";

/**
 * 编一个可执行文件，返回它的位置。一次只编一个 package：一起编时 cargo 会合并两边依赖的特性，宿主就和单独编出来的不一样了。
 * 进 apps/rust-host 目录执行，让 rustup 按同目录的 rust-toolchain.toml 选固定工具链；位置读 cargo 给的 executable，不猜 target 目录。
 */
function build(pkg, bin, debug) {
  const args = ["zigbuild", "--locked", "-p", pkg, "--bin", bin,
    "--target", `${TARGET}.${GLIBC}`, "--message-format=json-render-diagnostics"];
  if (!debug) args.push("--release");
  const output = execFileSync("cargo", args, { cwd: rustHostDir, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], maxBuffer: 32 * 1024 * 1024 });
  const artifact = output.trim().split("\n").map((line) => JSON.parse(line))
    .find((message) => message.reason === "compiler-artifact" && message.target.name === bin && message.executable);
  if (!artifact) throw new Error(`cli_artifact_missing: ${bin}`);
  return artifact.executable;
}

const debug = process.argv.includes("--debug");
const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const name = `ftai-${version}-linux-x64`;
const out = join(root, "dist-cli");
const dir = join(out, name);

rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });
for (const [pkg, bin] of [["ftai-host", "ftai-rust-host"], ["ftai-cli", "ftai"]]) {
  copyFileSync(build(pkg, bin, debug), join(dir, bin));
  chmodSync(join(dir, bin), 0o755);
}
writeInstallFile(dir, cliInstall(version));
for (const builtin of ["skills", "packs"]) {
  cpSync(join(root, "apps", "rust-host", "builtin", builtin), join(dir, builtin), { recursive: true });
}

const archive = join(out, `${name}.tar.gz`);
rmSync(archive, { force: true });
// macOS 的 BSD tar 默认带上扩展属性与资源分支，Linux 上解包会告警或解出 `._` 文件；Linux 的 GNU tar 无 `--no-mac-metadata`
const tarArgs = process.platform === "darwin" ? ["--no-xattrs", "--no-mac-metadata"] : ["--no-xattrs"];
execFileSync("tar", [...tarArgs, "-czf", archive, "-C", out, name], { stdio: "inherit", env: { ...process.env, COPYFILE_DISABLE: "1" } });
console.log(`命令行安装包已就绪：${archive}`);
