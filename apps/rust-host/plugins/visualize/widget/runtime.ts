import { App, PostMessageTransport } from "@modelcontextprotocol/ext-apps";

export type VisualizeTheme = "light" | "dark";
export type VisualizeDisplayMode = "inline" | "fullscreen";

const VOID_HTML_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

const VENDOR_CDN_FALLBACKS: ReadonlyArray<readonly [RegExp, string]> = [
  [/(['"])\/vendor\/mermaid\.min\.js\1/g, "$1https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.min.js$1"],
  [/(['"])\/vendor\/echarts\.min\.js\1/g, "$1https://cdn.jsdelivr.net/npm/echarts@5/dist/echarts.min.js$1"],
  [/(['"])\/vendor\/katex\.min\.js\1/g, "$1https://cdn.jsdelivr.net/npm/katex@0.16/dist/katex.min.js$1"],
  [/(['"])\/vendor\/katex\.min\.css\1/g, "$1https://cdn.jsdelivr.net/npm/katex@0.16/dist/katex.min.css$1"],
];

interface UiLabels {
  loadingFallback: string;
  copyImage: string;
  copyCode: string;
  copied: string;
  downloadSvg: string;
  downloadHtml: string;
  expandSidePanel: string;
  exitSidePanel: string;
}

const ZH_LABELS: UiLabels = {
  loadingFallback: "正在生成可视化内容…",
  copyImage: "复制图片",
  copyCode: "复制代码",
  copied: "已复制",
  downloadSvg: "下载 SVG",
  downloadHtml: "下载 HTML",
  expandSidePanel: "在侧栏展开",
  exitSidePanel: "退出侧栏",
};

const EN_LABELS: UiLabels = {
  loadingFallback: "Rendering visualization…",
  copyImage: "Copy image",
  copyCode: "Copy code",
  copied: "Copied",
  downloadSvg: "Download SVG",
  downloadHtml: "Download HTML",
  expandSidePanel: "Open in side panel",
  exitSidePanel: "Exit side panel",
};

export function labelsForLocale(locale: string | undefined): UiLabels {
  return locale && locale.toLowerCase().startsWith("en") ? EN_LABELS : ZH_LABELS;
}

export function isSvgWidgetCode(code: string): boolean {
  return /^<svg[\s>]/i.test(code.trimStart());
}

/**
 * 清理流式半截输入中的危险或未闭合片段：
 * 1. 流式阶段一律剥离 `<script>`，防止半截脚本语法报错或反复初始化图表实例；
 * 2. 剥离尚未闭合的 `<style>` 与注释，防止 CSS 源码在 `</style>` 到达前裸露成页面正文；
 * 3. 剥离末尾未写完的尖括号标签 `<...`。
 */
function stripStreamingTail(raw: string): string {
  return raw
    .replace(/<script\b[\s\S]*?(?:<\/script>|$)/gi, "")
    .replace(/<style\b[^>]*>(?![\s\S]*<\/style>)[\s\S]*$/i, "")
    .replace(/<!--(?![\s\S]*-->)[\s\S]*$/, "")
    .replace(/<[^>]*$/, "");
}

/**
 * 将流式截断的 SVG 补齐为合法可挂载的 SVG 片段。
 * 在首个 `<svg ...>` 起始标签尚未闭合前返回空串，继续展示 `loading_messages` 骨架。
 */
export function repairStreamingSvg(raw: string): string {
  const cleaned = stripStreamingTail(raw).trimStart();
  if (!/^<svg\b[^>]*>/i.test(cleaned)) {
    return "";
  }
  return closeUnbalancedTags(cleaned, false);
}

/**
 * 将流式截断的 HTML 片段补齐闭合标签并剔除脚本，用于流式静态布局预览。
 */
export function repairStreamingHtml(raw: string): string {
  const cleaned = stripStreamingTail(raw).trimStart();
  if (!cleaned) return "";
  return closeUnbalancedTags(cleaned, true);
}

/** 流式预览不挂载的元素：脚本、内嵌页面与会让页面跳转的标签。 */
const STREAMING_BLOCKED_ELEMENTS = "script, iframe, frame, frameset, object, embed, meta, base";

/**
 * 把补齐后的流式标记解析成不会执行任何代码的片段。预览每帧整段重绘，直接写 `innerHTML` 会让
 * `onload`、`onerror` 等内联事件属性在半截 DOM 上反复执行；先在 `<template>` 的惰性文档里解析
 * （那里不执行事件属性、不加载资源），去掉事件属性与上面的元素，再移进页面。定稿时才按原样挂载并执行脚本。
 */
export function inertStreamingFragment(doc: Document, markup: string): DocumentFragment {
  const template = doc.createElement("template");
  template.innerHTML = markup;
  const fragment = template.content;
  for (const element of Array.from(fragment.querySelectorAll(STREAMING_BLOCKED_ELEMENTS))) {
    element.remove();
  }
  for (const element of Array.from(fragment.querySelectorAll("*"))) {
    for (const attr of Array.from(element.attributes)) {
      if (attr.name.toLowerCase().startsWith("on")) element.removeAttribute(attr.name);
    }
  }
  return fragment;
}

function closeUnbalancedTags(markup: string, honorHtmlVoidTags: boolean): string {
  // 跳过已闭合的 <style>...</style> 与 <!--...--> 内部文本，避免把 CSS 选择器误判成标签
  const masked = markup
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, (m) => " ".repeat(m.length))
    .replace(/<!--[\s\S]*?-->/g, (m) => " ".repeat(m.length));

  const stack: string[] = [];
  const tagPattern = /<(\/?)([a-zA-Z][\w:-]*)(?:\s[^<>]*?)?(\/?)>/g;
  let match: RegExpExecArray | null;
  while ((match = tagPattern.exec(masked)) !== null) {
    const [, closingSlash, rawName, selfClosingSlash] = match;
    const lower = rawName.toLowerCase();
    if (selfClosingSlash || (honorHtmlVoidTags && VOID_HTML_TAGS.has(lower))) {
      continue;
    }
    if (closingSlash) {
      for (let i = stack.length - 1; i >= 0; i -= 1) {
        if (stack[i].toLowerCase() === lower) {
          stack.length = i;
          break;
        }
      }
    } else {
      stack.push(rawName);
    }
  }

  if (stack.length === 0) return markup;
  let suffix = "";
  for (let i = stack.length - 1; i >= 0; i -= 1) {
    suffix += `</${stack[i]}>`;
  }
  return markup + suffix;
}

export function sanitizeFileSlug(title: string | undefined): string {
  if (!title) return "visualization";
  const cleaned = title
    .replace(/[\u0000-\u001f\u007f/\\:*?"<>|\s]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "")
    .replace(/^\.+/, "")
    .slice(0, 80);
  return cleaned || "visualization";
}

/**
 * 构造独立可双击打开的导出 HTML：嵌入当前 FtAi 语义 Token 样式表，
 * 并将沙箱内部 `/vendor/*` 同源路径替换为公共 CDN 地址，保证脱离客户端后仍可正常渲染。
 */
export function buildStandaloneExportHtml(
  title: string,
  widgetCode: string,
  theme: VisualizeTheme,
  tokenCss: string,
): string {
  let rewrittenCode = widgetCode;
  for (const [pattern, replacement] of VENDOR_CDN_FALLBACKS) {
    rewrittenCode = rewrittenCode.replace(pattern, replacement);
  }
  const safeTitle = title
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
  return [
    "<!doctype html>",
    `<html lang="zh-CN" data-theme="${theme}" data-display-mode="fullscreen">`,
    "<head>",
    '  <meta charset="utf-8">',
    '  <meta name="viewport" content="width=device-width, initial-scale=1">',
    `  <title>${safeTitle}</title>`,
    `  <style>${tokenCss}\nbody{padding:24px;max-width:1080px;margin:0 auto;background:var(--bg-export);}</style>`,
    "</head>",
    "<body>",
    '  <div id="vis-stage">',
    rewrittenCode,
    "  </div>",
    "</body>",
    "</html>",
  ].join("\n");
}

/**
 * 为独立导出的 SVG 或离屏光栅化的 SVG 内联当前主题下的 CSS 自定义属性快照，
 * 避免 `var(--node-blue-fill)` 等语义变量脱离外层文档后退化为纯黑。
 */
function serializeSelfContainedSvg(svg: SVGSVGElement): string {
  const clone = svg.cloneNode(true) as SVGSVGElement;
  if (!clone.getAttribute("xmlns")) {
    clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  }
  const rect = svg.getBoundingClientRect();
  const viewBox = clone.getAttribute("viewBox");
  if (!clone.getAttribute("width") && rect.width > 0) {
    clone.setAttribute("width", String(Math.ceil(rect.width)));
  }
  if (!clone.getAttribute("height") && rect.height > 0) {
    clone.setAttribute("height", String(Math.ceil(rect.height)));
  }
  if (!viewBox && rect.width > 0 && rect.height > 0) {
    clone.setAttribute("viewBox", `0 0 ${Math.ceil(rect.width)} ${Math.ceil(rect.height)}`);
  }

  const rootStyle = getComputedStyle(document.documentElement);
  const tokenDecls: string[] = [];
  for (let i = 0; i < document.styleSheets.length; i += 1) {
    let rules: CSSRuleList;
    try {
      rules = document.styleSheets[i].cssRules;
    } catch {
      continue;
    }
    for (let j = 0; j < rules.length; j += 1) {
      const rule = rules[j];
      if (rule instanceof CSSStyleRule && rule.selectorText.startsWith(":root")) {
        for (let k = 0; k < rule.style.length; k += 1) {
          const prop = rule.style[k];
          if (prop.startsWith("--")) {
            const val = rootStyle.getPropertyValue(prop).trim();
            if (val) tokenDecls.push(`${prop}:${val};`);
          }
        }
      }
    }
  }
  if (tokenDecls.length > 0) {
    const styleEl = document.createElementNS("http://www.w3.org/2000/svg", "style");
    styleEl.textContent = `:root,svg{${[...new Set(tokenDecls)].join("")}font-family:${rootStyle.getPropertyValue("--font-sans") || "sans-serif"};}`;
    clone.insertBefore(styleEl, clone.firstChild);
  }
  return new XMLSerializer().serializeToString(clone);
}

async function rasterizeSvgToPngBlob(svg: SVGSVGElement, bgColor: string): Promise<Blob | null> {
  const rect = svg.getBoundingClientRect();
  const width = Math.max(1, Math.ceil(rect.width || 640));
  const height = Math.max(1, Math.ceil(rect.height || 360));
  const scale = Math.min(2, window.devicePixelRatio || 2);
  const serialized = serializeSelfContainedSvg(svg);
  const svgBlob = new Blob([serialized], { type: "image/svg+xml;charset=utf-8" });
  const objectUrl = URL.createObjectURL(svgBlob);

  try {
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error("svg_rasterize_failed"));
      img.src = objectUrl;
    });
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.scale(scale, scale);
    ctx.fillStyle = bgColor;
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(image, 0, 0, width, height);
    return await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
  } catch {
    return null;
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

async function copyTextWithFallback(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // 降级到用户手势激活的临时选区复制
  }
  try {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "true");
    textarea.style.position = "fixed";
    textarea.style.left = "-9999px";
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

/**
 * 定稿阶段按文档顺序依次激活外部样式表与 `<script>`：
 * 外部脚本（如 `/vendor/echarts.min.js`、`/vendor/mermaid.min.js`）必须等待 `load` 完成后，
 * 再执行后续内联脚本，否则内联代码读取 `window.echarts` / `window.mermaid` 会报未定义。
 */
async function activateFinalMarkup(stage: HTMLElement, finalMarkup: string): Promise<void> {
  stage.innerHTML = finalMarkup;

  const links = Array.from(stage.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"][href]'));
  await Promise.all(
    links.map(
      (link) =>
        new Promise<void>((resolve) => {
          if (link.sheet) {
            resolve();
            return;
          }
          const timer = window.setTimeout(resolve, 3_000);
          const done = () => {
            window.clearTimeout(timer);
            resolve();
          };
          link.addEventListener("load", done, { once: true });
          link.addEventListener("error", done, { once: true });
        }),
    ),
  );

  const inertScripts = Array.from(stage.querySelectorAll("script"));
  for (const oldScript of inertScripts) {
    const fresh = document.createElement("script");
    for (const attr of Array.from(oldScript.attributes)) {
      fresh.setAttribute(attr.name, attr.value);
    }
    const hasSrc = fresh.hasAttribute("src");
    if (hasSrc) {
      fresh.async = false;
      const loaded = new Promise<void>((resolve) => {
        const timer = window.setTimeout(resolve, 8_000);
        const done = () => {
          window.clearTimeout(timer);
          resolve();
        };
        fresh.addEventListener("load", done, { once: true });
        fresh.addEventListener("error", done, { once: true });
      });
      oldScript.replaceWith(fresh);
      await loaded;
    } else {
      fresh.textContent = oldScript.textContent;
      oldScript.replaceWith(fresh);
    }
  }
}

declare global {
  interface Window {
    sendPrompt?: (text: string) => Promise<void>;
  }
}

export async function bootstrapVisualizeWidget(): Promise<void> {
  const shell = document.getElementById("vis-shell");
  const loadingBox = document.getElementById("vis-loading");
  const loadingText = document.getElementById("vis-loading-text");
  const stage = document.getElementById("vis-stage");
  const btnCopyImage = document.getElementById("btn-copy-image") as HTMLButtonElement | null;
  const btnCopyCode = document.getElementById("btn-copy-code") as HTMLButtonElement | null;
  const btnDownload = document.getElementById("btn-download") as HTMLButtonElement | null;
  const btnFullscreen = document.getElementById("btn-fullscreen") as HTMLButtonElement | null;
  const baseStyleEl = document.getElementById("ftai-vis-base-style");

  if (!shell || !loadingBox || !loadingText || !stage || !btnCopyImage || !btnCopyCode || !btnDownload || !btnFullscreen) {
    return;
  }

  let currentTheme: VisualizeTheme = "light";
  let currentMode: VisualizeDisplayMode = "inline";
  let currentLocale = "zh-CN";
  let labels = labelsForLocale(currentLocale);
  let settled = false;
  let latestTitle = "visualization";
  let latestCode = "";
  let loadingMessages: string[] = [];
  let loadingIndex = 0;
  let loadingTimer: number | undefined;
  let seenSvgGraphicCount = 0;
  let pendingStreamingFrame = 0;
  let pendingStreamingCode = "";
  let pendingHeightFrame = 0;
  let lastReportedHeight = 0;
  let inlineMaxHeight = 1440;

  const app = new App(
    { name: "FtAi Visualize", version: "1.0.0" },
    { availableDisplayModes: ["inline", "fullscreen"] },
    { autoResize: false },
  );

  function syncLabels(): void {
    labels = labelsForLocale(currentLocale);
    const isSvg = isSvgWidgetCode(latestCode);
    btnCopyImage.dataset.tooltip = labels.copyImage;
    btnCopyImage.setAttribute("aria-label", labels.copyImage);
    btnCopyCode.dataset.tooltip = labels.copyCode;
    btnCopyCode.setAttribute("aria-label", labels.copyCode);
    const dlLabel = isSvg ? labels.downloadSvg : labels.downloadHtml;
    btnDownload.dataset.tooltip = dlLabel;
    btnDownload.setAttribute("aria-label", dlLabel);
    const fsLabel = currentMode === "fullscreen" ? labels.exitSidePanel : labels.expandSidePanel;
    btnFullscreen.dataset.tooltip = fsLabel;
    btnFullscreen.setAttribute("aria-label", fsLabel);
    btnFullscreen.dataset.mode = currentMode;
    if (loadingMessages.length === 0) {
      loadingText.textContent = labels.loadingFallback;
    }
  }

  function applyHostContext(ctx: ReturnType<App["getHostContext"]>): void {
    if (!ctx) return;
    if (ctx.theme === "dark" || ctx.theme === "light") {
      const changed = currentTheme !== ctx.theme;
      currentTheme = ctx.theme;
      document.documentElement.dataset.theme = currentTheme;
      if (changed) {
        window.dispatchEvent(new CustomEvent("ftai:themechange", { detail: { theme: currentTheme } }));
      }
    }
    if (ctx.displayMode === "inline" || ctx.displayMode === "fullscreen") {
      currentMode = ctx.displayMode;
      document.documentElement.dataset.displayMode = currentMode;
    }
    if (
      ctx.containerDimensions &&
      "maxHeight" in ctx.containerDimensions &&
      typeof ctx.containerDimensions.maxHeight === "number" &&
      ctx.containerDimensions.maxHeight > 0
    ) {
      inlineMaxHeight = ctx.containerDimensions.maxHeight;
    }
    if (typeof ctx.locale === "string" && ctx.locale) {
      currentLocale = ctx.locale;
      document.documentElement.lang = currentLocale;
    }
    syncLabels();
    scheduleHeightReport();
  }

  function updateLoadingCycle(messages: unknown): void {
    if (Array.isArray(messages)) {
      const valid = messages.filter((m): m is string => typeof m === "string" && m.trim().length > 0);
      if (valid.length > 0) {
        loadingMessages = valid;
        if (loadingIndex >= loadingMessages.length) loadingIndex = 0;
        loadingText.textContent = loadingMessages[loadingIndex];
      }
    }
    if (!settled && loadingTimer === undefined) {
      loadingTimer = window.setInterval(() => {
        if (settled || loadingMessages.length <= 1) return;
        loadingIndex = (loadingIndex + 1) % loadingMessages.length;
        loadingText.textContent = loadingMessages[loadingIndex];
      }, 1_800);
    }
  }

  function stopLoadingCycle(): void {
    if (loadingTimer !== undefined) {
      window.clearInterval(loadingTimer);
      loadingTimer = undefined;
    }
    loadingBox.hidden = true;
  }

  function scheduleHeightReport(): void {
    if (currentMode === "fullscreen") {
      if (pendingHeightFrame) {
        window.cancelAnimationFrame(pendingHeightFrame);
        pendingHeightFrame = 0;
      }
      delete document.documentElement.dataset.clamped;
      return;
    }
    if (pendingHeightFrame) return;
    pendingHeightFrame = window.requestAnimationFrame(() => {
      pendingHeightFrame = 0;
      if (currentMode === "fullscreen") return;
      const contentEl = !loadingBox.hidden ? loadingBox : shell;
      const measured = Math.ceil(contentEl.getBoundingClientRect().height);
      const targetHeight = Math.max(72, measured);
      const clamped = settled && targetHeight > inlineMaxHeight;
      document.documentElement.dataset.clamped = clamped ? "true" : "false";
      // 由超限滚动回落到自适应高度（overflow-y: hidden）时复位 scrollTop，避免顶部内容被永久滚出不可达。
      if (!clamped) {
        if (document.documentElement.scrollTop !== 0) document.documentElement.scrollTop = 0;
        if (document.body.scrollTop !== 0) document.body.scrollTop = 0;
      }
      const minDelta = settled ? 1 : 2;
      if (Math.abs(targetHeight - lastReportedHeight) >= minDelta) {
        lastReportedHeight = targetHeight;
        void app.sendSizeChanged({ height: targetHeight }).catch(() => {});
      }
    });
  }

  function renderStreamingMarkup(rawCode: string): void {
    if (settled) return;
    const svgMode = isSvgWidgetCode(rawCode);
    const repaired = svgMode ? repairStreamingSvg(rawCode) : repairStreamingHtml(rawCode);
    if (!repaired) {
      loadingBox.hidden = false;
      scheduleHeightReport();
      return;
    }

    stage.replaceChildren(inertStreamingFragment(document, repaired));
    const hasVisualNodes = svgMode
      ? stage.querySelector("svg *") !== null
      : stage.childElementCount > 0 || (stage.textContent?.trim().length ?? 0) > 0;
    loadingBox.hidden = hasVisualNodes;

    if (svgMode) {
      const graphics = stage.querySelectorAll(
        "svg rect, svg circle, svg ellipse, svg path, svg polygon, svg polyline, svg line, svg text",
      );
      if (graphics.length > seenSvgGraphicCount) {
        for (let i = seenSvgGraphicCount; i < graphics.length; i += 1) {
          graphics[i].classList.add("ftai-vis-enter");
        }
        seenSvgGraphicCount = graphics.length;
      }
    }
    scheduleHeightReport();
  }

  function extractArgs(args: Record<string, unknown> | undefined): void {
    if (!args) return;
    if (typeof args.title === "string" && args.title.trim()) {
      latestTitle = args.title.trim();
    }
    updateLoadingCycle(args.loading_messages);
    if (typeof args.widget_code === "string") {
      latestCode = args.widget_code;
    }
  }

  function flashCopied(button: HTMLButtonElement): void {
    button.dataset.copied = "true";
    const previousTooltip = button.dataset.tooltip ?? "";
    button.dataset.tooltip = labels.copied;
    window.setTimeout(() => {
      delete button.dataset.copied;
      button.dataset.tooltip = previousTooltip;
    }, 1_200);
  }

  window.sendPrompt = async (text: string) => {
    const trimmed = String(text ?? "").trim();
    if (!trimmed) return;
    await app.sendMessage({
      role: "user",
      content: [{ type: "text", text: trimmed }],
    });
  };

  // 拦截组件内的外链点击并交由宿主打开，避免在受 CSP 约束的沙箱内原地跳转白屏
  stage.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target.closest("a[href]") : null;
    if (!(target instanceof HTMLAnchorElement)) return;
    const rawHref = target.getAttribute("href") ?? "";
    if (/^https?:\/\//i.test(rawHref)) {
      event.preventDefault();
      void app.openLink({ url: target.href }).catch(() => {});
    }
  });

  btnCopyImage.addEventListener("click", () => {
    void (async () => {
      const bgColor = getComputedStyle(document.documentElement).getPropertyValue("--bg-export").trim() || "#ffffff";
      const canvasEl = stage.querySelector("canvas");
      const svgEl = stage.querySelector("svg");
      let pngBlob: Blob | null = null;
      if (canvasEl) {
        pngBlob = await new Promise<Blob | null>((resolve) => canvasEl.toBlob(resolve, "image/png"));
      } else if (svgEl instanceof SVGSVGElement) {
        pngBlob = await rasterizeSvgToPngBlob(svgEl, bgColor);
      }
      if (pngBlob && navigator.clipboard?.write && typeof ClipboardItem !== "undefined") {
        try {
          await navigator.clipboard.write([new ClipboardItem({ "image/png": pngBlob })]);
          flashCopied(btnCopyImage);
          return;
        } catch {
          // 剪贴板图片写入受阻时回退复制自包含 SVG 源码
        }
      }
      if (svgEl instanceof SVGSVGElement) {
        const ok = await copyTextWithFallback(serializeSelfContainedSvg(svgEl));
        if (ok) flashCopied(btnCopyImage);
      }
    })();
  });

  btnCopyCode.addEventListener("click", () => {
    void (async () => {
      if (!latestCode) return;
      const ok = await copyTextWithFallback(latestCode);
      if (ok) flashCopied(btnCopyCode);
    })();
  });

  btnDownload.addEventListener("click", () => {
    void (async () => {
      if (!latestCode) return;
      const slug = sanitizeFileSlug(latestTitle);
      const svgEl = isSvgWidgetCode(latestCode) ? stage.querySelector("svg") : null;
      if (svgEl instanceof SVGSVGElement) {
        const svgText = serializeSelfContainedSvg(svgEl);
        await app.downloadFile({
          contents: [
            {
              type: "resource",
              resource: {
                uri: `file:///${slug}.svg`,
                mimeType: "image/svg+xml",
                text: svgText,
              },
            },
          ],
        });
        return;
      }
      const standalone = buildStandaloneExportHtml(
        latestTitle,
        latestCode,
        currentTheme,
        baseStyleEl?.textContent ?? "",
      );
      await app.downloadFile({
        contents: [
          {
            type: "resource",
            resource: {
              uri: `file:///${slug}.html`,
              mimeType: "text/html",
              text: standalone,
            },
          },
        ],
      });
    })();
  });

  btnFullscreen.addEventListener("click", () => {
    void (async () => {
      const targetMode: VisualizeDisplayMode = currentMode === "fullscreen" ? "inline" : "fullscreen";
      const result = await app.requestDisplayMode({ mode: targetMode }).catch(() => null);
      if (result && (result.mode === "inline" || result.mode === "fullscreen")) {
        currentMode = result.mode;
        document.documentElement.dataset.displayMode = currentMode;
        syncLabels();
        scheduleHeightReport();
      }
    })();
  });

  app.ontoolinputpartial = ({ arguments: args }) => {
    if (settled) return;
    extractArgs(args);
    if (!latestCode) {
      loadingBox.hidden = false;
      scheduleHeightReport();
      return;
    }
    pendingStreamingCode = latestCode;
    if (!pendingStreamingFrame) {
      pendingStreamingFrame = window.requestAnimationFrame(() => {
        pendingStreamingFrame = 0;
        renderStreamingMarkup(pendingStreamingCode);
      });
    }
  };

  app.ontoolinput = ({ arguments: args }) => {
    settled = true;
    if (pendingStreamingFrame) {
      window.cancelAnimationFrame(pendingStreamingFrame);
      pendingStreamingFrame = 0;
    }
    extractArgs(args);
    stopLoadingCycle();
    void (async () => {
      await activateFinalMarkup(stage, latestCode);
      const hasRasterTarget = stage.querySelector("svg, canvas") !== null;
      btnCopyImage.hidden = !hasRasterTarget;
      syncLabels();
      document.documentElement.dataset.settled = "true";
      scheduleHeightReport();
      window.setTimeout(scheduleHeightReport, 120);
      window.setTimeout(scheduleHeightReport, 400);
    })();
  };

  app.ontoolresult = () => {
    scheduleHeightReport();
  };

  app.onhostcontextchanged = (ctx) => {
    applyHostContext(ctx);
  };

  app.onteardown = async () => {
    stopLoadingCycle();
    if (pendingHeightFrame) {
      window.cancelAnimationFrame(pendingHeightFrame);
      pendingHeightFrame = 0;
    }
    return {};
  };

  const resizeObserver = new ResizeObserver(() => {
    scheduleHeightReport();
  });
  resizeObserver.observe(stage);
  resizeObserver.observe(loadingBox);

  document.documentElement.dataset.theme = currentTheme;
  document.documentElement.dataset.displayMode = currentMode;
  syncLabels();

  await app.connect(new PostMessageTransport(window.parent, window.parent));
  applyHostContext(app.getHostContext());
  scheduleHeightReport();
}

if (typeof window !== "undefined" && typeof document !== "undefined" && document.getElementById("vis-shell")) {
  void bootstrapVisualizeWidget();
}
