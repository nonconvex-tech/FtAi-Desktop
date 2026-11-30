import { fileIconHtml } from "./file-icon-html";

export type MarkdownLinkKind = "web" | "email" | "file" | "folder" | "link";

export type DataMentionNodeKind = "source" | "category" | "item";

export type MarkdownEditorToken =
  | { type: "text"; value: string }
  | { type: "plugin"; label: string; pluginId: string; serialized: string }
  | { type: "skill"; label: string; skillPath: string; serialized: string }
  | {
      type: "dataMention";
      label: string;
      sourceId: string;
      nodeKind: DataMentionNodeKind;
      /** category / item 的目录节点 id；source 提及为空。 */
      nodeId?: string;
      serialized: string;
    }
  | { type: "sessionMention"; label: string; sessionId: string; serialized: string }
  | { type: "link"; label: string; href: string; serialized: string };

const FILE_LOCATION_RE = /(?:#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?|:\d+(?::\d+)?)$/i;

/** 先剥离定位后缀再解码，%23、%3F 是文件名的一部分，不能误当 URL 片段。 */
function localLinkPath(href: string): string {
  const raw = href.replace(FILE_LOCATION_RE, "").replace(/[?#].*$/, "");
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function localLinkKind(href: string): MarkdownLinkKind {
  return /[\\/]$/.test(localLinkPath(href)) ? "folder" : "file";
}

function markdownLinkKind(href: string): MarkdownLinkKind {
  const value = href.trim();
  if (/^mailto:/i.test(value)) return "email";
  if (/^(?:https?:)?\/\//i.test(value)) return "web";
  if (/^file:/i.test(value) || value.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(value)) {
    return localLinkKind(value);
  }
  if (/^[a-zA-Z][a-zA-Z\d+.-]*:/.test(value) || value.startsWith("#")) return "link";
  return localLinkKind(value);
}

function linkIcon(content: string): string {
  return `<svg class="markdown-link-icon" aria-hidden="true" focusable="false" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${content}</svg>`;
}

// 字形取自 Tabler outline（MIT，许可声明见 file-icon-html.ts）：world-map / mail / folder / link，
// 与组件侧网页、邮件、目录、链接图标保持同一套字形。
const MARKDOWN_LINK_ICONS: Record<Exclude<MarkdownLinkKind, "file">, string> = {
  web: linkIcon('<path d="M20 8h-2a2 2 0 0 0 -2 2a2 2 0 1 1 -4 0v-1a2 2 0 0 0 -2 -2h-1a2 2 0 0 1 -2 -2v-.5"/><path d="M3 12h3a2 2 0 0 1 2 2v.5a1.5 1.5 0 0 0 1.5 1.5a1.5 1.5 0 0 1 1.5 1.5v3.25"/><path d="M15 20.5v-3.5a2 2 0 0 1 2 -2h3.5"/><path d="M3 12a9 9 0 1 0 18 0a9 9 0 1 0 -18 0"/>'),
  email: linkIcon('<path d="M3 7a2 2 0 0 1 2 -2h14a2 2 0 0 1 2 2v10a2 2 0 0 1 -2 2h-14a2 2 0 0 1 -2 -2v-10"/><path d="M3 7l9 6l9 -6"/>'),
  folder: linkIcon('<path d="M5 4h4l3 3h7a2 2 0 0 1 2 2v8a2 2 0 0 1 -2 2h-14a2 2 0 0 1 -2 -2v-11a2 2 0 0 1 2 -2"/>'),
  link: linkIcon('<path d="M9 15l6 -6"/><path d="M11 6l.463 -.536a5 5 0 0 1 7.071 7.072l-.534 .464"/><path d="M13 18l-.397 .534a5.068 5.068 0 0 1 -7.127 0a4.972 4.972 0 0 1 0 -7.071l.524 -.463"/>'),
};

export function markdownLinkIconHtml(href: string): string {
  const kind = markdownLinkKind(href);
  // 本地路径的绝对/相对写法与行号不决定图标，统一按真实文件名选择类型。
  return kind === "file" ? fileIconHtml(localLinkPath(href.trim())) : MARKDOWN_LINK_ICONS[kind];
}

function editorLinkHref(destination: string): string {
  const value = destination.trim();
  if (value.startsWith("<")) {
    const end = value.indexOf(">");
    if (end > 1) return value.slice(1, end);
  }
  return value.match(/^\S+/)?.[0] ?? "";
}

/**
 * 会话提及：`@[标题](ftai-session:…)`，原样发给宿主，会话里存的就是这段文本。标题里的 `\` 与 `]` 转义。
 * 写法沿用 0.12，只是前缀不同：0.12 与 0.13.0 写下的是 `dsh-session:`，历史会话一直留着它，所以两种前缀都认，
 * 新写的只用 `ftai-session:`。
 */
const SESSION_MENTION_SOURCE = String.raw`@\[((?:\\.|[^\\\]\n])*)\]\(((?:ftai|dsh)-session:[A-Za-z0-9_-]+)\)`;
const SESSION_REFERENCE_SCHEME = "ftai-session:";

/** 会话 id 的 JSON 文本按 UTF-8 做 base64url（不补 `=`），与 0.12 的写法一致。 */
export function sessionReferenceUri(sessionId: string): string {
  let binary = "";
  for (const byte of new TextEncoder().encode(JSON.stringify(sessionId))) binary += String.fromCharCode(byte);
  return `${SESSION_REFERENCE_SCHEME}${btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;
}

function sessionIdOfReferenceUri(uri: string): string | null {
  try {
    const payload = uri.slice(uri.indexOf(":") + 1).replace(/-/g, "+").replace(/_/g, "/");
    const binary = atob(payload.padEnd(Math.ceil(payload.length / 4) * 4, "="));
    const parsed: unknown = JSON.parse(new TextDecoder().decode(Uint8Array.from(binary, (char) => char.charCodeAt(0))));
    return typeof parsed === "string" ? parsed : null;
  } catch {
    return null;
  }
}

/** 会话提及的序列化形式；标题去掉换行（宿主的格式里标题单行）。 */
export function serializeSessionMention(label: string, sessionId: string): string {
  const safeLabel = label.replace(/\n/g, " ").replace(/[\\\]]/g, (char) => `\\${char}`);
  return `@[${safeLabel}](${sessionReferenceUri(sessionId)})`;
}

export function parseMarkdownEditorTokens(value: string): MarkdownEditorToken[] {
  const tokens: MarkdownEditorToken[] = [];
  // 会话、Skill、插件与数据提及都是不可编辑的整体 chip，必须先于普通链接匹配，避免被当作普通 Markdown 链接渲染。
  // 普通链接标签允许转义括号，文件名如 [id].ts 才能在编辑与历史中无损往返。
  const pattern = new RegExp(
    `${SESSION_MENTION_SOURCE}|${String.raw`\[@([^\]\n]+)\]\(plugin:\/\/([^\n)]+)\)|\[\/([^\]\n]+)\]\(skill:\/\/([^\n)]+)\)|\[@([^\]\n]+)\]\(data:\/\/([^\n)]+)\)|(!?)\[((?:\\.|[^\]\\\n])+)\]\(([^\n)]+)\)`}`,
    "g",
  );
  let cursor = 0;

  for (const match of value.matchAll(pattern)) {
    const index = match.index ?? 0;
    if (index > cursor) tokens.push({ type: "text", value: value.slice(cursor, index) });

    // 捕获组：1-2 会话提及，3-4 插件，5-6 Skill，7-8 数据，9-11 普通链接
    if (match[1] !== undefined && match[2] !== undefined) {
      const sessionId = sessionIdOfReferenceUri(match[2]);
      tokens.push(sessionId === null
        ? { type: "text", value: match[0] }
        : { type: "sessionMention", label: match[1].replace(/\\(.)/g, "$1"), sessionId, serialized: match[0] });
    } else if (match[3] !== undefined && match[4] !== undefined) {
      tokens.push({
        type: "plugin",
        label: match[3],
        pluginId: match[4],
        serialized: match[0],
      });
    } else if (match[5] !== undefined && match[6] !== undefined) {
      tokens.push({
        type: "skill",
        label: match[5],
        skillPath: decodeSkillPath(match[6]),
        serialized: match[0],
      });
    } else if (match[7] !== undefined && match[8] !== undefined) {
      const target = parseDataMentionTarget(match[8]);
      tokens.push(target
        ? { type: "dataMention", label: match[7], ...target, serialized: match[0] }
        : { type: "text", value: match[0] });
    } else if (match[9] === "!") {
      tokens.push({ type: "text", value: match[0] });
    } else {
      const href = editorLinkHref(match[11] ?? "");
      tokens.push(href
        ? { type: "link", label: (match[10] ?? "").replace(/\\([\\[\]])/g, "$1"), href, serialized: match[0] }
        : { type: "text", value: match[0] });
    }
    cursor = index + match[0].length;
  }

  if (cursor < value.length) tokens.push({ type: "text", value: value.slice(cursor) });
  return tokens;
}

/**
 * 数据提及 chip 的稳定序列化形式：
 * `data://<sourceId>`（整源）、`data://<sourceId>/category/<id>`、`data://<sourceId>/item/<id>`。
 * 节点 id（如 Finpowers 的 `POST /v1/...`）可能含空格与斜杠，整体百分号编码，
 * 并与 Skill token 一样补编码圆括号，避免 Markdown 链接目标被 `)` 提前截断。
 */
export function serializeDataMentionToken(
  label: string,
  sourceId: string,
  nodeKind: DataMentionNodeKind,
  nodeId?: string,
): string {
  const safeLabel = label.replace(/[[\]\n]/g, "");
  const target = nodeKind === "source"
    ? sourceId
    : `${sourceId}/${nodeKind}/${encodeURIComponent(nodeId ?? "")
      .replace(/\(/g, "%28")
      .replace(/\)/g, "%29")}`;
  return `[@${safeLabel}](data://${target})`;
}

function parseDataMentionTarget(
  raw: string,
): { sourceId: string; nodeKind: DataMentionNodeKind; nodeId?: string } | null {
  const match = raw.match(/^([^/\s]+)(?:\/(category|item)\/(.+))?$/);
  if (!match) return null;
  const sourceId = match[1];
  if (!match[2]) return { sourceId, nodeKind: "source" };
  let nodeId: string;
  try {
    nodeId = decodeURIComponent(match[3]);
  } catch {
    return null;
  }
  return { sourceId, nodeKind: match[2] as DataMentionNodeKind, nodeId };
}

/**
 * Skill chip 在草稿文本中的稳定序列化形式，发送前会被剥离并转换为结构化 Skill 列表。
 * 路径整体百分号编码；`encodeURIComponent` 不编码圆括号，而 Markdown 链接目标遇到 `)` 会提前
 * 截断，因此额外补上括号编码，保证含括号的 Skill 目录名也能完整往返。
 */
export function serializeSkillEditorToken(label: string, skillPath: string): string {
  const encodedPath = encodeURIComponent(skillPath)
    .replace(/\(/g, "%28")
    .replace(/\)/g, "%29");
  return `[/${label.replace(/[[\]\n]/g, "")}](skill://${encodedPath})`;
}

function decodeSkillPath(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    // 历史草稿可能是未编码的原始路径，解码失败时按原文回退，避免整条 Skill 丢失。
    return raw;
  }
}

export function parseSkillEditorTokens(value: string): { label: string; skillPath: string }[] {
  return parseMarkdownEditorTokens(value)
    .filter((token): token is Extract<MarkdownEditorToken, { type: "skill" }> => token.type === "skill")
    .map(({ label, skillPath }) => ({ label, skillPath }));
}

/**
 * 去掉 Skill chip 后的纯文本内容：Skill 通过结构化字段下发，不应重复出现在正文里。
 * 移除 chip 会在原位置留下相邻空格，这里合并为单个空格，避免正文出现双空格与行尾空白。
 * 传入 `paths` 时只剥掉这些路径的 chip（历史回填时剔除已不存在的 Skill），其余保留。
 */
export function stripSkillEditorTokens(value: string, paths?: ReadonlySet<string>): string {
  return parseMarkdownEditorTokens(value)
    .map((token) => (
      token.type === "skill"
        ? (paths && !paths.has(token.skillPath) ? token.serialized : "")
        : token.type === "text" ? token.value : token.serialized
    ))
    .join("")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .trim();
}

export function createMarkdownEditorLink(token: Extract<MarkdownEditorToken, { type: "link" }>): HTMLAnchorElement {
  const link = document.createElement("a");
  link.contentEditable = "false";
  link.href = "#";
  link.className = "markdown-resource-link soft-ring focus-visible:soft-ring-active";
  link.dataset.editorToken = "true";
  link.dataset.markdownLink = "true";
  link.dataset.resourceHref = token.href;
  link.dataset.serialized = token.serialized;
  link.insertAdjacentHTML("beforeend", markdownLinkIconHtml(token.href));
  link.append(document.createTextNode(token.label));
  return link;
}

// Skill 身份图标统一为 Tabler sparkles，输入框与已发送气泡 chip 共用同一字形。
export function skillChipIconHtml(className = "skill-composer-chip-icon"): string {
  return `<svg class="${className}" aria-hidden="true" focusable="false" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 18a2 2 0 0 1 2 2a2 2 0 0 1 2 -2a2 2 0 0 1 -2 -2a2 2 0 0 1 -2 2m0 -12a2 2 0 0 1 2 2a2 2 0 0 1 2 -2a2 2 0 0 1 -2 -2a2 2 0 0 1 -2 2m-7 12a6 6 0 0 1 6 -6a6 6 0 0 1 -6 -6a6 6 0 0 1 -6 6a6 6 0 0 1 6 6"/></svg>`;
}

/**
 * 插件提及 chip：与 Skill chip 同一套不可编辑 token + 图标 + 两侧 ZWSP 边界。
 * 主输入框与消息编辑器的提及渲染共用此工厂，保证两处视觉与行为一致。
 */
export function createMarkdownEditorMention(label: string, pluginId: string, serialized: string): HTMLSpanElement {
  const node = document.createElement("span");
  node.contentEditable = "false";
  node.dataset.editorToken = "true";
  node.dataset.pluginMention = "true";
  node.dataset.pluginId = pluginId;
  node.dataset.serialized = serialized;
  node.className = "plugin-mention-chip";
  // `@` 前缀本身已表明这是插件提及，不再额外加图标。
  node.append(document.createTextNode(`@${label}`));
  return node;
}

/**
 * 数据提及 chip：与插件提及同一套视觉与交互（不可编辑 token + ZWSP 边界），
 * 发送时由 service 层解析为结构化 dataMentions 并把正文替换回 `@Label`。
 */
export function createMarkdownEditorDataMention(label: string, serialized: string): HTMLSpanElement {
  const node = document.createElement("span");
  node.contentEditable = "false";
  node.dataset.editorToken = "true";
  node.dataset.dataMention = "true";
  node.dataset.serialized = serialized;
  node.className = "plugin-mention-chip";
  node.append(document.createTextNode(`@${label}`));
  return node;
}

/** 会话提及 chip：与插件、数据提及同一套视觉与交互，正文里保留会话引用的原文。 */
export function createMarkdownEditorSessionMention(label: string, serialized: string): HTMLSpanElement {
  const node = document.createElement("span");
  node.contentEditable = "false";
  node.dataset.editorToken = "true";
  node.dataset.sessionMention = "true";
  node.dataset.serialized = serialized;
  node.className = "plugin-mention-chip";
  node.append(document.createTextNode(`@${label}`));
  return node;
}

/**
 * 行内 Skill chip：不可编辑 token，随正文排版，退格整体删除，发送时按原位转成 `/<name>` 手势。
 */
export function createMarkdownEditorSkill(label: string, skillPath: string, serialized: string): HTMLSpanElement {
  const chip = document.createElement("span");
  chip.contentEditable = "false";
  chip.dataset.editorToken = "true";
  chip.dataset.skillToken = "true";
  chip.dataset.skillPath = skillPath;
  chip.dataset.serialized = serialized;
  chip.className = "skill-composer-chip";
  chip.insertAdjacentHTML("beforeend", skillChipIconHtml());
  const labelNode = document.createElement("span");
  labelNode.className = "skill-composer-chip-label";
  labelNode.textContent = label;
  chip.append(labelNode);
  return chip;
}

export function createMarkdownEditorBoundary(): HTMLSpanElement {
  const boundary = document.createElement("span");
  boundary.dataset.editorBoundary = "true";
  boundary.textContent = "\u200B";
  return boundary;
}

export function markdownEditorBoundaryText(boundary: HTMLElement): string {
  return (boundary.textContent ?? "").replace(/\u200B/g, "");
}

/**
 * \u7F16\u8F91\u5668\u662F `white-space: normal` \u7684 contenteditable\uFF0C\u884C\u9996\u3001\u884C\u5C3E\u4E0E\u8FDE\u7EED\u7A7A\u683C\u4F1A\u88AB\u6298\u53E0\uFF1A
 * \u7A0B\u5E8F\u5199\u5165\u7684 `[@\u6570\u636E] ` \u5C3E\u968F\u7A7A\u683C\u5728\u89C6\u89C9\u4E0A\u6D88\u5931\uFF0C\u5149\u6807\u8D34\u7740 chip\uFF1B\u7528\u6237\u518D\u6572\u4E00\u4E2A\u7A7A\u683C\u5C31\u6210\u4E86\u4E24\u4E2A\u3002
 * \u53C2\u7167 Chromium \u81EA\u8EAB\u5BF9\u952E\u5165\u7A7A\u683C\u7684 rebalance \u89C4\u5219\uFF0C\u628A\u4F1A\u6298\u53E0\u7684\u7A7A\u683C\u6539\u4E3A NBSP \u6E32\u67D3\uFF0C
 * \u9010\u5B57\u7B26\u4E00\u4E00\u5BF9\u5E94\uFF0C\u5149\u6807\u504F\u79FB\u91CF\u4E0D\u53D7\u5F71\u54CD\uFF1B\u5E8F\u5217\u5316\u65F6\u7531 markdownEditorSerializedText \u8FD8\u539F\u3002
 */
export function markdownEditorRenderableLine(line: string): string {
  let result = "";
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (char !== " ") {
      result += char;
      continue;
    }
    const atEdge = index === 0 || index === line.length - 1;
    result += atEdge || result.endsWith(" ") ? "\u00A0" : " ";
  }
  return result;
}

/** \u6587\u672C\u8282\u70B9\u5E8F\u5217\u5316\uFF1ANBSP \u53EA\u662F\u6298\u53E0\u7A7A\u683C\u7684\u6E32\u67D3\u66FF\u8EAB\uFF08\u6D4F\u89C8\u5668\u952E\u5165\u65F6\u4E5F\u4F1A\u4EA7\u751F\uFF09\uFF0C\u7EDF\u4E00\u8FD8\u539F\u4E3A\u666E\u901A\u7A7A\u683C\u3002 */
export function markdownEditorSerializedText(text: string): string {
  return text.replace(/\u00A0/g, " ");
}

function boundaryDomOffset(selection: Selection, boundary: HTMLElement): number {
  if (selection.anchorNode === boundary) {
    return selection.anchorOffset > 0 ? (boundary.textContent?.length ?? 0) : 0;
  }
  return selection.anchorOffset;
}

function caretTouchesBoundaryLink(selection: Selection, boundary: HTMLElement, side: "before" | "after"): boolean {
  const offset = boundaryDomOffset(selection, boundary);
  if (side === "before") return offset >= (boundary.textContent?.length ?? 0);
  return offset <= 1;
}

/**
 * 边界之间可整体跨越/删除的不可编辑 token：Markdown 链接、行内 Skill chip 与插件提及 chip。
 * 它们都靠两侧的 ZWSP 边界提供真实可编辑的停靠点，光标导航与退格删除走同一套逻辑。
 */
function isNavigableEditorToken(node: HTMLElement | null): boolean {
  return !!node && (
    node.dataset.markdownLink === "true"
    || node.dataset.skillToken === "true"
    || node.dataset.pluginMention === "true"
    || node.dataset.dataMention === "true"
    || node.dataset.sessionMention === "true"
  );
}

export function moveCaretAcrossMarkdownEditorLink(event: KeyboardEvent, editor: HTMLElement | null): boolean {
  if (!editor || event.shiftKey || event.altKey || event.metaKey || event.ctrlKey) return false;
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return false;
  const selection = window.getSelection();
  if (!selection?.rangeCount || !selection.isCollapsed || !selection.anchorNode) return false;
  const anchor = selection.anchorNode instanceof HTMLElement
    ? selection.anchorNode
    : selection.anchorNode.parentElement;
  const boundary = anchor?.closest<HTMLElement>("[data-editor-boundary='true']");
  if (!boundary || !editor.contains(boundary)) return false;

  const link = event.key === "ArrowRight" ? boundary.nextElementSibling : boundary.previousElementSibling;
  if (!(link instanceof HTMLElement) || !isNavigableEditorToken(link)) return false;
  if (!caretTouchesBoundaryLink(selection, boundary, event.key === "ArrowRight" ? "before" : "after")) return false;
  const target = event.key === "ArrowRight" ? link.nextElementSibling : link.previousElementSibling;
  if (!(target instanceof HTMLElement) || target.dataset.editorBoundary !== "true") return false;

  const range = document.createRange();
  range.setStart(target.firstChild ?? target, target.firstChild ? 1 : 0);
  range.collapse(true);
  selection.removeAllRanges();
  selection.addRange(range);
  event.preventDefault();
  return true;
}

export function markdownEditorVerticalCaretOffset(
  event: KeyboardEvent,
  editor: HTMLElement | null,
  source: string,
  sourceOffset: number,
): number | null {
  if (!editor || event.shiftKey || event.altKey || event.metaKey || event.ctrlKey) return null;
  if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return null;
  const selection = window.getSelection();
  if (!selection?.rangeCount || !selection.isCollapsed || !selection.anchorNode) return null;
  const anchor = selection.anchorNode instanceof HTMLElement
    ? selection.anchorNode
    : selection.anchorNode.parentElement;
  const boundary = anchor?.closest<HTMLElement>("[data-editor-boundary='true']");
  if (!boundary || !editor.contains(boundary)) return null;
  if (markdownEditorBoundaryText(boundary)) return null;

  const lineStarts = [0];
  for (let index = 0; index < source.length; index += 1) {
    if (source[index] === "\n") lineStarts.push(index + 1);
  }
  let lineIndex = 0;
  while (lineIndex + 1 < lineStarts.length && lineStarts[lineIndex + 1] <= sourceOffset) lineIndex += 1;
  const targetLine = lineIndex + (event.key === "ArrowUp" ? -1 : 1);
  if (targetLine < 0 || targetLine >= lineStarts.length) return null;

  const column = sourceOffset - lineStarts[lineIndex];
  const targetStart = lineStarts[targetLine];
  const targetEnd = targetLine + 1 < lineStarts.length ? lineStarts[targetLine + 1] - 1 : source.length;
  return targetStart + Math.min(column, targetEnd - targetStart);
}

export function markdownEditorLinkDeletion(
  event: KeyboardEvent,
  editor: HTMLElement | null,
  source: string,
  sourceOffset: number,
): { start: number; end: number } | null {
  if (!editor || event.shiftKey || event.altKey || event.metaKey || event.ctrlKey) return null;
  if (event.key !== "Backspace" && event.key !== "Delete") return null;
  const selection = window.getSelection();
  if (!selection?.rangeCount || !selection.isCollapsed || !selection.anchorNode) return null;
  const anchor = selection.anchorNode instanceof HTMLElement
    ? selection.anchorNode
    : selection.anchorNode.parentElement;
  const boundary = anchor?.closest<HTMLElement>("[data-editor-boundary='true']");
  if (!boundary || !editor.contains(boundary)) return null;

  const link = event.key === "Backspace" ? boundary.previousElementSibling : boundary.nextElementSibling;
  if (!(link instanceof HTMLElement) || !isNavigableEditorToken(link)) return null;
  if (markdownEditorBoundaryText(boundary)) return null;
  if (!caretTouchesBoundaryLink(selection, boundary, event.key === "Delete" ? "before" : "after")) return null;
  const serialized = link.dataset.serialized;
  if (!serialized) return null;
  const start = event.key === "Backspace" ? sourceOffset - serialized.length : sourceOffset;
  const end = start + serialized.length;
  if (start < 0 || source.slice(start, end) !== serialized) return null;
  return { start, end };
}
