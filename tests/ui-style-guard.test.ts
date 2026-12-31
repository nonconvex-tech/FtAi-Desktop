import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import postcss, { type Root, type Rule } from "postcss";
import { describe, expect, inject, it } from "vitest";
import { DESIGN_TOKENS } from "../packages/plugin-sdk/src/tokens.ts";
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
 * 11. `:root` 里写了颜色字面量的变量必须在 `.dark` 里另给取值，防止暗黑融底；两个主题同色的登记在 `SHARED_COLOR_TOKENS`；
 * 12. 禁止 `cursor-pointer` / `cursor-not-allowed`：原生应用一律箭头光标，写了也会被全局规则压住而不生效；
 * 13. 聚焦环（`focus-ring` / `soft-ring`）不得与 `outline-none` 写在同一个 class 串里：后者排在后面，会把聚焦环关掉；
 * 14. 禁止 `text-2xs` / `text-3xs`：字号最小一档是 `text-xs`，未定义的档位不生成样式，会悄悄继承父级字号；
 * 15. 禁止再写已撤掉的 `settings-card`、`settings-row`、`feature-*`、`page-toolbar` 等类名：样式表里已没有它们，写了不生成样式，
 *     改用 SurfaceCard、SettingsRow、RowFrame、Toolbar 与 Feature* 组件；
 * 16. 应用的 `:root` 变量必须有人用（经 `@theme` 映射成的类名、脚本里拼出来的名字也算）；
 * 17. 只有一个文件在用的变量不放 `:root`，取值写在使用它的规则里；确有理由的登记在 `SINGLE_USE_TOKENS`；
 * 18. 不写只转手另一个变量的变量，使用处直接用那个变量；
 * 19. 应用样式表里的自定义类必须有组件在用；
 * 20. 应用外壳各层只裁切不滚动，用 `overflow-clip` / `overflow: clip`，禁止 `overflow-hidden`：hidden 仍会被聚焦与
 *     `scrollIntoView` 滚动，右栏滑入时整块工作区会被推偏且回不来。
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
  return (files ?? []).map(relativePath);
}

/** 应用外壳：组件里的裁切类与样式表里 `html`、`body`、`#app`、外壳各层的规则都只裁切。 */
const SHELL_FILES = ["AppShell.tsx", "panels/PanelWorkspace.tsx"].map((file) => join(REACT_COMPONENTS_DIR, file));
const SHELL_SELECTOR = /^(?:html|body|#app|\.app-shell(?:-body|-page-surface|-main-surface|-page-main)?|\.react-shell(?:-context|-workspace)?|\.react-panel-(?:workspace|main|body))(?![\w-])[^\s>+~]*$/;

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

/** 深浅两个主题同色的变量：行情调色板压在图表画布上，两种底色下都看得清。 */
const SHARED_COLOR_TOKENS = [
  "--market-up",
  "--market-line-1",
  "--market-line-2",
  "--market-line-3",
  "--market-line-4",
  "--market-line-5",
  "--market-line-6",
  "--market-line-7",
  "--market-overlay-4",
  "--market-event-foreground",
  "--market-intraday-line",
  "--market-crosshair-label-foreground",
  "--tv-up",
  "--tv-down",
  "--tv-line",
];

/** 成套的行情配色，按序号或语义取色，换色板时只改一处：允许只有一处使用，也允许互相引用。 */
const PALETTE_TOKEN_PREFIXES = ["--market-", "--tv-"];

/** 只有一个文件在用、仍要放在 `:root` 的变量与理由。 */
const SINGLE_USE_TOKENS: Record<string, string> = {
  "--window-vibrancy-tint": "随平台与透明度设置改写",
  "--chat-code-line-height": "与 --chat-code-font-size 成对，一起定义对话代码的字号档位",
  "--icon-tertiary": "与 --text-tertiary 成对的三级图标色，插件的图标也用它",
  "--settings-segmented-track-bg": "分段控件的轨道，与滑块的底色和投影成套",
  "--status-error": "状态灯四色成套",
  "--status-idle": "状态灯四色成套",
};

/** 由第三方库生成、源码里不会写出来的类：代码着色（highlight.js 及其子作用域）与公式（KaTeX）。 */
const GENERATED_CLASS = /^(?:hljs|katex)(?:-|$)|^(?:function|class|inherited|escape)_+$/;

const LITERAL_COLOR_VALUE = /#[0-9a-fA-F]{3,8}\b|\b(?:rgb|rgba|oklch|oklab|hsl|hsla)\s*\(/;

function walkFiles(dir: string, include: (name: string) => boolean): string[] {
  if (!existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) results.push(...walkFiles(full, include));
    else if (include(entry)) results.push(full);
  }
  return results.sort();
}

