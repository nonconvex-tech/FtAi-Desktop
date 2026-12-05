import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, inject, it } from "vitest";
import { firstPartyPluginDirs } from "../scripts/lib/plugin-runtime.mjs";

declare module "vitest" {
  export interface ProvidedContext {
    /**
     * 下游发行版（换了插件运行时）登记的、它自己插件里的存量文件（绝对路径），由它的 vitest 配置的 `provide` 给出，
     * 同样只许缩减。本仓库不提供。
     */
    uiStyleLegacy: { arbitraryFontPx?: string[]; paletteScale?: string[] } | undefined;
  }
}

/**
 * UI 风格规范核心红线的静态守卫（规范本身见 packages/design-system 的 README 与 Storybook）：
 * 1. 禁止新增 `text-[Npx]` 任意像素字号；
 * 2. 禁止新增 Tailwind 调色板刻度色（`red-500`、`emerald-700` 等）；
 * 3. 禁止新增硬聚焦环（`focus-visible:ring-2`、`ring-offset-*`）；
 * 4. 禁止在设置页手写页头、列宽、卡片外壳或逐行 `border-t border-border/60`；
 * 5. 禁止重新引入已移除的图标/组件库（`lucide-react`、`reka-ui`）；
 * 6. 应用与设计系统 `@theme inline` 中的单词型 `--text-*` 字号 token 必须登记到设计系统 `cn`（`packages/design-system/src/lib/cn.ts`）的 `extendTailwindMerge`。
 *
 * 历史存量登记在 `LEGACY_ALLOWLIST`，只许缩减、不许新增；清零后应从清单中移除。
 */
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const APP_CLIENT_DIR = join(ROOT, "packages/client/app/src/client");
const DESIGN_SYSTEM_DIR = join(ROOT, "packages/design-system");
const REACT_COMPONENTS_DIR = join(APP_CLIENT_DIR, "components/react");
const SETTINGS_DIR = join(REACT_COMPONENTS_DIR, "settings");
/** 随插件运行时分发的一方插件的界面一半（scripts/lib/plugin-runtime.mjs），下游发行版换了运行时时也包括它的插件。 */
const PLUGIN_CLIENT_DIRS = firstPartyPluginDirs().map((dir) => join(dir, "src/client")).filter((dir) => existsSync(dir));
const ASSEMBLY_LEGACY = inject("uiStyleLegacy");

/** 下游发行版登记的存量换成与扫描结果同一种写法：相对本仓库根目录。 */
function assemblyLegacy(files: string[] | undefined): string[] {
  return (files ?? []).map((file) => relative(ROOT, file).replaceAll("\\", "/"));
}

const SETTINGS_PRIMITIVES = new Set([
  "SettingsPage.tsx",
  "SettingsGroup.tsx",
  "SettingsRow.tsx",
  "SettingsSegmented.tsx",
]);

/** 存量文件白名单（仅允许逐项清零，禁止新增） */
const LEGACY_ARBITRARY_FONT_PX = new Set([
  ...assemblyLegacy(ASSEMBLY_LEGACY?.arbitraryFontPx),
]);

const LEGACY_PALETTE_SCALE = new Set([
  // 规范明示特例
  "packages/client/app/src/client/components/react/NoticeToast.tsx",
  // 历史存量（清理完后移除）
  "packages/client/app/src/client/components/react/capabilities/TsPlugins.tsx",
  "packages/client/app/src/client/components/react/sidebar/WorktreeLaunchControls.tsx",
  ...assemblyLegacy(ASSEMBLY_LEGACY?.paletteScale),
]);

function walkTsFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      results.push(...walkTsFiles(full));
    } else if (/\.(ts|tsx)$/.test(entry) && !/\.test\.(ts|tsx)$/.test(entry)) {
      results.push(full);
    }
  }
  return results.sort();
}

/** 应用组件、设计系统组件（应用与插件经 SDK 用的同一份）与一方插件的界面一半。 */
function collectUiFiles(): string[] {
  return [REACT_COMPONENTS_DIR, join(DESIGN_SYSTEM_DIR, "src"), ...PLUGIN_CLIENT_DIRS].flatMap(walkTsFiles).sort();
}

function isCommentLine(line: string): boolean {
  const trimmed = line.trimStart();
  return trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*");
}

function scanPattern(files: string[], pattern: RegExp): Map<string, string[]> {
  const hitsByFile = new Map<string, string[]>();
  for (const file of files) {
    const rel = relative(ROOT, file).replaceAll("\\", "/");
    const lines = readFileSync(file, "utf8").split(/\r?\n/);
    const hits: string[] = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      if (isCommentLine(line)) continue;
      const matches = line.match(pattern);
      if (matches) hits.push(`${rel}:${i + 1} (${matches.join(", ")})`);
    }
    if (hits.length > 0) hitsByFile.set(rel, hits);
  }
  return hitsByFile;
}

