#!/usr/bin/env node
/** 用已构建的产物生成页面的静态文件 dist-ui/，内容见 scripts/lib/ui-bundle.mjs。前置：各包已构建。 */
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { buildUiBundle } from "../lib/ui-bundle.mjs";

const rootDir = join(dirname(fileURLToPath(import.meta.url)), "../..");
const outDir = join(rootDir, "dist-ui");
const rows = buildUiBundle(outDir);
console.log(`[ui-bundle] ${relative(rootDir, outDir)} 就绪：${rows.length} 块`);
