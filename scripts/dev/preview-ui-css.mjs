#!/usr/bin/env node
/**
 * 真实编译 CSS 浅/深双色自检截图工具。
 *
 * 从最近一次 `pnpm build` 产出的 `packages/client/app/lib/client.js` 中提取完整编译后的应用 CSS，
 * 叠加指定插件 CSS（可选）与测试 HTML 片段，在本地 Chrome 中渲染并输出 `light.png` 与 `dark.png`，
 * 便于开发者与 Agent 在无需启动第二个 Electron 宿主的情况下，直接肉眼核验真实样式的对比度、圆角、发丝线与暗黑阶梯。
 *
 * 用法：
 *   node scripts/dev/preview-ui-css.mjs --html /tmp/snippet.html --out /tmp/ui-preview \
 *     [--css packages/plugins/watchlist/src/client/watchlist.css] [--width 1040] [--height 760]
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function parseArgs(argv) {
  const args = { html: "", out: "", css: [], width: 1040, height: 760 };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === "--html") args.html = argv[++i] ?? "";
    else if (flag === "--out") args.out = argv[++i] ?? "";
    else if (flag === "--css") args.css.push(argv[++i] ?? "");
    else if (flag === "--width") args.width = Number(argv[++i]) || 1040;
    else if (flag === "--height") args.height = Number(argv[++i]) || 760;
    else if (flag === "-h" || flag === "--help") {
      console.log(
        "Usage: node scripts/dev/preview-ui-css.mjs --html <snippet.html> --out <dir> [--css <extra.css>] [--width 1040] [--height 760]",
      );
      process.exit(0);
    }
  }
  if (!args.html || !args.out) {
    console.error("缺少必填参数：--html <片段文件路径> 与 --out <输出目录>");
    process.exit(1);
  }
  return args;
}

/** 从编译后的渲染进程 bundle 中提取真实 CSS 文本（含 Tailwind v4 编译产物与全部主题变量）。 */
function extractCompiledAppCss() {
  const bundlePath = join(ROOT, "packages/client/app/lib/client.js");
  if (!existsSync(bundlePath)) {
    throw new Error(`未找到编译产物 ${bundlePath}，请先运行 pnpm build`);
  }
  const bundle = readFileSync(bundlePath, "utf8");
  let collected = "";
  for (const match of bundle.matchAll(/"(?:\\.|[^"\\]){2000,}"/g)) {
    try {
      const str = JSON.parse(match[0]);
      if (str.includes("--background") && (str.includes("--settings-card-bg") || str.includes("--market-up"))) {
        collected += "\n" + str;
      }
    } catch {
      // 跳过非合法 JSON 字符串字面量
    }
  }
  if (collected.length < 5000) {
    throw new Error("未能从 packages/client/app/lib/client.js 提取到完整编译 CSS，请检查构建产物格式");
  }
  return collected;
}

/** 优先从当前工作区或父装配仓解析 @playwright/test，兼容独立开源仓与商业装配仓调用。 */
function loadPlaywright() {
  const candidates = [import.meta.url, join(ROOT, "../package.json")];
  for (const base of candidates) {
    try {
      const req = createRequire(base);
      return req("@playwright/test");
    } catch {
      // 继续尝试下一个位置
    }
  }
  throw new Error("未找到 @playwright/test，请在工作区根目录安装依赖后重试");
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const snippetPath = resolve(args.html);
  const outDir = resolve(args.out);
  if (!existsSync(snippetPath)) {
    throw new Error(`找不到 HTML 片段文件：${snippetPath}`);
  }
  const snippet = readFileSync(snippetPath, "utf8");
  const appCss = extractCompiledAppCss();
  const extraCss = args.css
    .filter(Boolean)
    .map((file) => readFileSync(resolve(file), "utf8"))
    .join("\n");

  const documentHtml = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <style>
${appCss}
${extraCss}
body {
  margin: 0;
  padding: 24px;
  background: var(--background);
  color: var(--foreground);
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
}
  </style>
</head>
<body>
${snippet}
</body>
</html>`;

  mkdirSync(outDir, { recursive: true });
  const { chromium } = loadPlaywright();
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  try {
    const page = await browser.newPage({
      viewport: { width: args.width, height: args.height },
      deviceScaleFactor: 2,
    });
    await page.setContent(documentHtml, { waitUntil: "load" });
    const lightPath = join(outDir, "light.png");
    await page.screenshot({ path: lightPath, fullPage: true });

    await page.evaluate(() => document.documentElement.classList.add("dark"));
    await page.waitForTimeout(80);
    const darkPath = join(outDir, "dark.png");
    await page.screenshot({ path: darkPath, fullPage: true });

    console.log(`已输出真实编译样式自检图：\n  浅色：${lightPath}\n  深色：${darkPath}`);
  } finally {
    await browser.close();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
