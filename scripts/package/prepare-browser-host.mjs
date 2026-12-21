import { execFileSync } from "node:child_process";
import { mkdirSync, copyFileSync, chmodSync, rmSync, renameSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export function prepareBrowserHost({ debug = false } = {}) {
  if (process.platform !== "darwin" && process.platform !== "win32") return;
  const isWindows = process.platform === "win32";
  const args = ["build", "--manifest-path", "apps/browser-host/Cargo.toml", "--bin", "ftai-browser-host", "--message-format=json-render-diagnostics"];
  if (!debug) args.push("--release");
  // Windows 本地包通常没有 Authenticode 签名；用固定主体启用「同一安装目录」兜底，避免宿主启动后
  // 因 expected_team_id 缺失而 fail-closed。正式签名包仍应显式传入证书主体，并可配合
  // FTAI_WINDOWS_REQUIRE_PEER_SIGNATURE=1 关闭未签名兜底。
  const buildEnv = { ...process.env };
  const configuredWindowsSubject = process.env.FTAI_WINDOWS_SIGNING_SUBJECT?.trim();
  if (isWindows && buildEnv.FTAI_WINDOWS_REQUIRE_PEER_SIGNATURE === "1" && !configuredWindowsSubject) {
    throw new Error("FTAI_WINDOWS_REQUIRE_PEER_SIGNATURE=1 requires FTAI_WINDOWS_SIGNING_SUBJECT");
  }
  if (isWindows && !configuredWindowsSubject) {
    buildEnv.FTAI_WINDOWS_SIGNING_SUBJECT = "FtAi Desktop";
    console.warn("[Prepare Browser Host] 未设置 FTAI_WINDOWS_SIGNING_SUBJECT，Windows 未签名构建使用严格安装目录兜底");
  }
  // 读取 Cargo 返回的真实 executable，兼容 target triple / CARGO_TARGET_DIR，避免猜路径拷错架构。
  const output = execFileSync("cargo", args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    maxBuffer: 32 * 1024 * 1024,
    env: buildEnv,
  });
  const artifact = output.trim().split("\n").map((line) => JSON.parse(line))
    .find((message) => message.reason === "compiler-artifact" && message.target.name === "ftai-browser-host" && message.executable);
  if (!artifact) throw new Error("browser_host_artifact_missing");
  mkdirSync(join(root, "binaries"), { recursive: true });
  const target = join(root, isWindows ? "binaries/ftai-browser-host.exe" : "binaries/ftai-browser-host");
  // macOS 先删再拷避免覆盖运行中旧宿主触发签名失效；Windows 若旧进程占用则挪到 .old 后再拷。
  try {
    rmSync(target, { force: true });
  } catch (error) {
    if (isWindows && existsSync(target)) {
      const displaced = `${target}.old`;
      rmSync(displaced, { force: true });
      renameSync(target, displaced);
    } else {
      throw error;
    }
  }
  copyFileSync(artifact.executable, target);
  if (!isWindows) chmodSync(target, 0o755);
  console.log(`浏览器宿主已就绪：${target}`);
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  prepareBrowserHost({ debug: process.argv.includes("--debug") });
}
