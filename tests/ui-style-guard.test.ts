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
 * UI 风格规范核心红线的静态守卫：
 * 1. 禁止新增 `text-[Npx]` 任意像素字号；
 * 2. 禁止新增 Tailwind 调色板刻度色（`red-500`、`emerald-700` 等）；
 * 3. 禁止新增硬聚焦环（`focus-visible:ring-2`、`ring-offset-*`）；
 * 4. 禁止在设置页手写页头、列宽、卡片外壳或逐行 `border-t border-border/60`；
 * 5. 禁止重新引入已移除的图标/组件库（`lucide-react`、`reka-ui`）；
 * 6. `@theme inline` 中新增的单词型 `--text-*` 字号 token 必须同步登记到 `lib/utils.ts` 的 `extendTailwindMerge`；
 * 7. 禁止按压几何缩放（`active:scale-*` / `active:translate-*`），防止 Radix 浮层抖动；
 * 8. 禁止新增 2px 粗竖线分隔（`border-l-2` / `border-r-2`）；
 * 9. 禁止新增旧版方角分段容器（`rounded-md bg-muted/60 p-0.5`）；
 * 10. 侧栏底栏（`railFooter`）图标按钮提示方向必须向上，禁止 `TooltipContent side="right"`；
 * 11. 核心视觉域 `:root` 字面量颜色 token 必须成对提供 `.dark` 覆盖，防止暗黑融底；
 * 12. 禁止 `cursor-pointer` / `cursor-not-allowed`：原生应用一律箭头光标，写了也会被全局规则压住而不生效；
 * 13. 聚焦环（`focus-ring` / `soft-ring`）不得与 `outline-none` 写在同一个 class 串里：后者排在后面，会把聚焦环关掉；
 * 14. 禁止 `text-2xs` / `text-3xs`：字号最小一档是 `text-xs`，未定义的档位不生成样式，会悄悄继承父级字号；
 * 15. 禁止再写已撤掉的 `settings-card`、`settings-row`、`feature-*`、`page-toolbar` 等类名：样式表里已没有它们，写了不生成样式，
 *     改用 SurfaceCard、SettingsRow、RowFrame、Toolbar 与 Feature* 组件。
 *
 * 历史存量登记在 `LEGACY_*` 白名单，只许缩减、不许新增；清零后应从清单中移除。
 */
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const APP_CLIENT_DIR = join(ROOT, "packages/client/app/src/client");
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
]);

/** 存量文件白名单（仅允许逐项清零，禁止新增） */
const LEGACY_ARBITRARY_FONT_PX = new Set([
  ...assemblyLegacy(ASSEMBLY_LEGACY?.arbitraryFontPx),
]);

const LEGACY_PALETTE_SCALE = new Set([
  // 规范明示特例
  // 历史存量（清理完后移除）
  ...assemblyLegacy(ASSEMBLY_LEGACY?.paletteScale),
]);

/** 旧版方角分段条历史存量（已清零；新增一律走 SegmentedControl 原语） */
const LEGACY_SQUARE_SEGMENTED = new Set<string>([]);

/** 核心视觉域要求明暗成对定义的 CSS token 前缀（只校验 :root 内写了字面量色值的条目） */
const PAIRED_THEME_TOKEN_PREFIXES = [
  "--settings-card-",
  "--settings-segmented-",
  "--settings-control-",
  "--chat-output-",
  "--chat-summary-",
  "--tab-strip-window-",
  "--browser-address-",
  "--document-preview-",
  "--watchlist-",
];
const LITERAL_COLOR_VALUE = /#[0-9a-fA-F]{3,8}\b|\b(?:rgb|rgba|oklch|oklab|hsl|hsla)\s*\(/;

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

