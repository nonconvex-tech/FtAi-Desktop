import { execFileSync } from "node:child_process";
import { mkdirSync, copyFileSync, chmodSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export function prepareBrowserHost({ debug = false } = {}) {
  if (process.platform !== "darwin") return;
  const args = ["build", "--manifest-path", "apps/browser-host/Cargo.toml", "--bin", "ftai-browser-host", "--message-format=json-render-diagnostics"];
  if (!debug) args.push("--release");
  // 读取 Cargo 返回的真实 executable，兼容 target triple / CARGO_TARGET_DIR，避免猜路径拷错架构。
  const output = execFileSync("cargo", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], maxBuffer: 32 * 1024 * 1024 });
  const artifact = output.trim().split("\n").map((line) => JSON.parse(line))
    .find((message) => message.reason === "compiler-artifact" && message.target.name === "ftai-browser-host" && message.executable);
  if (!artifact) throw new Error("browser_host_artifact_missing");
  mkdirSync(join(root, "binaries"), { recursive: true });
  const target = join(root, "binaries/ftai-browser-host");
  // 先删再拷：Chrome 还开着旧宿主时原地覆盖，之后启动的进程会被 macOS 按签名失效杀掉
  rmSync(target, { force: true });
  copyFileSync(artifact.executable, target); chmodSync(target, 0o755);
  console.log(`浏览器宿主已就绪：${target}`);
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  prepareBrowserHost({ debug: process.argv.includes("--debug") });
}
