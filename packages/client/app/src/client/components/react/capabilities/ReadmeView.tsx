import { useEffect, useRef, useState } from "react";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { renderReadme } from "@/lib/readme-html";

/**
 * iframe 的 CSP，同 VS Code 扩展详情页的 webview：不跑脚本，图片与视频只从 https 或 data: 来，样式只有这里内联的应用样式。
 * 再加上 `sandbox` 不给 `allow-scripts`，README 里即使有清洗漏掉的东西也执行不了。
 */
const CSP = "default-src 'none'; img-src https: data:; media-src https:; script-src 'none'; style-src 'unsafe-inline'";

/**
 * 只给 README 的几条样式。正文沿用对话 Markdown 的 `.markdown-view`；应用给 html/body 定的整屏高度与隐藏滚动要去掉，
 * 高度由外层按内容撑开。图片改回行内：README 常把一排徽章写在同一段里。
 */
const README_CSS = `
html, body { height: auto; overflow: hidden; background: transparent; margin: 0; }
img { display: inline; margin: 0; border: 0; border-radius: 0; vertical-align: middle; max-width: 100%; height: auto; }
p > img:only-child, p > a:only-child > img { display: block; }
a[href] { color: var(--primary); text-decoration: none; cursor: pointer; }
a[href]:hover { text-decoration: underline; }
summary { cursor: pointer; }
kbd { font-family: var(--inline-code-font-family); font-size: 0.85em; padding: 0.1em 0.4em; border: 1px solid var(--border); border-radius: 0.25rem; }
.readme-image-unavailable { color: var(--muted-foreground); font-size: var(--text-xs); }
`;

/** 应用当前的全部样式规则：iframe 里没有应用的样式表，抄成一段内联样式，主题与字号就和外面一致。读不到的样式表跳过。 */
function appStyles(): string {
  let css = "";
  for (const sheet of Array.from(document.styleSheets)) {
    try {
      for (const rule of Array.from(sheet.cssRules)) css += `${rule.cssText}\n`;
    } catch {
      // 跨源的样式表读不到规则；应用自己的样式都同源。
    }
  }
  // 样式文本里出现 </style 会提前结束这段样式。
  return css.replace(/<\/style/gi, "<\\/style");
}

/** 把外层 html 的属性（主题的类名、内联的主题变量、语言）抄到 iframe 的 html 上：明暗主题与字号设置靠它们。 */
function mirrorRoot(target: HTMLElement) {
  const source = document.documentElement;
  for (const { name } of Array.from(target.attributes)) if (!source.hasAttribute(name)) target.removeAttribute(name);
  for (const { name, value } of Array.from(source.attributes)) target.setAttribute(name, value);
}

/** README 里的页内锚点：先按 id，再按 `<a name>`（GitHub 风格的 README 两种都用）。 */
function anchorTarget(doc: Document, hash: string): Element | null {
  let name = hash.slice(1);
  try {
    name = decodeURIComponent(name);
  } catch {
    // 不是合法的百分号编码时按原样找。
  }
  return name ? doc.getElementById(name) ?? doc.getElementsByName(name)[0] ?? null : null;
}

/**
 * 插件详情页的 README。渲染与清洗见 `lib/readme-html.ts`；这里把结果放进不跑脚本的
 * iframe，高度随内容撑开，链接点击由外层接管：页内锚点就地跳转，其余交给 `onOpenLink`（外链确认）。
 */
export function ReadmeView({ source, onOpenLink }: { source: string; onOpenLink: (href: string) => void }) {
  const { t } = useCoreMessages();
  /** iframe 的整份文档；渲染完之前为 null。 */
  const [doc, setDoc] = useState<string | null>(null);
  const [height, setHeight] = useState(0);
  const frame = useRef<HTMLIFrameElement>(null);
  // iframe 里长生命周期的点击回调要拿到最新的 onOpenLink。
  const openLink = useRef(onOpenLink);
  useEffect(() => {
    openLink.current = onOpenLink;
  }, [onOpenLink]);

  useEffect(() => {
    let current = true;
    setDoc(null);
    void renderReadme(source, {
      imageUnavailable: (alt) =>
        alt ? t("capabilityCenter.tsPlugins.readmeImageUnavailable", { alt }) : t("capabilityCenter.tsPlugins.readmeImageUnavailableNoAlt"),
    }).then((html) => {
      if (current) {
        setDoc(
          `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${CSP}"><style>${appStyles()}${README_CSS}</style></head><body><div class="markdown-view text-selectable">${html}</div></body></html>`,
        );
      }
    });
    return () => {
      current = false;
    };
  }, [source, t]);

  // 每次换了内容 iframe 都会重新加载；在 load 里接上点击、高度与主题，下一次加载或卸载时撤掉。
  useEffect(() => {
    const element = frame.current;
    if (!element || doc === null) return;
    let teardown: (() => void) | undefined;
    const attach = () => {
      teardown?.();
      const inner = element.contentDocument;
      if (!inner?.body) return;
      const click = (event: MouseEvent) => {
        // 事件来自 iframe 的文档，跨文档时 instanceof 不成立，按方法判断。
        const target = event.target as Element | null;
        const link = typeof target?.closest === "function" ? target.closest("a[href]") : null;
        if (!link) return;
        event.preventDefault();
        if (event.type === "auxclick" && event.button !== 1) return;
        const href = link.getAttribute("href") ?? "";
        if (href.startsWith("#")) anchorTarget(inner, href)?.scrollIntoView({ block: "start" });
        else openLink.current(href);
      };
      inner.addEventListener("click", click);
      inner.addEventListener("auxclick", click);
      const resize = new ResizeObserver(() => setHeight(inner.documentElement.scrollHeight));
      resize.observe(inner.body);
      mirrorRoot(inner.documentElement);
      const theme = new MutationObserver(() => mirrorRoot(inner.documentElement));
      theme.observe(document.documentElement, { attributes: true });
      teardown = () => {
        inner.removeEventListener("click", click);
        inner.removeEventListener("auxclick", click);
        resize.disconnect();
        theme.disconnect();
      };
    };
    element.addEventListener("load", attach);
    if (element.contentDocument?.readyState === "complete" && element.contentDocument.body?.childElementCount) attach();
    return () => {
      element.removeEventListener("load", attach);
      teardown?.();
    };
  }, [doc]);

  if (doc === null) return null;
  return (
    <iframe
      ref={frame}
      title={t("capabilityCenter.tsPlugins.readmeTitle")}
      sandbox="allow-same-origin"
      srcDoc={doc}
      className="block w-full border-0 bg-transparent"
      style={{ height }}
    />
  );
}