describe("UI 风格规范静态守卫", () => {
  const uiFiles = collectUiFiles();

  it("禁止新增 text-[Npx] 任意像素字号", () => {
    const hits = scanPattern(uiFiles, /\btext-\[\d+(?:\.\d+)?px\]/g);
    const unexpected: string[] = [];
    for (const [file, items] of hits) {
      if (!LEGACY_ARBITRARY_FONT_PX.has(file)) unexpected.push(...items);
    }
    expect(unexpected).toEqual([]);

    const stale = [...LEGACY_ARBITRARY_FONT_PX].filter(
      (file) => existsSync(join(ROOT, file)) && !hits.has(file),
    );
    expect(stale, "已清理的存量文件请从 LEGACY_ARBITRARY_FONT_PX 移除").toEqual([]);
  });

  it("禁止新增 Tailwind 调色板刻度色", () => {
    const pattern =
      /(?<![A-Za-z0-9_-])(?:bg|text|border|ring|from|to|via)-(?:red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|slate|gray|zinc|neutral|stone)-\d{2,3}\b/g;
    const hits = scanPattern(uiFiles, pattern);
    const unexpected: string[] = [];
    for (const [file, items] of hits) {
      if (!LEGACY_PALETTE_SCALE.has(file)) unexpected.push(...items);
    }
    expect(unexpected).toEqual([]);

    const stale = [...LEGACY_PALETTE_SCALE].filter(
      (file) => existsSync(join(ROOT, file)) && !hits.has(file),
    );
    expect(stale, "已清理的存量文件请从 LEGACY_PALETTE_SCALE 移除").toEqual([]);
  });

  it("禁止使用硬聚焦环（focus-visible:ring-2 / ring-offset-*）", () => {
    const hits = scanPattern(uiFiles, /\bfocus-visible:ring-2\b|(?<![A-Za-z0-9_-])ring-offset-/g);
    expect([...hits.values()].flat()).toEqual([]);
  });

  it("设置页禁止手写主标题、列宽、卡片外壳与逐行分隔线", () => {
    const settingsFiles = walkTsFiles(SETTINGS_DIR).filter((f) => !SETTINGS_PRIMITIVES.has(basename(f)));
    const pattern = /<h2[^>]*text-2xl|\bmax-w-4xl\b|border-t border-border\/60|rounded-surface border border-border\/70 bg-card/g;
    const hits = scanPattern(settingsFiles, pattern);
    expect([...hits.values()].flat()).toEqual([]);
  });

  it("禁止重新引入 lucide-react 或 reka-ui", () => {
    const clientFiles = [
      ...walkTsFiles(APP_CLIENT_DIR),
      ...uiFiles.filter((f) => PLUGIN_CLIENT_DIRS.some((dir) => f.startsWith(dir))),
    ];
    const hits = scanPattern(clientFiles, /from\s+["'](?:lucide-react|reka-ui)(?:\/[^"']*)?["']/g);
    expect([...hits.values()].flat()).toEqual([]);
  });

  it("@theme inline 的单词型 --text-* 字号 token 全部登记在设计系统 cn 的 extendTailwindMerge", () => {
    // 应用的旧字号与设计系统的语义字号都会经同一个 cn 合并（应用把 className 传给设计系统组件时也是），两处都要登记
    const stylesheets = [join(APP_CLIENT_DIR, "styles/index.css"), join(DESIGN_SYSTEM_DIR, "src/extend.css")];
    const declaredWordSizes = new Set<string>();
    for (const file of stylesheets) {
      const css = readFileSync(file, "utf8");
      const themeBlock = /@theme\s+inline\s*\{([\s\S]*?)\n\}/.exec(css)?.[1] ?? "";
      expect(themeBlock.length, file).toBeGreaterThan(0);
      for (const match of themeBlock.matchAll(/^\s*--text-([a-z0-9-]+):/gm)) {
        const token = match[1]!;
        if (token.endsWith("--line-height") || token.includes("--")) continue;
        if (/^(?:\d*xs|\d*xl|sm|base|lg)$/.test(token)) continue;
        declaredWordSizes.add(token);
      }
    }
    expect(declaredWordSizes.size).toBeGreaterThan(0);

    const utils = readFileSync(join(DESIGN_SYSTEM_DIR, "src/lib/cn.ts"), "utf8");
    const fontSizeGroup = /"font-size"\s*:\s*\[\s*\{\s*text\s*:\s*\[([^\]]+)\]/.exec(utils)?.[1] ?? "";
    const registered = new Set([...fontSizeGroup.matchAll(/["']([^"']+)["']/g)].map((m) => m[1]!));

    const missing = [...declaredWordSizes].filter((token) => !registered.has(token));
    expect(missing, "请在 packages/design-system/src/lib/cn.ts 的 extendTailwindMerge 补充字号 token").toEqual([]);
  });
});