function collectUiFiles(): string[] {
  return [REACT_COMPONENTS_DIR, ...PLUGIN_CLIENT_DIRS].flatMap(walkTsFiles).sort();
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

  it("禁止 cursor-pointer / cursor-not-allowed（原生应用一律箭头光标）", () => {
    const hits = scanPattern(uiFiles, /(?<![A-Za-z0-9_-])cursor-(?:pointer|not-allowed)(?![A-Za-z0-9_-])/g);
    expect([...hits.values()].flat()).toEqual([]);
  });

  it("聚焦环不得与 outline-none 写在同一个 class 串里", () => {
    const sameString = /["'`][^"'`\n]*(?<![A-Za-z0-9_:-])(?:focus-ring|soft-ring)(?![A-Za-z0-9_-])[^"'`\n]*(?<![A-Za-z0-9_:-])outline-none(?![A-Za-z0-9_-])|["'`][^"'`\n]*(?<![A-Za-z0-9_:-])outline-none(?![A-Za-z0-9_-])[^"'`\n]*(?<![A-Za-z0-9_:-])(?:focus-ring|soft-ring)(?![A-Za-z0-9_-])/g;
    const hits = scanPattern(uiFiles, sameString);
    expect([...hits.values()].flat()).toEqual([]);
  });

  it("禁止 text-2xs / text-3xs（未定义的字号档位）", () => {
    const hits = scanPattern(uiFiles, /(?<![A-Za-z0-9_-])text-[23]xs(?![A-Za-z0-9_-])/g);
    expect([...hits.values()].flat()).toEqual([]);
  });

  it("禁止使用 ring 式聚焦环（focus-visible:ring-2 / ring-[3px] / ring-offset-*），统一用 focus-ring", () => {
    const hits = scanPattern(uiFiles, /\bfocus-visible:ring-(?:\d|\[)|(?<![A-Za-z0-9_-])ring-offset-/g);
    expect([...hits.values()].flat()).toEqual([]);
  });

  it("设置页禁止手写主标题、列宽、卡片外壳与逐行分隔线", () => {
    const settingsFiles = walkTsFiles(SETTINGS_DIR).filter((f) => !SETTINGS_PRIMITIVES.has(basename(f)));
    const pattern = /<h2[^>]*text-2xl|\bmax-w-4xl\b|border-t border-border\/60|rounded-surface border border-border\/70 bg-card/g;
    const hits = scanPattern(settingsFiles, pattern);
    expect([...hits.values()].flat()).toEqual([]);
  });

  it("禁止再写已撤掉的设置页、功能页与工具条类名，改用对应组件", () => {
    const hits = scanPattern(
      uiFiles,
      /(?<![\w-])(?:settings-(?:card|column|row(?:-[a-z]+)*)|feature-(?:page(?:-content)?|badge|monogram|device-glyph|stats?|stat-btn|step-num|tiles?|subhead|hover-card|hover-trigger|conv-trigger|modal-(?:list|search))|server-setup-(?:keepalive|cmd|pair|step-dot)|(?:page|browser-panel)-toolbar(?:-[a-z]+)?)(?![\w-])/g,
    );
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

  it("@theme inline 的单词型 --text-* 字号 token 全部登记在 lib/utils.ts 的 extendTailwindMerge", () => {
    const css = readFileSync(join(APP_CLIENT_DIR, "styles/index.css"), "utf8");
    const themeBlock = /@theme\s+inline\s*\{([\s\S]*?)\n\}/.exec(css)?.[1] ?? "";
    expect(themeBlock.length).toBeGreaterThan(0);

    const declaredWordSizes = new Set<string>();
    for (const match of themeBlock.matchAll(/^\s*--text-([a-z0-9-]+):/gm)) {
      const token = match[1]!;
      if (token.endsWith("--line-height") || token.includes("--")) continue;
      // --text-color-* 是 Tailwind 的文字颜色命名空间（text-secondary、text-tertiary），不是字号
      if (token.startsWith("color-")) continue;
      if (/^(?:\d*xs|\d*xl|sm|base|lg)$/.test(token)) continue;
      declaredWordSizes.add(token);
    }
    expect(declaredWordSizes.size).toBeGreaterThan(0);

    const utils = readFileSync(join(APP_CLIENT_DIR, "lib/utils.ts"), "utf8");
    const fontSizeGroup = /"font-size"\s*:\s*\[\s*\{\s*text\s*:\s*\[([^\]]+)\]/.exec(utils)?.[1] ?? "";
    const registered = new Set([...fontSizeGroup.matchAll(/["']([^"']+)["']/g)].map((m) => m[1]!));

    const missing = [...declaredWordSizes].filter((token) => !registered.has(token));
    expect(missing, "请在 packages/client/app/src/client/lib/utils.ts 的 extendTailwindMerge 补充字号 token").toEqual([]);
  });

  it("禁止在组件中使用按压几何缩放（active:scale-* / active:translate-*）", () => {
    const hits = scanPattern(uiFiles, /\bactive:(?:scale|translate)-/g);
    expect([...hits.values()].flat(), "弹层触发器与通用按钮不做按压几何缩放，防止 Radix 浮层抖动").toEqual([]);
  });

  it("禁止新增 2px 粗竖线分隔（border-l-2 / border-r-2）", () => {
    const hits = scanPattern(uiFiles, /\bborder-[lr]-2\b/g);
    expect([...hits.values()].flat(), "表格与分栏分隔线统一使用 1px 发丝线").toEqual([]);
  });

  it("禁止新增旧版方角分段容器（rounded-md bg-muted/60 p-0.5）", () => {
    const hits = scanPattern(uiFiles, /\brounded-md\s+bg-muted\/60\s+p-0\.5\b/g);
    const unexpected: string[] = [];
    for (const [file, items] of hits) {
      if (!LEGACY_SQUARE_SEGMENTED.has(file)) unexpected.push(...items);
    }
    expect(unexpected, "请复用 SegmentedControl 全胶囊分段原语").toEqual([]);

    const stale = [...LEGACY_SQUARE_SEGMENTED].filter(
      (file) => existsSync(join(ROOT, file)) && !hits.has(file),
    );
    expect(stale, "已清理的存量文件请从 LEGACY_SQUARE_SEGMENTED 移除").toEqual([]);
  });

  it("侧栏底栏（railFooter）入口提示禁止向右弹出（side=\"right\"）", () => {
    // 识别声明了 railFooter 槽位的插件，扫描其 RailEntry 组件，确保底栏图标按钮提示统一向上弹出不遮挡邻近按钮。
    const railFooterEntries: string[] = [];
    for (const dir of PLUGIN_CLIENT_DIRS) {
      const indexFile = join(dir, "index.ts");
      if (!existsSync(indexFile)) continue;
      if (!/\brailFooter\s*:/.test(readFileSync(indexFile, "utf8"))) continue;
      for (const file of walkTsFiles(dir)) {
        if (/RailEntry\.tsx$/.test(file)) railFooterEntries.push(file);
      }
    }
    expect(railFooterEntries.length).toBeGreaterThan(0);
    const hits = scanPattern(railFooterEntries, /<TooltipContent\b[^>]*\bside=["']right["']/g);
    expect([...hits.values()].flat(), "侧栏底栏按钮的 Tooltip 必须向上弹出（side=\"top\"）").toEqual([]);
  });

  it("核心视觉域 :root 字面量颜色 token 必须成对提供 .dark 覆盖", () => {
    const cssFiles = [
      join(APP_CLIENT_DIR, "styles/index.css"),
      join(ROOT, "packages/plugins/watchlist/src/client/watchlist.css"),
    ].filter((file) => existsSync(file));

    const missing: string[] = [];
    let checkedCount = 0;

    for (const file of cssFiles) {
      const rel = relative(ROOT, file).replaceAll("\\", "/");
      const css = readFileSync(file, "utf8");
      const rootBlocks = [...css.matchAll(/^:root\s*\{([\s\S]*?)^\}/gm)].map((m) => m[1]!).join("\n");
      const darkBlocks = [...css.matchAll(/^\.dark\s*\{([\s\S]*?)^\}/gm)].map((m) => m[1]!).join("\n");
      const darkTokens = new Set([...darkBlocks.matchAll(/^\s*(--[a-z0-9-]+)\s*:/gm)].map((m) => m[1]!));

      for (const match of rootBlocks.matchAll(/^\s*(--[a-z0-9-]+)\s*:\s*([^;]+);/gm)) {
        const [, token, value] = match;
        if (!token || !value) continue;
        if (!PAIRED_THEME_TOKEN_PREFIXES.some((prefix) => token.startsWith(prefix))) continue;
        // 仅校验写死字面量色值的 token；引用 var(--...) 派生的 token 会自动随主题切换。
        if (!LITERAL_COLOR_VALUE.test(value)) continue;
        checkedCount += 1;
        if (!darkTokens.has(token)) missing.push(`${rel}: ${token}`);
      }
    }

    expect(checkedCount).toBeGreaterThan(0);
    expect(missing, "请在对应 CSS 文件的 .dark 块中补充同名暗色 token，防止深色模式融底或对比度失效").toEqual([]);
  });
});
