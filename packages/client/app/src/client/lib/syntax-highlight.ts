import type { HLJSApi } from "highlight.js";

/**
 * 语法着色公共工具：扩展名 → highlight.js 语言映射、
 * 面向源码视图的“整段高亮 → 嵌套 span 树 → 按行切分”，
 * 以及面向 diff 场景的“逐行高亮 → 扁平 token 流”转换。
 */

export interface SyntaxToken {
  text: string;
  /** highlight.js 的 token 类名（如 "hljs-keyword"），空串表示无着色 */
  className: string;
}

/** hljs 输出的结构：原文文本，或带 hljs 类名的 span（可嵌套，如字符串里的插值） */
export type SyntaxNode = string | SyntaxSpan;

export interface SyntaxSpan {
  className: string;
  children: SyntaxNode[];
}

// 常见扩展名 → highlight.js 语言标识；不在表内的直接拿扩展名向 hljs 试探
const EXTENSION_LANGUAGES: Record<string, string> = {
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  cts: "typescript",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  rs: "rust",
  py: "python",
  rb: "ruby",
  kt: "kotlin",
  cc: "cpp",
  hpp: "cpp",
  h: "c",
  cs: "csharp",
  sh: "bash",
  zsh: "bash",
  yml: "yaml",
  toml: "ini",
  vue: "xml",
  html: "xml",
  htm: "xml",
  svelte: "xml",
};

export function languageForPath(path: string): string | undefined {
  const fileName = path.replace(/\\/g, "/").split("/").pop() ?? "";
  const dotIndex = fileName.lastIndexOf(".");
  if (dotIndex <= 0) return undefined;
  const extension = fileName.slice(dotIndex + 1).toLowerCase();
  return Object.prototype.hasOwnProperty.call(EXTENSION_LANGUAGES, extension) ? EXTENSION_LANGUAGES[extension] : extension;
}

let hljsPromise: Promise<HLJSApi> | undefined;

function ensureHljs(): Promise<HLJSApi> {
  if (!hljsPromise) {
    hljsPromise = import("highlight.js").then((mod) => mod.default);
  }
  return hljsPromise;
}

// hljs 的 HTML 只有三种片段：`<span class="…">`、`</span>` 与转义后的文本（文本里不会有 `<`）
const HIGHLIGHTED_HTML_TOKEN = /<span class="([^"]*)">|<\/span>|[^<]+|</g;
// hljs escapeHTML 只转义这五个字符
const HTML_ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#x27;": "'",
};

/**
 * 把 hljs 输出的 HTML 还原成 span 树，文本拼接恒等于原文。
 * 结果只作为 React 文本与 className 渲染，不当作 HTML 插入，解析有偏差也只会显示错、不会注入；
 * 不用 DOMParser：一次解析几十万字符的 HTML 更慢，且 HTML 解析会把 `\r` 规整成 `\n`，
 * 文本与原文不再逐字符对应。
 */
export function parseHighlightedHtml(html: string): SyntaxNode[] {
  const root: SyntaxNode[] = [];
  const stack: SyntaxNode[][] = [root];
  for (const [token, className] of html.matchAll(HIGHLIGHTED_HTML_TOKEN)) {
    const children = stack[stack.length - 1];
    if (className !== undefined) {
      const span: SyntaxSpan = { className, children: [] };
      children.push(span);
      stack.push(span.children);
    } else if (token === "</span>") {
      if (stack.length > 1) stack.pop();
    } else {
      children.push(
        token.replace(/&(?:amp|lt|gt|quot|#x27);/g, (entity) => HTML_ENTITIES[entity]),
      );
    }
  }
  return root;
}

/**
 * 按换行把 span 树切成逐行的树：
 * 跨行的 span 在行尾闭合、在下一行按原嵌套重新打开，每行单独渲染时着色不断。
 * 行数恒等于 `text.split("\n").length`。
 */
export function splitSyntaxLines(nodes: readonly SyntaxNode[]): SyntaxNode[][] {
  const lines: SyntaxNode[][] = [];
  // 当前行的根节点列表，以及当前打开的 span（外到内）；新内容写进最内层 span，没有打开的 span 时写进行根
  let line: SyntaxNode[] = [];
  let open: SyntaxSpan[] = [];
  const openSpan = (className: string) => {
    const span: SyntaxSpan = { className, children: [] };
    (open[open.length - 1]?.children ?? line).push(span);
    open.push(span);
  };
  const breakLine = () => {
    lines.push(line);
    const classNames = open.map((span) => span.className);
    line = [];
    open = [];
    classNames.forEach(openSpan);
  };
  const walk = (list: readonly SyntaxNode[]) => {
    for (const node of list) {
      if (typeof node === "string") {
        node.split("\n").forEach((part, index) => {
          if (index) breakLine();
          if (part) (open[open.length - 1]?.children ?? line).push(part);
        });
        continue;
      }
      openSpan(node.className);
      walk(node.children);
      open.pop();
    }
  };
  walk(nodes);
  lines.push(line);
  return lines;
}

/**
 * 整段一次高亮，多行注释、模板字符串等跨行结构着色准确；
 * 逐行渲染时再用 splitSyntaxLines 切行。语言无效或高亮失败时返回 null（显示纯文本）。
 */
export async function highlightSource(
  text: string,
  language: string,
): Promise<SyntaxNode[] | null> {
  const hljs = await ensureHljs();
  if (!hljs.getLanguage(language)) return null;
  try {
    return parseHighlightedHtml(
      hljs.highlight(text, { language, ignoreIllegals: true }).value,
    );
  } catch {
    return null;
  }
}

/** 把 span 树摊平成 (text, className) 序列，嵌套时取最内层非空类名 */
function flattenSyntax(nodes: readonly SyntaxNode[], className = ""): SyntaxToken[] {
  return nodes.flatMap((node) =>
    typeof node === "string"
      ? [{ text: node, className }]
      : flattenSyntax(node.children, node.className || className),
  );
}

/**
 * 对多行文本逐行独立高亮。跨行结构（多行注释等）会有轻微误差，
 * 换取按行渲染 diff 时可以任意混排新旧行。语言无效时返回 null。
 */
export async function tokenizeLines(
  lines: string[],
  language: string,
): Promise<SyntaxToken[][] | null> {
  const hljs = await ensureHljs();
  if (!hljs.getLanguage(language)) return null;
  return lines.map((line) => {
    if (!line) return [];
    try {
      return flattenSyntax(
        parseHighlightedHtml(
          hljs.highlight(line, { language, ignoreIllegals: true }).value,
        ),
      );
    } catch {
      return [{ text: line, className: "" }];
    }
  });
}
