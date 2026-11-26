#!/usr/bin/env node
import { build } from "esbuild";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const rootDir = resolve(__dirname, "../..");

const runtimeEntry = resolve(rootDir, "apps/rust-host/plugins/visualize/widget/runtime.ts");
const stylesPath = resolve(rootDir, "apps/rust-host/plugins/visualize/widget/styles.css");
export const visualizeWidgetHtmlPath = resolve(
  rootDir,
  "apps/rust-host/plugins/visualize/src/widget.html",
);

/**
 * 打进脚本的第三方包的许可声明，放在脚本开头的注释里：MIT 等许可要求副本附上版权与许可原文。
 * 这些包的源码没有 `/*!`、`@license` 一类的法律注释，esbuild 的 legalComments 保留不下任何东西，所以由这里写出。
 * 包从 metafile 推出：输入路径里最后一个 `node_modules/` 之后的包名，版本取包的 package.json，原文取包目录里的 LICENSE。
 */
function thirdPartyLicenseBanner(metafile) {
  const dirs = new Set();
  for (const input of Object.keys(metafile.inputs)) {
    const match = /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(input);
    if (match) dirs.add(resolve(rootDir, match[1]));
  }
  const sections = [...dirs]
    .map((dir) => {
      const { name, version, license } = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
      const file = readdirSync(dir).filter((entry) => /^licen[cs]e/i.test(entry)).sort()[0];
      // 包里没有许可文件时只写 SPDX 标识；原文里的 `*/` 会提前结束注释，拆开写
      const text = file === undefined ? "(no license file is shipped with the package)" : readFileSync(join(dir, file), "utf8").trim();
      return { name, header: `--- ${name} ${version} (${license})`, text: text.replaceAll("*/", "* /") };
    })
    .sort((a, b) => a.name.localeCompare(b.name, "en"));
  if (sections.length === 0) return "";
  return `/*! Third-party software bundled in this script, with their licenses:\n\n${sections
    .map(({ header, text }) => `${header}\n\n${text}`)
    .join("\n\n")}\n*/\n`;
}

/**
 * 将 `widget/runtime.ts`（含 `@modelcontextprotocol/ext-apps` 客户端协议栈）与 `widget/styles.css`
 * 打包为零外部依赖的单文件 HTML，嵌入 Rust 核心插件 `ftai-plugin-visualize` 内存资源表。
 */
export async function buildVisualizeWidgetHtml() {
  const css = readFileSync(stylesPath, "utf8").trim();
  const bundled = await build({
    entryPoints: [runtimeEntry],
    // metafile 里的路径相对它，从哪个目录运行都一样
    absWorkingDir: rootDir,
    bundle: true,
    minify: true,
    platform: "browser",
    format: "iife",
    target: "chrome120",
    write: false,
    legalComments: "none",
    metafile: true,
  });
  const script = `${thirdPartyLicenseBanner(bundled.metafile)}${bundled.outputFiles[0].text.trim()}`;
  const js = script.replace(/<\/script/gi, "<\\/script");

  return `<!doctype html>
<html lang="zh-CN" data-theme="light" data-display-mode="inline">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <style id="ftai-vis-base-style">
${css}
  </style>
</head>
<body>
  <div id="vis-shell">
    <div id="vis-loading" role="status" aria-live="polite">
      <span class="vis-loading-dot" aria-hidden="true"></span>
      <span id="vis-loading-text">正在生成可视化内容…</span>
    </div>
    <div id="vis-stage"></div>
    <div id="vis-toolbar" role="toolbar" aria-label="Visualization actions">
      <button id="btn-copy-image" type="button" class="vis-tool-btn" data-tooltip="复制图片" aria-label="复制图片">
        <svg class="icon-default" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L5 21"/></svg>
        <svg class="icon-check" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12l5 5L20 7"/></svg>
      </button>
      <button id="btn-copy-code" type="button" class="vis-tool-btn" data-tooltip="复制代码" aria-label="复制代码">
        <svg class="icon-default" viewBox="0 0 24 24" aria-hidden="true"><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>
        <svg class="icon-check" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12l5 5L20 7"/></svg>
      </button>
      <button id="btn-download" type="button" class="vis-tool-btn" data-tooltip="下载" aria-label="下载">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
      </button>
      <button id="btn-fullscreen" type="button" class="vis-tool-btn" data-mode="inline" data-tooltip="在侧栏展开" aria-label="在侧栏展开">
        <svg class="icon-expand" viewBox="0 0 24 24" aria-hidden="true"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/></svg>
        <svg class="icon-collapse" viewBox="0 0 24 24" aria-hidden="true"><polyline points="4 14 10 14 10 20"/><polyline points="20 10 14 10 14 4"/><line x1="14" y1="10" x2="21" y2="3"/><line x1="3" y1="21" x2="10" y2="14"/></svg>
      </button>
    </div>
  </div>
  <script>${js}</script>
</body>
</html>
`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  buildVisualizeWidgetHtml()
    .then((html) => {
      mkdirSync(dirname(visualizeWidgetHtmlPath), { recursive: true });
      writeFileSync(visualizeWidgetHtmlPath, html, "utf8");
      console.log(
        `[VisualizeWidget] 已生成 ${visualizeWidgetHtmlPath} (${(Buffer.byteLength(html, "utf8") / 1024).toFixed(1)} KB)`,
      );
    })
    .catch((err) => {
      console.error("[VisualizeWidget] 构建失败:", err);
      process.exit(1);
    });
}
