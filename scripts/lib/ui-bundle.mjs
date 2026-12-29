/**
 * 页面的静态文件：启动壳、应用的两行与随应用分发的一方插件的界面一半，由主进程直接提供给页面（apps/electron/main/host/web-app.ts），
 * 不经过 Rust 宿主。宿主只说这次启用哪些一方插件；第三方插件的界面一半仍由宿主提供。
 *
 * 有哪些一方插件取自 TS 插件运行时的依赖（plugin-runtime.mjs），下游发行版经 FTAI_PLUGIN_RUNTIME_DIR 换成自己的那一套。
 *
 *   assets/shell.js、assets/licenses/   启动壳的产物
 *   assets/plugins/<包名>/client.js     每个插件单独一块，坏一块不影响别的
 *   assets/plugins.json                 清单，格式见启动壳的 bundled.ts
 */

import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { firstPartyPluginDirs, pluginRuntime } from "./plugin-runtime.mjs";

const SHELL_DIST = join(dirname(fileURLToPath(import.meta.url)), "../../packages/client/shell/dist");

/** 应用自己的两行，排在最前面：唯一一份共享的 React，与提供界面接口的应用本身。没有它们就没有界面。 */
const CORE_PACKAGES = ["@ftai/client-react", "@ftai/client-app"];

const WATCH_INTERVAL_MS = 500;

/** 有界面一半的包：应用的两行在前，其余按包名排序。 */
function clientPackages() {
  const { dir } = pluginRuntime();
  const core = CORE_PACKAGES.map((name) => join(dir, "node_modules", name));
  return [...core, ...firstPartyPluginDirs()].flatMap((packageDir) => {
    const { name, ftai } = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
    const client = ftai?.client;
    return client === undefined
      ? []
      : [{ id: name, entry: join(packageDir, client.entry), external: client.external ?? [], core: CORE_PACKAGES.includes(name) }];
  });
}

/** 换名写入：页面正在取的时候不会读到写了一半的。 */
function place(target, body) {
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(`${target}.tmp`, body);
  renameSync(`${target}.tmp`, target);
}

/** 放好一个包的产物，返回清单里的一行。sourcemap 有就一起放，打包时另外去掉。 */
function placePackage(outDir, { id, entry, external, core }) {
  if (!existsSync(entry)) throw new Error(`ui-bundle: ${entry} is missing; run \`pnpm build\` first`);
  const body = readFileSync(entry);
  const url = `assets/plugins/${id}/client.js`;
  if (existsSync(`${entry}.map`)) place(join(outDir, `${url}.map`), readFileSync(`${entry}.map`));
  place(join(outDir, url), body);
  return { id, url, rev: createHash("sha256").update(body).digest("hex").slice(0, 16), external, core };
}

/**
 * 生成整份静态文件。
 * @param {string} outDir 先清空。
 * @param {{ watch?: boolean }} [options] `watch` 写进清单：页面据此隔一会儿重读清单，把换过的插件就地换上（开发版）。
 * @returns {{ id: string }[]} 清单里的行。
 */
export function buildUiBundle(outDir, { watch = false } = {}) {
  if (!existsSync(join(SHELL_DIST, "assets", "shell.js"))) throw new Error("ui-bundle: the client shell is not built; run `pnpm build` first");
  rmSync(outDir, { recursive: true, force: true });
  cpSync(SHELL_DIST, outDir, { recursive: true });
  const rows = clientPackages().map((row) => placePackage(outDir, row));
  place(join(outDir, "assets", "plugins.json"), `${JSON.stringify({ watch, rows }, null, 2)}\n`);
  return rows;
}

/**
 * 生成之后持续跟随各包的产物：插件目录里重新构建过的那一块换上，再更新清单。开发版用。
 * @returns {() => void} 停止。
 */
export function watchUiBundle(outDir) {
  const packages = clientPackages();
  const stamp = ({ entry }) => {
    const { mtimeMs, size } = statSync(entry);
    return `${mtimeMs}:${size}`;
  };
  // 先记下状态再生成：生成期间又改过的，下一轮会再换一次
  const seen = new Map(packages.map((row) => [row.id, stamp(row)]));
  const rows = new Map(buildUiBundle(outDir, { watch: true }).map((row) => [row.id, row]));
  const timer = setInterval(() => {
    let changed = false;
    for (const row of packages) {
      try {
        const current = stamp(row);
        if (seen.get(row.id) === current) continue;
        const placed = placePackage(outDir, row);
        seen.set(row.id, current);
        changed ||= rows.get(row.id)?.rev !== placed.rev;
        rows.set(row.id, placed);
      } catch {
        // 正在重新构建，文件暂时不在：下一轮再看
      }
    }
    if (changed) place(join(outDir, "assets", "plugins.json"), `${JSON.stringify({ watch: true, rows: [...rows.values()] }, null, 2)}\n`);
  }, WATCH_INTERVAL_MS);
  return () => clearInterval(timer);
}
