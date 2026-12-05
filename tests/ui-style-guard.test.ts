import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import postcss from "postcss";
import ts from "typescript";
import { describe, expect, inject, it } from "vitest";
import { firstPartyPluginDirs } from "../scripts/lib/plugin-runtime.mjs";

declare module "vitest" {
  export interface ProvidedContext {
    /**
     * 下游发行版（换了插件运行时）自己的存量基线：`file` 是基线 JSON，键是相对 `root` 的路径。
     * 由它的 vitest 配置的 `provide` 给出，本仓库目录之外、`root` 之下的文件记在这份基线里。本仓库不提供。
     */
    uiStyleBaseline: { root: string; file: string } | undefined;
  }
}

/**
 * UI 风格的静态守卫（规范本身见 packages/design-system 的 README 与 Storybook）。
 *
 * 每条规则按文件计数，与基线比：
 * - 计数超过基线（或基线里没有的文件出现命中）即失败，列出该文件的全部命中；
 * - 计数低于基线也失败，提示收紧基线，保证基线只减不增；
 * - 新规则先统计后拦截：基线里还没有这条规则时，用更新命令记下当前计数，之后只许减少。
 *
 * 更新基线：`UPDATE_UI_STYLE_BASELINE=1 pnpm vitest run tests/ui-style-guard.test.ts`。
 * 更新只把计数往下收（取当前值与原值中较小的一个），不会把增加的写进去；只有基线里还没有的规则才按当前计数记下。
 */
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const BASELINE_FILE = join(ROOT, "tests/ui-style-baseline.json");
const UPDATE = process.env.UPDATE_UI_STYLE_BASELINE === "1";
const APP_CLIENT_DIR = join(ROOT, "packages/client/app/src/client");
const APP_STYLES_DIR = join(APP_CLIENT_DIR, "styles");
const DESIGN_SYSTEM_DIR = join(ROOT, "packages/design-system");
const DESIGN_SYSTEM_SRC = join(DESIGN_SYSTEM_DIR, "src");
const SETTINGS_DIR = join(APP_CLIENT_DIR, "components/react/settings");
/** 随插件运行时分发的一方插件的界面一半（scripts/lib/plugin-runtime.mjs），下游发行版换了运行时时也包括它的插件。 */
const PLUGIN_CLIENT_DIRS = firstPartyPluginDirs().map((dir) => join(dir, "src/client")).filter((dir) => existsSync(dir));
const DOWNSTREAM = inject("uiStyleBaseline");

const SETTINGS_PRIMITIVES = new Set(["SettingsPage.tsx", "SettingsGroup.tsx", "SettingsRow.tsx", "SettingsSegmented.tsx"]);

/**
 * 调色板刻度色的豁免：文件类型图标按语言、格式的品牌色着色（TypeScript 蓝、Rust 橙这类），颜色认的是文件类型，
 * 不随主题与语义变化，不属于界面配色，设计系统也不为它们设 token。只豁免这条规则，不计入存量。
 */
const PALETTE_EXEMPT = new Set([join(APP_CLIENT_DIR, "lib/file-icon-metadata.ts")]);

type Baseline = Record<string, Record<string, number>>;

function walk(dir: string, ext: RegExp): string[] {
  if (!existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry !== "node_modules" && entry !== "dist") results.push(...walk(full, ext));
    } else if (ext.test(entry) && !/\.test\.[a-z]+$/.test(entry)) {
      results.push(full);
    }
  }
  return results;
}

const TS = /\.(ts|tsx)$/;
const sorted = (files: string[]) => [...new Set(files)].sort();