function walkTsFiles(dir: string): string[] {
  return walkFiles(dir, (name) => /\.(ts|tsx)$/.test(name) && !/\.test\.(ts|tsx)$/.test(name));
}

function walkCssFiles(dir: string): string[] {
  return walkFiles(dir, (name) => name.endsWith(".css"));
}

function relativePath(file: string): string {
  return relative(ROOT, file).replaceAll("\\", "/");
}

/** 去掉整行注释的源码，避免注释里提到的名字被当成使用处。 */
function readCode(file: string): string {
  return readFileSync(file, "utf8").split(/\r?\n/).filter((line) => !isCommentLine(line)).join("\n");
}

/** 样式表顶层 `:root` 或 `.dark` 规则定义的变量与取值；媒体查询与平台选择器里的改写不算定义。 */
function declaredTokens(css: Root, selector: ":root" | ".dark"): Map<string, string> {
  const tokens = new Map<string, string>();
  for (const node of css.nodes) {
    if (node.type !== "rule" || !node.selectors.includes(selector)) continue;
    node.walkDecls(/^--/, (declaration) => void tokens.set(declaration.prop, declaration.value));
  }
  return tokens;
}

function referencedTokens(value: string): string[] {
  return [...value.matchAll(/var\(\s*(--[\w-]+)/g)].map((match) => match[1]!);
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
    const rel = relativePath(file);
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
});

