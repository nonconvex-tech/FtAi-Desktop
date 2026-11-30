#!/usr/bin/env node
/**
 * 正式档扩展的 zip：`apps/browser-extension/dist/store/ftai-browser-extension-<版本>.zip`。两种用法：
 * - 上架包（默认）：不带 `key`，供 Chrome 应用商店后台上传；
 * - 离线直装包（`--keep-key`）：写入 `channels.json` 正式档公钥（与商店一致），放进下载目录供无法访问商店的用户直装（见 apps/browser-extension/README.md「上架与离线直装」）。
 *
 * 出包脚本一律走**白名单**收文件：只放构建产物（清单、`background.js`、清单里声明的图标、两份 `_locales`）。
 * 不用「把整个产物目录塞进 ZIP」那种做法，正是因为产物目录里会混进不该上传的东西：
 * 私钥（`apps/browser-extension/keys.local/*.pem`，仓库里以 `*.local` 忽略，但本机确实存在）、源码、`node_modules`。
 * 白名单是逐条列出的文件名，漏配只会少文件、不会多文件；真正的防线是「上传包里的文件必须逐一点名」。
 *
 * 构建进临时目录、打完包即删：仓库里除了 ZIP 不留半成品，也避免上一次构建的残留文件混进这一次。
 * ZIP 用系统自带的 `/usr/bin/zip`，不新增依赖（macOS 与 CI 的 macOS runner 都自带）。
 */
import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { buildExtension } from "../../apps/browser-extension/build.mjs";

const run = promisify(execFile);
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const EXTENSION = join(REPO, "apps", "browser-extension");
const STORE = join(EXTENSION, "dist", "store");

/**
 * 出包：返回 ZIP 的绝对路径。
 *
 * `keepKey` 默认关闭：上架包必须去掉 `manifest.key`（商店自己分配 ID，带本地公钥会让商店报冲突）。直装包用 `--keep-key`
 * 保留 `channels.json` 正式档的公钥：拖进 Chrome 后 ID 由公钥决定，与本机组件清单的 `allowed_origins` 对得上。理由见
 * `apps/browser-extension/build.mjs`。
 */
export async function packageBrowserExtension({ keepKey = false } = {}) {
  const { version } = JSON.parse(await readFile(join(EXTENSION, "package.json"), "utf8"));
  const buildDirectory = await mkdtemp(join(tmpdir(), "ftai-browser-extension-"));
  try {
    await buildExtension({ channel: "production", outdir: buildDirectory, keepKey });
    const manifest = JSON.parse(await readFile(join(buildDirectory, "manifest.json"), "utf8"));
    const icons = Object.values(manifest.icons ?? {});
    // 图标路径必须落在产物目录的 icons/ 下：清单是构建产物，但万一它被改成指向 `keys.local/` 之类的地方，
    // 白名单会跟着把私钥收进去，所以这里逐条拦一道。
    for (const path of icons) {
      if (!path.startsWith("icons/") || path.includes("..")) {
        throw new Error(`清单里的图标路径不在 icons/ 下：${path}`);
      }
    }
    const entries = ["manifest.json", "background.js", ...icons, "_locales/en/messages.json", "_locales/zh_CN/messages.json"];
    for (const entry of entries) await access(join(buildDirectory, entry));

    await mkdir(STORE, { recursive: true });
    const zip = join(STORE, `ftai-browser-extension-${version}.zip`);
    // 先删旧包：zip 会「更新」已存在的压缩包，上一次多出来的条目会留在里面，白名单就白做了。
    await rm(zip, { force: true });
    // `-X` 不写额外的本机属性（游离的文件元数据只会让两次出包产物不同）；文件列表在调用处逐条给出。
    await run("/usr/bin/zip", ["-X", "-q", zip, ...entries], { cwd: buildDirectory });
    return zip;
  } finally {
    await rm(buildDirectory, { recursive: true, force: true });
  }
}

const args = process.argv.slice(2);
const unknown = args.filter((arg) => arg !== "--keep-key");
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (unknown.length > 0) {
    console.error(`未知参数：${unknown.join(" ")}（只支持 --keep-key）`);
    process.exitCode = 1;
  } else {
    packageBrowserExtension({ keepKey: args.includes("--keep-key") })
      .then((zip) => console.log(`扩展安装包已生成：${zip}`))
      .catch((error) => { console.error(error); process.exitCode = 1; });
  }
}