/** 应用的界面代码、设计系统组件（应用与插件经 SDK 用的同一份）与一方插件的界面一半。 */
const UI_FILES = sorted([APP_CLIENT_DIR, DESIGN_SYSTEM_SRC, ...PLUGIN_CLIENT_DIRS].flatMap((dir) => walk(dir, TS)));
/** 设计系统之外的界面代码：转圈、标签页、按钮这些写法在设计系统里就是组件本身的实现。 */
const CONSUMER_FILES = UI_FILES.filter((file) => !file.startsWith(DESIGN_SYSTEM_SRC));
/** 应用与一方插件自己的样式表（设计系统的样式表是规范本身，不在内）。 */
const CONSUMER_CSS = sorted([APP_STYLES_DIR, ...PLUGIN_CLIENT_DIRS].flatMap((dir) => walk(dir, /\.css$/)));

/** 行内 `//`、`/*`、`*` 开头的注释行不计。 */
function isCommentLine(line: string): boolean {
  const trimmed = line.trimStart();
  return trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*");
}

/** 逐行匹配，返回每个文件的命中描述（`路径:行 (命中)`）。 */
function scanLines(files: string[], pattern: RegExp): Map<string, string[]> {
  const hits = new Map<string, string[]>();
  for (const file of files) {
    const lines = readFileSync(file, "utf8").split(/\r?\n/);
    const found: string[] = [];
    lines.forEach((line, index) => {
      if (isCommentLine(line)) return;
      const matches = line.match(pattern);
      if (matches) for (const match of matches) found.push(`${index + 1} (${match})`);
    });
    if (found.length) hits.set(file, found);
  }
  return hits;
}

/** 选择器带 `:focus` 的规则里画焦点提示的声明（outline、box-shadow、描边色），`none` / `0` 这类清除默认外框的不算。 */
function scanFocusStyles(files: string[]): Map<string, string[]> {
  const hits = new Map<string, string[]>();
  for (const file of files) {
    const found: string[] = [];
    postcss.parse(readFileSync(file, "utf8")).walkRules((rule) => {
      if (!/:focus/.test(rule.selector)) return;
      rule.walkDecls(/^(outline|outline-color|box-shadow|border-color)$/, (decl) => {
        if (/^(none|0|0px|transparent)$/.test(decl.value.trim())) return;
        found.push(`${decl.source?.start?.line ?? 0} (${rule.selector} { ${decl.prop} })`);
      });
    });
    if (found.length) hits.set(file, found);
  }
  return hits;
}

/**
 * 逐个列出 Button / IconButton 的 className 里的类名（附所在行与标签名），供下面两条规则各自过滤。
 * className 里引用同文件的常量（`const buttonClass = '…'`）时按常量的字面量一起查。
 */