describe("全局样式变量与样式类", () => {
  const parse = (file: string) => [relativePath(file), postcss.parse(readFileSync(file, "utf8"))] as const;
  const appStyles = walkCssFiles(APP_CLIENT_DIR).map(parse);
  const pluginStyles = PLUGIN_CLIENT_DIRS.flatMap(walkCssFiles).map(parse);
  const sources = [APP_CLIENT_DIR, ...PLUGIN_CLIENT_DIRS].flatMap(walkTsFiles).map((file) => [relativePath(file), readCode(file)] as const);

  const light = new Map(appStyles.flatMap(([, css]) => [...declaredTokens(css, ":root")]));
  const dark = new Map(appStyles.flatMap(([, css]) => [...declaredTokens(css, ".dark")]));
  /** 公开给插件的变量是契约，应用自己用不用都要留着，不受下面「有没有人用、有几处在用」的约束。 */
  const publicTokens = new Set<string>(DESIGN_TOKENS.map((token) => token.name));
  const isPalette = (token: string) => PALETTE_TOKEN_PREFIXES.some((prefix) => token.startsWith(prefix));

  /** 每个变量被哪些文件用到。脚本里拼出来的名字（`--market-line-${n}`）记成以 `-` 结尾的前缀。 */
  const usersByName = new Map<string, Set<string>>();
  const addUser = (token: string, file: string) => usersByName.set(token, (usersByName.get(token) ?? new Set()).add(file));
  for (const [file, css] of [...appStyles, ...pluginStyles]) {
    css.walkDecls((declaration) => {
      const parent = declaration.parent;
      if (parent?.type !== "atrule" || !("name" in parent) || parent.name !== "theme") {
        for (const token of referencedTokens(declaration.value)) addUser(token, file);
        return;
      }
      // `@theme` 只是把变量映射成类名（--color-foo → bg-foo、text-foo），真正的使用处是写了这些类的组件。
      const name = declaration.prop.replace(/^--(?:text-color|[a-z]+)-/, "").replace(/--line-height$/, "");
      const utility = new RegExp(`[a-z]-${name}(?![\\w-])`);
      for (const [source, code] of sources) {
        if (utility.test(code)) for (const token of referencedTokens(declaration.value)) addUser(token, source);
      }
    });
  }
  for (const [file, code] of sources) for (const match of code.matchAll(/--[a-z][\w-]*/g)) addUser(match[0], file);

  function usersOf(token: string): Set<string> {
    const files = new Set(usersByName.get(token));
    for (const [name, users] of usersByName) {
      if (name.endsWith("-") && token.startsWith(name)) for (const file of users) files.add(file);
    }
    return files;
  }

  it("应用的 :root 变量都有人用", () => {
    expect(light.size).toBeGreaterThan(0);
    const unused = [...light.keys()].filter((token) => !publicTokens.has(token) && usersOf(token).size === 0);
    expect(unused, "没人用的变量直接删掉，连同 .dark 与 @theme 里的同名项").toEqual([]);
  });

  it("只有一个文件在用的变量不放 :root", () => {
    const unexpected = [...light.keys()]
      .filter((token) => !publicTokens.has(token) && !isPalette(token) && !(token in SINGLE_USE_TOKENS) && usersOf(token).size === 1)
      .map((token) => `${token} ← ${[...usersOf(token)][0]}`);
    expect(unexpected, "把取值写进使用它的规则，深色值写在旁边的 .dark 规则里").toEqual([]);

    expect(Object.keys(SINGLE_USE_TOKENS).filter((token) => !light.has(token)), "已删除的变量请从 SINGLE_USE_TOKENS 移除").toEqual([]);
  });

  it("没有只转手另一个变量的变量", () => {
    const forwarding = [...light].filter(([token, value]) => {
      const inDark = dark.get(token) ?? value;
      return !isPalette(token) && inDark === value && /^var\(\s*--[\w-]+\s*\)$/.test(value);
    });
    expect(forwarding.map(([token, value]) => `${token}: ${value}`), "使用处直接用被转手的那个变量").toEqual([]);
  });

  it("应用样式表里的类都有组件在用", () => {
    const words = new Set(sources.flatMap(([, code]) => code.match(/[A-Za-z][\w-]*/g) ?? []));
    // 拼出来的类名：`plan-badge-${variant}`、'drop-target-' + side
    const prefixes = new Set(sources.flatMap(([, code]) =>
      [...code.matchAll(/([A-Za-z][\w-]*[-_])(?:\$\{|["'`]\s*\+)/g)].map((match) => match[1]!)));
    const isUsed = (name: string) => words.has(name) || GENERATED_CLASS.test(name) || [...prefixes].some((prefix) => name.startsWith(prefix));

    const unused = new Set<string>();
    for (const [file, css] of appStyles) {
      css.walkRules((rule) => {
        for (const match of rule.selector.matchAll(/\.([A-Za-z][\w-]*)/g)) if (!isUsed(match[1]!)) unused.add(`${file}: .${match[1]}`);
      });
      css.walkAtRules("utility", (rule) => {
        if (!isUsed(rule.params)) unused.add(`${file}: @utility ${rule.params}`);
      });
    }
    expect([...unused], "没有组件写的类直接删掉").toEqual([]);
  });

  it("应用外壳各层只裁切不滚动，用 clip 不用 hidden", () => {
    const hits = [...scanPattern(SHELL_FILES, /(?<![\w-])overflow-(?:[xy]-)?hidden(?![\w-])/g).values()].flat();
    let shellRules = 0;
    for (const [file, css] of appStyles) {
      css.walkRules((rule) => {
        if (!rule.selectors.some((selector) => SHELL_SELECTOR.test(selector))) return;
        shellRules += 1;
        rule.walkDecls(/^overflow(?:-[xy])?$/, (declaration) => {
          if (/\bhidden\b/.test(declaration.value)) hits.push(`${file}: ${rule.selector}`);
        });
      });
    }
    expect(shellRules).toBeGreaterThan(0);
    expect(hits, "hidden 仍能被聚焦和 scrollIntoView 滚动，外壳会整块错位").toEqual([]);
  });

  it("样式表里不写手型与禁止光标，链接除外", () => {
    const hits: string[] = [];
    for (const [file, css] of appStyles) {
      css.walkDecls("cursor", (declaration) => {
        const selector = (declaration.parent as Rule).selector;
        if (/^(?:pointer|not-allowed)\b/.test(declaration.value) && !/-link\b/.test(selector)) hits.push(`${file}: ${selector}`);
      });
    }
    expect(hits).toEqual([]);
  });

  it(":root 里写了颜色字面量的变量必须在 .dark 里另给取值", () => {
    const missing: string[] = [];
    let checkedCount = 0;
    for (const [file, css] of [...appStyles, ...pluginStyles]) {
      const darkTokens = declaredTokens(css, ".dark");
      for (const [token, value] of declaredTokens(css, ":root")) {
        // 引用 var(--...) 派生的变量会自动随主题切换，只校验写死的色值。
        if (!LITERAL_COLOR_VALUE.test(value)) continue;
        checkedCount += 1;
        if (!darkTokens.has(token) && !SHARED_COLOR_TOKENS.includes(token)) missing.push(`${file}: ${token}`);
      }
    }
    expect(checkedCount).toBeGreaterThan(0);
    expect(missing, "请在对应 CSS 文件的 .dark 块中补充同名暗色 token，防止深色模式融底或对比度失效").toEqual([]);
    expect(SHARED_COLOR_TOKENS.filter((token) => !light.has(token) || dark.has(token)), "已删除或已分明暗的变量请从 SHARED_COLOR_TOKENS 移除").toEqual([]);
  });
});
