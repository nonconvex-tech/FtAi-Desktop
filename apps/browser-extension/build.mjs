import { build, transform } from "esbuild";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getChannel } from "./config.mjs";

const directory = dirname(fileURLToPath(import.meta.url));

/**
 * 构建一档扩展产物。
 *
 * - 图标：`apps/browser-extension/icons/` 里已经提交好的四档 PNG，构建时按清单声明的路径复制过去，
 *   这样 CI 上不需要缩图工具，开发档与正式档也永远同一套；
 * - `key` 可切换（`keepKey`）：
 *   - 本地构建、上架前的实测，以及「加载已解压」都要靠这个固定公钥拿到稳定的扩展 ID
 *     （本机组件清单里的 `allowed_origins` 就是从同一份 `channels.json` 算出来的，缺了 key 就对不上），
 *     所以默认写回；
 *   - 上架包必须去掉它（`pnpm package:browser-extension` 传 `keepKey: false`）：商店自己分配 ID，
 *     带上本地公钥会让商店报「密钥与已有条目冲突」，也会把本机公钥带进上传包。
 *     需要第一次上传实测固定 ID 时，用 `--keep-key` 单独打开。
 */
export async function buildExtension({ channel = "dev", outdir = join(directory, "dist", channel), keepKey = true } = {}) {
  const config = getChannel(channel);
  const manifest = JSON.parse(await readFile(join(directory, "manifest.json"), "utf8"));
  const { version } = JSON.parse(await readFile(join(directory, "package.json"), "utf8"));
  await mkdir(outdir, { recursive: true });
  await build({
    entryPoints: [join(directory, "src/background.ts")], outfile: join(outdir, "background.js"),
    bundle: true, format: "esm", platform: "browser", target: "chrome105",
    define: { __NATIVE_HOST_NAME__: JSON.stringify(config.nativeHostName) },
  });
  // 图标按清单里声明的路径复制：清单是唯一来源，构建脚本不另抄一份档位表。
  for (const path of Object.values(manifest.icons ?? {})) {
    await mkdir(dirname(join(outdir, path)), { recursive: true });
    await copyFile(join(directory, path), join(outdir, path));
  }
  await writeFile(join(outdir, "manifest.json"), JSON.stringify({ ...manifest, version, ...(keepKey ? { key: config.key } : {}) }, null, 2) + "\n");
  // Chrome 清单使用 __MSG__，但文案权威来源仍是 App 的双语语义键，避免维护第三份翻译。
  for (const [locale, chromeLocale] of [["zh-CN", "zh_CN"], ["en-US", "en"]]) {
    const source = await readFile(join(directory, `../../packages/client/app/src/client/i18n/messages/${locale}.ts`), "utf8");
    const { code } = await transform(source, { loader: "ts", format: "esm" });
    const { default: messages } = await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
    const texts = messages.settings.browserExtension;
    const localized = {
      extensionName: { message: channel === "dev" ? texts.manifestDevName : texts.manifestName },
      extensionDescription: { message: texts.manifestDescription },
    };
    const target = join(outdir, "_locales", chromeLocale);
    await mkdir(target, { recursive: true });
    await writeFile(join(target, "messages.json"), JSON.stringify(localized, null, 2) + "\n");
  }
  return outdir;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const channelIndex = process.argv.indexOf("--channel");
  buildExtension({ channel: channelIndex >= 0 ? process.argv[channelIndex + 1] : "dev" })
    .then((outdir) => console.log(`扩展已构建：${outdir}`))
    .catch((error) => { console.error(error); process.exitCode = 1; });
}