function buttonClassTokens(file: string): { line: number; tag: string; token: string }[] {
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const constants = new Map<string, ts.Expression>();
  const collect = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) constants.set(node.name.text, node.initializer);
    ts.forEachChild(node, collect);
  };
  collect(source);
  const literals = (node: ts.Node, out: string[], seen: Set<string>) => {
    if (ts.isStringLiteralLike(node)) out.push(node.text);
    else if (ts.isTemplateExpression(node)) {
      out.push(node.head.text);
      for (const span of node.templateSpans) {
        literals(span.expression, out, seen);
        out.push(span.literal.text);
      }
    } else if (ts.isIdentifier(node) && constants.has(node.text) && !seen.has(node.text)) {
      seen.add(node.text);
      literals(constants.get(node.text)!, out, seen);
    } else {
      // 回调不能有返回值：forEachChild 遇到真值就停，cn(...) 的后续参数、条件表达式的分支都会漏掉
      ts.forEachChild(node, (child) => {
        literals(child, out, seen);
      });
    }
    return out;
  };
  const tokens: { line: number; tag: string; token: string }[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = node.tagName.getText(source);
      if (tag === "Button" || tag === "IconButton") {
        for (const attribute of node.attributes.properties) {
          if (!ts.isJsxAttribute(attribute) || attribute.name.getText(source) !== "className" || !attribute.initializer) continue;
          const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
          for (const token of literals(attribute.initializer, [], new Set()).join(" ").split(/\s+/)) {
            if (token) tokens.push({ line, tag, token });
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return tokens;
}

function scanButtonClasses(files: string[], match: (tag: string, token: string) => boolean): Map<string, string[]> {
  const hits = new Map<string, string[]>();
  for (const file of files.filter((name) => name.endsWith(".tsx"))) {
    const found = buttonClassTokens(file)
      .filter(({ tag, token }) => match(tag, token))
      .map(({ line, tag, token }) => `${line} (${tag} ${token})`);
    if (found.length) hits.set(file, found);
  }
  return hits;
}

/**
 * Button / IconButton 的 className 里与档位冲突的尺寸类。档位给按钮定高度（IconButton 还定宽度），className 再写一个，
 * 谁生效取决于样式表里的先后而不是写的先后（第 2 阶段迁移后按钮悄悄变大就是这样来的），所以只许用 size 选档：
 * - 两者都不许写高度：size-*、h-*、min-h-*、max-h-*；
 * - IconButton 另外不许写宽度：w-*、min-w-*、max-w-*。文字按钮的宽度不归档位管，w-full、最小宽度、分裂按钮 20px 的箭头段照写；
 * - 带变体前缀的不算（如 `[&_svg]:size-4` 改的是图标，归下面的外观规则）。
 */
function scanButtonSizes(files: string[]): Map<string, string[]> {
  const HEIGHT = /^!?-?(?:size|h|min-h|max-h)-/;
  const WIDTH = /^!?-?(?:w|min-w|max-w)-/;
  return scanButtonClasses(files, (tag, token) => HEIGHT.test(token) || (tag === "IconButton" && WIDTH.test(token)));
}

/** 去掉类名的变体前缀（hover:、data-[state=open]:、[&_svg]: 等），方括号里的冒号不算分隔 */
function utilityOf(token: string): string {
  let depth = 0;
  let start = 0;
  for (let index = 0; index < token.length; index++) {
    const char = token[index];
    if (char === "[") depth++;
    else if (char === "]") depth--;
    else if (char === ":" && depth === 0) start = index + 1;
  }
  return token.slice(start).replace(/^!/, "");
}

/**
 * Button / IconButton 的 className 里改外观的类。外观由 variant 与 size 决定：className 再写颜色、字号，
 * 盖掉的是设计系统的取值，同一页里就会出现两种按钮（第 3 阶段换完组件后观感没变、同列按钮大小不一就是这样来的）。
 * 缺某种外观时补 variant 或组件（README「按钮」），不在调用处改。算外观的有：
 * - 颜色：bg-*、text-<颜色>、border-*、ring-*、outline-*、decoration-*；
 * - 文字：text-<字号>、font-<字重或字族>、tracking-*、leading-*、underline；
 * - 形状与层次：rounded-*、shadow-*、scale-*；
 * - 图标尺寸：带变体前缀的 size-* / w-* / h-*（如 `[&_svg]:size-4`），图标随档位；
 * 带不带 hover: 等前缀都算。布局类（外边距、内边距、gap、宽度、对齐、定位、透明度、显隐）不算。
 */
function scanButtonAppearance(files: string[]): Map<string, string[]> {
  const APPEARANCE =
    /^-?(?:bg|text|font|border|ring|outline|decoration|tracking|leading|rounded|shadow|scale)(?:-|$)|^(?:underline|no-underline|italic)$/;
  const LAYOUT_TEXT = /^text-(?:left|center|right|start|end|justify|wrap|nowrap|balance|pretty|ellipsis|clip)$/;
  const ICON_SIZE = /^-?(?:size|w|h)-/;
  return scanButtonClasses(files, (_tag, token) => {
    const utility = utilityOf(token);
    if (utility !== token.replace(/^!/, "") && ICON_SIZE.test(utility)) return true;
    return APPEARANCE.test(utility) && !LAYOUT_TEXT.test(utility);
  });
}

interface Rule {
  id: string;
  title: string;
  scan(): Map<string, string[]>;
}

/** 旧字号：应用自己的 text-3xs/2xs/nav/composer/chat/chat-code 与 Tailwind 默认字号档。 */
const LEGACY_TEXT = "(?:3xs|2xs|nav|composer|chat-code|chat|xs|sm|base|lg|xl|[2-9]xl)";

const RULES: Rule[] = [
  {
    id: "arbitrary-font-px",
    title: "不写 text-[Npx] 任意像素字号",
    scan: () => scanLines(UI_FILES, /\btext-\[\d+(?:\.\d+)?px\]/g),
  },
  {
    id: "palette-scale",
    title: "不写 Tailwind 调色板刻度色",
    scan: () =>
      scanLines(
        UI_FILES.filter((file) => !PALETTE_EXEMPT.has(file)),
        /(?<![A-Za-z0-9_-])(?:bg|text|border|ring|from|to|via)-(?:red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|slate|gray|zinc|neutral|stone)-\d{2,3}\b/g,
      ),
  },
  {
    id: "hard-focus-ring",
    title: "不写硬聚焦环（focus-visible:ring-2 / ring-offset-*）",
    scan: () => scanLines(UI_FILES, /\bfocus-visible:ring-2\b|(?<![A-Za-z0-9_-])ring-offset-/g),
  },
  {
    id: "settings-shell",
    title: "设置页不手写主标题、列宽、卡片外壳与逐行分隔线",
    scan: () =>
      scanLines(
        walk(SETTINGS_DIR, TS).filter((file) => !SETTINGS_PRIMITIVES.has(basename(file))),
        /<h2[^>]*text-2xl|\bmax-w-4xl\b|border-t border-border\/60|rounded-surface border border-border\/70 bg-card/g,
      ),
  },
  {
    id: "removed-libs",
    title: "不重新引入 lucide-react 或 reka-ui",
    scan: () => scanLines(UI_FILES, /from\s+["'](?:lucide-react|reka-ui)(?:\/[^"']*)?["']/g),
  },
  {
    // 设计系统是唯一的 Radix 使用者：应用与插件自己引入的话，本机装了两份依赖时会拿到另一份 Radix，
    // 与设计系统组件混用时 Context 对不上（如 `MenuItem must be used within Menu`），弹层叠放也互相看不见
    id: "radix-outside-design-system",
    title: "不直接引入 @radix-ui，经设计系统的组件使用",
    scan: () => scanLines(CONSUMER_FILES, /from\s+["']@radix-ui\/[^"']+["']/g),
  },
  {
    // 组件表达不了的特殊层才用设计系统转出的原语自拼（README「弹窗、菜单与 Tooltip」列出的几处），存量只减不增
    id: "radix-primitive",
    title: "Radix 原语只给 README 列出的特殊层，新代码用设计系统组件",
    scan: () => scanLines(CONSUMER_FILES, /\b(?:Dialog|Popover|Slider)Primitive\./g),
  },
  {
    id: "legacy-font-size",
    title: "字号只用 caption / small / control / body / subtitle / title / headline 七档",
    scan: () => scanLines(UI_FILES, new RegExp(`(?<![\\w-])text-${LEGACY_TEXT}(?![\\w-])`, "g")),
  },
  {
    id: "legacy-font-size-css",
    title: "样式表里的字号只用七档语义 token",
    scan: () =>
      scanLines(
        CONSUMER_CSS,
        new RegExp(`font-size:\\s*(?:[\\d.]+(?:px|rem)|var\\(--(?:text-${LEGACY_TEXT}|chat-font-size|chat-code-font-size)\\))`, "g"),
      ),
  },
  {
    id: "legacy-focus",
    title: "焦点提示只用统一焦点环（focus-ring / focus-field）",
    scan: () => scanLines(CONSUMER_FILES, /\bring-\[\d+px\]|(?<![\w-])soft-ring(?:-active)?(?![\w-])/g),
  },
  {
    id: "legacy-focus-css",
    title: "样式表不手写焦点样式",
    scan: () => scanFocusStyles(CONSUMER_CSS),
  },
  {
    // 局部叠放（同一容器里谁压谁）用 z-10 及以下照常写；跨区域的层级用 sticky / dock / overlay / toast 四档 token
    id: "z-index-magic",
    title: "层级用 --z-sticky / --z-dock / --z-overlay / --z-toast，不写魔数",
    scan: () => scanLines(CONSUMER_FILES, /(?<![\w-])z-(?:\[\d+\]|20|30|40|50)(?![\w-])/g),
  },
  {
    id: "z-index-magic-css",
    title: "样式表的层级用 token，不写 20 及以上的魔数",
    scan: () => scanLines(CONSUMER_CSS, /z-index:\s*(?:[2-9]\d|\d{3,})\b/g),
  },
  {
    id: "hand-spinner",
    title: "等待指示用 Spinner / 按钮的 loading，不手写 animate-spin",
    scan: () => scanLines(CONSUMER_FILES, /\banimate-spin\b/g),
  },
  {
    id: "hand-disclosure",
    title: "默认收起的内容用 Disclosure，不手写 <details> / <summary>",
    scan: () => scanLines(CONSUMER_FILES, /<summary\b/g),
  },
  {
    id: "hand-tablist",
    title: "标签页与分段控件用 Tabs / SegmentedControl，不手写 tablist",
    scan: () => scanLines(CONSUMER_FILES, /role=(?:\{)?["']tablist["']/g),
  },
  {
    id: "button-size-override",
    title: "Button / IconButton 不在 className 里改尺寸，用 size 选档",
    scan: () => scanButtonSizes(CONSUMER_FILES),
  },
  {
    id: "button-appearance-override",
    title: "Button / IconButton 不在 className 里改外观（颜色、字号字重、圆角、阴影、描边、图标尺寸），用 variant 与 size",
    scan: () => scanButtonAppearance(CONSUMER_FILES),
  },
  {
    // 不会清零：README「按钮」一节列出的合理手写（整行折叠触发器、面包屑 tab 等）保留
    id: "raw-button",
    title: "能用 Button / IconButton 就不手写 <button>",
    scan: () => scanLines(CONSUMER_FILES, /<button\b/g),
  },
];

/** 文件归哪份基线：本仓库目录下的归本仓库，其余（下游发行版自己的插件）归下游。 */
function owner(file: string): { root: string; file: string } {
  if (!relative(ROOT, file).startsWith("..")) return { root: ROOT, file: BASELINE_FILE };
  if (!DOWNSTREAM) throw new Error(`${file} 不在本仓库内，也没有下游基线`);
  return DOWNSTREAM;
}

const keyOf = (file: string) => relative(owner(file).root, file).replaceAll("\\", "/");

function readBaseline(file: string): Baseline {
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Baseline) : {};
}

const baselines = new Map<string, Baseline>([[BASELINE_FILE, readBaseline(BASELINE_FILE)]]);
if (DOWNSTREAM) baselines.set(DOWNSTREAM.file, readBaseline(DOWNSTREAM.file));

/**
 * 清零的文件不留条目，键按字母序，便于审阅差异。清零的规则保留空对象：它表示「已登记、不许出现」，
 * 删掉的话下次会被当成新规则，更新命令又能把新增的写进去。
 */
function writeBaseline(file: string, baseline: Baseline) {
  const tidy: Baseline = {};
  for (const id of Object.keys(baseline).sort()) {
    const entries = Object.entries(baseline[id]!).filter(([, count]) => count > 0).sort(([a], [b]) => a.localeCompare(b));
    tidy[id] = Object.fromEntries(entries);
  }
  writeFileSync(file, `${JSON.stringify(tidy, null, 2)}\n`);
}

describe("UI 风格规范静态守卫", () => {
  for (const rule of RULES) {
    it(rule.title, () => {
      const hits = rule.scan();
      const grown: string[] = [];
      const shrunk: string[] = [];

      for (const [baselineFile, baseline] of baselines) {
        const recorded = baseline[rule.id];
        const scope = baselineFile === BASELINE_FILE ? ROOT : DOWNSTREAM!.root;
        const current = new Map<string, number>();
        for (const [file, found] of hits) {
          if (owner(file).file === baselineFile) current.set(keyOf(file), found.length);
        }

        // 新规则：先统计，更新命令把当前计数记成起点
        if (!recorded) {
          if (UPDATE) baseline[rule.id] = Object.fromEntries(current);
          else if (current.size) grown.push(`基线里还没有规则 ${rule.id}（${baselineFile}），先用 UPDATE_UI_STYLE_BASELINE=1 记下当前计数`);
          continue;
        }

        for (const [key, count] of current) {
          const allowed = recorded[key] ?? 0;
          if (count > allowed) {
            const found = hits.get(join(scope, key))!;
            grown.push(...found.map((hit) => `${key}:${hit}`), `  └ ${key}：${count} 处，基线 ${allowed}`);
          }
        }
        for (const [key, allowed] of Object.entries(recorded)) {
          const count = current.get(key) ?? 0;
          if (count < allowed) {
            if (UPDATE) recorded[key] = count;
            else shrunk.push(`${key}：${allowed} → ${count}`);
          }
        }
      }

      expect(grown, "新增了旧写法：基线只许减少").toEqual([]);
      expect(shrunk, "存量已减少，请用 UPDATE_UI_STYLE_BASELINE=1 收紧基线").toEqual([]);
    });
  }

  it("@theme inline 的单词型 --text-* 字号 token 全部登记在设计系统 cn 的 extendTailwindMerge", () => {
    // 应用的旧字号与设计系统的语义字号都会经同一个 cn 合并（应用把 className 传给设计系统组件时也是），两处都要登记
    const stylesheets = [join(APP_STYLES_DIR, "index.css"), join(DESIGN_SYSTEM_SRC, "extend.css")];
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

    const utils = readFileSync(join(DESIGN_SYSTEM_SRC, "lib/cn.ts"), "utf8");
    const fontSizeGroup = /"font-size"\s*:\s*\[\s*\{\s*text\s*:\s*\[([^\]]+)\]/.exec(utils)?.[1] ?? "";
    const registered = new Set([...fontSizeGroup.matchAll(/["']([^"']+)["']/g)].map((m) => m[1]!));

    const missing = [...declaredWordSizes].filter((token) => !registered.has(token));
    expect(missing, "请在 packages/design-system/src/lib/cn.ts 的 extendTailwindMerge 补充字号 token").toEqual([]);
  });

  it("@theme inline 的单词型 --spacing-* / --shadow-* 档位全部登记在设计系统 cn 的 theme", () => {
    // 没登记的档位 tailwind-merge 认不出（h-control-lg 不算高度类）或认错组（shadow-overlay 当成阴影颜色），合并结果就取决于样式表的先后
    const stylesheets = [join(APP_STYLES_DIR, "index.css"), join(DESIGN_SYSTEM_SRC, "extend.css")];
    const utils = readFileSync(join(DESIGN_SYSTEM_SRC, "lib/cn.ts"), "utf8");
    for (const scale of ["spacing", "shadow"]) {
      const declared = new Set<string>();
      for (const file of stylesheets) {
        const themeBlock = /@theme\s+inline\s*\{([\s\S]*?)\n\}/.exec(readFileSync(file, "utf8"))?.[1] ?? "";
        for (const match of themeBlock.matchAll(new RegExp(`^\\s*--${scale}-([a-z][a-z0-9-]*):`, "gm"))) declared.add(match[1]!);
      }
      const list = new RegExp(`\\b${scale}\\s*:\\s*\\[([^\\]]*)\\]`).exec(utils)?.[1] ?? "";
      const registered = new Set([...list.matchAll(/["']([^"']+)["']/g)].map((m) => m[1]!));
      const missing = [...declared].filter((token) => !registered.has(token));
      expect(missing, `请在 packages/design-system/src/lib/cn.ts 的 extendTailwindMerge 的 theme.${scale} 补充档位`).toEqual([]);
    }
  });

  if (UPDATE) {
    it("写回基线", () => {
      for (const [file, baseline] of baselines) writeBaseline(file, baseline);
    });
  }
});
