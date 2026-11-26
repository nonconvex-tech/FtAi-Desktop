import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

/**
 * 定位当前档位 Chrome 扩展产物目录，给设置页的安装引导显示绝对路径。
 *
 * 开发版主进程从仓库里的 dist-electron/main 启动，往上两级就是仓库根（与开发版连接程序的定位方式一致）。
 * 以 apps/browser-extension/build.mjs 作为仓库标记：正式安装包里没有它，返回 undefined 让界面退回相对路径，
 * 避免拼出一个用户机器上并不存在的路径。不检查 dist 是否已存在——还没构建时也要告诉用户最后该选哪里。
 */
export function resolveExtensionDirectory(channel: "dev" | "production", mainDir: string): string | undefined {
  const repoRoot = resolve(mainDir, "../..");
  if (!existsSync(join(repoRoot, "apps", "browser-extension", "build.mjs"))) return undefined;
  return join(repoRoot, "apps", "browser-extension", "dist", channel);
}
