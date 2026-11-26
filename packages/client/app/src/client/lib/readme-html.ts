/**
 * 插件详情页的 README 渲染（docs/features/ts-plugin-market.md 的「详情页、来源标签与 README 安全边界」），照 VS Code 的扩展详情页
 * （`markdownDocumentRenderer.ts`、`extensionEditor.ts`）：
 * - Markdown 允许原始 HTML，渲染后按 VS Code 的白名单清洗。README 是第三方写的，清洗之外还放进不跑脚本的 iframe
 *   （`components/react/capabilities/ReadmeView.tsx`），清洗万一漏了什么也执行不了。
 * - 链接只留 http、https、mailto 与页内锚点；其余（含相对路径）去掉地址，显示成纯文字。
 * - 图片与视频只从 https 或非 SVG 的 `data:image/` 加载；别的图片换成替代文字，视频去掉。
 * - 不留 `style`；`class` 只留代码高亮的类名（VS Code 在 span 上只留图标类名，同理），免得 README 借应用的样式类改页面。
 * 和对话的 Markdown（composables/react/markdown.ts）是两套规则：对话不渲染 HTML，外链图片默认显示成链接。
 */
import DOMPurify from "dompurify";
import MarkdownIt from "markdown-it";

const md = new MarkdownIt({ html: true, linkify: true });

/** VS Code 的 `basicMarkupHtmlTags`，加上 `input`（只留禁用的复选框）。 */
const TAGS = [
  "a", "abbr", "b", "bdo", "blockquote", "br", "caption", "cite", "code", "col", "colgroup", "dd", "del", "details",
  "dfn", "div", "dl", "dt", "em", "figcaption", "figure", "h1", "h2", "h3", "h4", "h5", "h6", "hr", "i", "img", "ins",
  "kbd", "label", "li", "mark", "ol", "p", "pre", "q", "rp", "rt", "ruby", "s", "samp", "small", "source", "span",
  "strike", "strong", "sub", "summary", "sup", "table", "tbody", "td", "tfoot", "th", "thead", "time", "tr", "tt", "u",
  "ul", "var", "video", "wbr", "input",
];

/**
 * VS Code 的 `allowedMarkdownHtmlAttributes` 去掉它自己的 `data-*` 与只给内置界面用的 `style`，加上文档渲染另外放行的
 * `name`、`id`、`role`、`tabindex`、`placeholder`；`class` 先放行，渲染后只留代码高亮的类名。
 */
const ATTRIBUTES = [
  "align", "autoplay", "alt", "colspan", "controls", "draggable", "height", "href", "loop", "muted", "playsinline",
  "poster", "rowspan", "src", "target", "title", "type", "width", "start", "checked", "disabled", "value", "name", "id",
  "role", "tabindex", "placeholder", "class",
];

