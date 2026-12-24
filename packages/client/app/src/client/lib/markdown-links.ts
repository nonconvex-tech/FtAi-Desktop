import { fileIconHtml, strokeIconSvg } from "./file-icon-html";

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

export function markdownLinkKind(href: string): MarkdownLinkKind {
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
  return strokeIconSvg("markdown-link-icon", content);
}

// 字形取自 Tabler outline（MIT，许可声明见 file-icon-html.ts）：world-map / mail / folder / link，
// 与组件侧网页、邮件、目录、链接图标保持同一套字形。
const MARKDOWN_LINK_ICONS: Record<Exclude<MarkdownLinkKind, "file">, string> = {
  web: linkIcon('<path d="M20 8h-2a2 2 0 0 0 -2 2a2 2 0 1 1 -4 0v-1a2 2 0 0 0 -2 -2h-1a2 2 0 0 1 -2 -2v-.5"/><path d="M3 12h3a2 2 0 0 1 2 2v.5a1.5 1.5 0 0 0 1.5 1.5a1.5 1.5 0 0 1 1.5 1.5v3.25"/><path d="M15 20.5v-3.5a2 2 0 0 1 2 -2h3.5"/><path d="M3 12a9 9 0 1 0 18 0a9 9 0 1 0 -18 0"/>'),
  email: linkIcon('<path d="M3 7a2 2 0 0 1 2 -2h14a2 2 0 0 1 2 2v10a2 2 0 0 1 -2 2h-14a2 2 0 0 1 -2 -2v-10"/><path d="M3 7l9 6l9 -6"/>'),
  folder: linkIcon('<path d="M5 4h4l3 3h7a2 2 0 0 1 2 2v8a2 2 0 0 1 -2 2h-14a2 2 0 0 1 -2 -2v-11a2 2 0 0 1 2 -2"/>'),
  link: linkIcon('<path d="M9 15l6 -6"/><path d="M11 6l.463 -.536a5 5 0 0 1 7.071 7.072l-.534 .464"/><path d="M13 18l-.397 .534a5.068 5.068 0 0 1 -7.127 0a4.972 4.972 0 0 1 0 -7.071l.524 -.463"/>'),
};

/** 指回引用原文的链接用的图标（Tabler quote），与引用芯片同一字形。 */
export const QUOTE_LINK_ICON_HTML = linkIcon('<path d="M10 11h-4a1 1 0 0 1 -1 -1v-3a1 1 0 0 1 1 -1h3a1 1 0 0 1 1 1v6c0 2.667 -1.333 4.333 -4 5"/><path d="M19 11h-4a1 1 0 0 1 -1 -1v-3a1 1 0 0 1 1 -1h3a1 1 0 0 1 1 1v6c0 2.667 -1.333 4.333 -4 5"/>');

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
const SESSION_MENTION_SOURCE = String.raw`@\[(?<sessionLabel>(?:\\.|[^\\\]\n])*)\]\((?<sessionUri>(?:ftai|dsh)-session:[A-Za-z0-9_-]+)\)`;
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
    `${SESSION_MENTION_SOURCE}|${String.raw`\[@(?<pluginLabel>[^\]\n]+)\]\(plugin:\/\/(?<pluginId>[^\n)]+)\)|\[\/(?<skillLabel>[^\]\n]+)\]\(skill:\/\/(?<skillPath>[^\n)]+)\)|\[@(?<dataLabel>[^\]\n]+)\]\(data:\/\/(?<dataTarget>[^\n)]+)\)|(?<linkBang>!?)\[(?<linkLabel>(?:\\.|[^\]\\\n])+)\]\((?<linkTarget>[^\n)]+)\)`}`,
    "g",
  );
  let cursor = 0;

  for (const match of value.matchAll(pattern)) {
    const index = match.index ?? 0;
    if (index > cursor) tokens.push({ type: "text", value: value.slice(cursor, index) });

    const g = match.groups!;
    if (g.sessionUri !== undefined) {
      const sessionId = sessionIdOfReferenceUri(g.sessionUri);
      tokens.push(sessionId === null
        ? { type: "text", value: match[0] }
        : { type: "sessionMention", label: g.sessionLabel.replace(/\\(.)/g, "$1"), sessionId, serialized: match[0] });
    } else if (g.pluginId !== undefined) {
      tokens.push({ type: "plugin", label: g.pluginLabel, pluginId: g.pluginId, serialized: match[0] });
    } else if (g.skillPath !== undefined) {
      tokens.push({ type: "skill", label: g.skillLabel, skillPath: decodeSkillPath(g.skillPath), serialized: match[0] });
    } else if (g.dataTarget !== undefined) {
      const target = parseDataMentionTarget(g.dataTarget);
      tokens.push(target
        ? { type: "dataMention", label: g.dataLabel, ...target, serialized: match[0] }
        : { type: "text", value: match[0] });
    } else if (g.linkBang === "!") {
      tokens.push({ type: "text", value: match[0] });
    } else {
      const href = editorLinkHref(g.linkTarget);
      tokens.push(href
        ? { type: "link", label: g.linkLabel.replace(/\\([\\[\]])/g, "$1"), href, serialized: match[0] }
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

// Skill 身份图标统一为 Tabler sparkles，输入框与已发送气泡 chip 共用同一字形。
export function skillChipIconHtml(className = "skill-composer-chip-icon"): string {
  return strokeIconSvg(className, '<path d="M16 18a2 2 0 0 1 2 2a2 2 0 0 1 2 -2a2 2 0 0 1 -2 -2a2 2 0 0 1 -2 2m0 -12a2 2 0 0 1 2 2a2 2 0 0 1 2 -2a2 2 0 0 1 -2 -2a2 2 0 0 1 -2 2m-7 12a6 6 0 0 1 6 -6a6 6 0 0 1 -6 -6a6 6 0 0 1 -6 6a6 6 0 0 1 6 6"/>');
}