const LINK = /^(https?:|mailto:)/i;
const REMOTE_MEDIA = /^https:/i;
/** 非 SVG 的内嵌图片：SVG 的 data URL 在 vsce 里不许出现，这里同样不加载。 */
const DATA_IMAGE = /^data:image\/(?!svg)[\w.+-]+[;,]/i;
/** markdown-it 给代码块的语言类名，以及 highlight.js 生成的类名（`hljs-keyword`、`function_` 这样的）。 */
const HIGHLIGHT_CLASS = /^(language-[\w+#.-]+|hljs(-[\w-]+)?|[\w-]+_)$/;

export interface ReadmeLabels {
  /** 显示不了的图片换成的文字，`alt` 可能为空。 */
  imageUnavailable(alt: string): string;
}

type Highlighter = typeof import("highlight.js").default;
let highlighter: Promise<Highlighter | undefined> | undefined;

/** 代码高亮按需加载；加载失败时代码块照常显示，只是不上色。 */
function loadHighlighter(): Promise<Highlighter | undefined> {
  highlighter ??= import("highlight.js").then((module) => module.default).catch(() => {
    highlighter = undefined;
    return undefined;
  });
  return highlighter;
}

function allowedMedia(url: string): boolean {
  const value = url.trim();
  return REMOTE_MEDIA.test(value) || DATA_IMAGE.test(value);
}

/** 标题的锚点，照 GitHub（github-slugger）：小写，去掉标点与符号，空格换成连字符；重名的依次加 `-1`、`-2`。 */
export function headingSlug(text: string, seen: Map<string, number>): string {
  const base = text.trim().toLowerCase().replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, "").replace(/ /g, "-");
  const count = seen.get(base) ?? 0;
  seen.set(base, count + 1);
  return count === 0 ? base : `${base}-${count}`;
}

/** 清洗之后按上面的规则收紧链接、媒体、复选框与类名，给标题加锚点。 */
function tighten(root: DocumentFragment, labels: ReadmeLabels) {
  // 先收紧 README 自己写的类名，之后这里加上的占位类名不受影响。
  for (const element of Array.from(root.querySelectorAll("[class]"))) {
    const kept = (element.getAttribute("class") ?? "").split(/\s+/).filter((name) => HIGHLIGHT_CLASS.test(name));
    if (kept.length) element.setAttribute("class", kept.join(" "));
    else element.removeAttribute("class");
  }
  for (const link of Array.from(root.querySelectorAll("a[href]"))) {
    const href = link.getAttribute("href")!.trim();
    if (!LINK.test(href) && !href.startsWith("#")) link.removeAttribute("href");
  }
  for (const image of Array.from(root.querySelectorAll("img"))) {
    if (allowedMedia(image.getAttribute("src") ?? "")) continue;
    const text = root.ownerDocument.createElement("span");
    text.className = "readme-image-unavailable";
    text.textContent = labels.imageUnavailable(image.getAttribute("alt")?.trim() ?? "");
    image.replaceWith(text);
  }
  for (const media of Array.from(root.querySelectorAll("video, source"))) {
    const src = media.getAttribute("src");
    if (src !== null && !allowedMedia(src)) media.remove();
    const poster = media.getAttribute("poster");
    if (poster !== null && !allowedMedia(poster)) media.removeAttribute("poster");
  }
  for (const input of Array.from(root.querySelectorAll("input"))) {
    if (input.getAttribute("type")?.toLowerCase() !== "checkbox") input.remove();
    else input.setAttribute("disabled", "");
  }
  const seen = new Map<string, number>();
  for (const heading of Array.from(root.querySelectorAll("h1, h2, h3, h4, h5, h6"))) {
    const slug = headingSlug(heading.textContent ?? "", seen);
    if (!heading.id && slug) heading.id = slug;
  }
}

/** 给带语言的代码块上色：按清洗后的纯文本重新高亮，高亮结果只有转义过的文字与 `hljs-*` 的 span。 */
async function highlight(root: DocumentFragment) {
  const blocks = Array.from(root.querySelectorAll("pre > code")).flatMap((code) => {
    const lang = Array.from(code.classList).find((name) => name.startsWith("language-"))?.slice("language-".length);
    return lang ? [{ code, lang }] : [];
  });
  if (!blocks.length) return;
  const hljs = await loadHighlighter();
  if (!hljs) return;
  for (const { code, lang } of blocks) {
    if (!hljs.getLanguage(lang)) continue;
    try {
      code.innerHTML = hljs.highlight(code.textContent ?? "", { language: lang }).value;
      code.classList.add("hljs");
    } catch {
      // 高亮出错时保留原样的转义文本。
    }
  }
}

/** 把 README 渲染成清洗过的 HTML 片段（放进 `ReadmeView` 的 iframe）。只在渲染进程里调用：清洗要用到 DOM。 */
export async function renderReadme(source: string, labels: ReadmeLabels): Promise<string> {
  const fragment = DOMPurify.sanitize(md.render(source), {
    ALLOWED_TAGS: TAGS,
    ALLOWED_ATTR: ATTRIBUTES,
    ALLOW_DATA_ATTR: false,
    RETURN_DOM_FRAGMENT: true,
  });
  tighten(fragment, labels);
  await highlight(fragment);
  const holder = document.createElement("div");
  holder.append(fragment);
  return holder.innerHTML;
}
