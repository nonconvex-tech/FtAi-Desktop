/**
 * 工具原始 XML 包装的前端展示解析器。
 *
 * 仅用于聊天记录卡片的 UI 呈现：绝不修改发给模型的原始边界文本或底层持久化结果。
 * 解析全部采用严格外层匹配 + 失败回退 `null` 的策略：遇到非标准格式、未闭合标签或普通文本时
 * 原样退回纯文本 `<pre>`，且正文内部任何标签均作为纯文本处理，不做 HTML 解析。
 */

import { unwrapUntrustedPageContent } from "./browser/agent/browser-content-boundary";

export interface ComputerAppEntry {
  name: string;
  bundleId: string;
  running: boolean;
  pid?: number;
  blocked?: string;
}

export interface ComputerWindowEntry {
  windowId: number;
  title?: string;
  flags: string[];
}

export type ComputerElementFlag = "disabled" | "focused" | "selected" | "editable";

export interface ComputerElementEntry {
  indent: number;
  index: number;
  role: string;
  detail: string;
  bounds?: string;
  title?: string;
  value?: string;
  desc?: string;
  flags?: ComputerElementFlag[];
  actions?: string[];
}

export interface ComputerFocusStolenInfo {
  by: string;
  restored: boolean;
  otherApp: boolean;
}

export interface ComputerChangeItem {
  kind: "added" | "removed" | "changed";
  element?: ComputerElementEntry;
  /** 消失的元素没有编号，按 `role` + 解析后的字段展示。 */
  removedEntry?: Omit<ComputerElementEntry, "indent" | "index">;
  before?: string;
}

export interface ComputerStateChanges {
  addedCount: number;
  removedCount: number;
  changedCount: number;
  items: ComputerChangeItem[];
  moreCount?: number;
}

export interface ComputerScreenshotInfo {
  dimensions?: string;
  scale?: string;
  file?: string;
  unavailable?: string;
}

export type BrowserContentSegment =
  | { kind: "text"; text: string }
  | { kind: "redactedControl" };

export type StructuredToolResult =
  | {
      kind: "computerApps";
      apps: ComputerAppEntry[];
      emptyMessage?: string;
      extraLines: string[];
      trailingNote?: string;
    }
  | {
      kind: "computerWindows";
      windows: ComputerWindowEntry[];
      extraLines: string[];
      trailingNote?: string;
    }
  | {
      kind: "computerState";
      appName?: string;
      bundleId?: string;
      pid?: number;
      windowId?: number;
      windowTitle?: string;
      windowSize?: string;
      elementsSummary?: { shown: number; total: number };
      elements: ComputerElementEntry[];
      hiddenElementsCount?: number;
      launchMs?: number;
      stillChangingMs?: number;
      truncatedReason?: string;
      scrolledOutItems?: number;
      windowMinimized?: boolean;
      changes?: ComputerStateChanges;
      focusStolen?: ComputerFocusStolenInfo;
      focusedElement?: ComputerElementEntry;
      selectedText?: string;
      notices: string[];
      screenshot?: ComputerScreenshotInfo;
      trailingNote?: string;
    }
  | {
      kind: "computerElements";
      source: "find";
      elements: ComputerElementEntry[];
      extraLines: string[];
      trailingNote?: string;
    }
  | {
      kind: "computerGeneric";
      source: "apps" | "windows" | "state" | "find" | "action";
      body: string;
      screenshot?: ComputerScreenshotInfo;
      trailingNote?: string;
    }
  | {
      kind: "browserDocument";
      url: string;
      title: string;
      segments: BrowserContentSegment[];
      truncated: boolean;
    }
  | {
      kind: "skillContent";
      name: string;
      resourceBase?: string;
      resourceNotes: string[];
      instructions: string;
    }
  | {
      kind: "fileOutput";
      path: string;
      fileType: string;
      content?: string;
    };

/**
 * 电脑操控不可信内容边界：`<external_<source>:<hex16+>>\n<body>\n</external_<source>:<hex16+>>`，
 * 闭合标签后允许宿主追加的指令性附注（如 SCREEN_RECORDING_HINT、拖拽附注）。
 * 反向引用 `\1:\2` 确保开闭标签来源与 nonce 完全一致；正文贪婪匹配至最外层闭合标签。
 */
const COMPUTER_EXTERNAL_RE =
  /^<external_(apps|windows|state|find|action):([0-9a-fA-F]{16,})>\r?\n([\s\S]*)\r?\n<\/external_\1:\2>(?:\r?\n([\s\S]*))?$/;

const COMPUTER_APP_LINE_RE =
  /^- (.+?) \(([^()]+)\) (running|installed)(?: pid (\d+))?(?: blocked: (.+))?$/;

const COMPUTER_WINDOW_LINE_RE =
  /^- window (\d+)(?:\s+"((?:\\.|[^"\\])*)")?(.*)$/;

const COMPUTER_STATE_APP_LINE_RE =
  /^App:\s+"((?:\\.|[^"\\])*)"\s+\("((?:\\.|[^"\\])*)"\),\s+pid\s+(\d+),\s+window\s+(\d+)$/;

const COMPUTER_STATE_WINDOW_LINE_RE =
  /^Window\s+#(\d+)\s+"((?:\\.|[^"\\])*)"(?:\s+\(([^()]+)\))?$/;

const COMPUTER_ELEMENTS_COUNT_RE = /^Elements:\s+showing\s+(\d+)\s+of\s+(\d+)$/;
const COMPUTER_ELEMENT_LINE_RE = /^(\s*)\[(\d+)\]\s+(.+)$/;
const COMPUTER_MORE_ELEMENTS_RE = /^\.\.\.\s+(\d+)\s+more elements not shown(?:\s+\([^)]*\))?\.$/;
const COMPUTER_LAUNCH_MS_RE = /^Launch took\s+(\d+)\s+ms\.$/;
const COMPUTER_STILL_CHANGING_RE = /^The window was still changing after waiting\s+(\d+)\s+ms;\s+it may still be loading\.$/;
const COMPUTER_TRUNCATED_RE = /^Traversal truncated:\s+([^.]+)\./;
const COMPUTER_SCROLLED_OUT_RE = /^(\d+)\s+items in scrollable lists are scrolled out of view\b/;
const COMPUTER_MINIMIZED_RE = /^The window is minimized:/;
const COMPUTER_NO_CHANGES_RE = /^No changes since the last read of this window\.$/;
const COMPUTER_CHANGES_HEADER_RE = /^Changes since the last read of this window:\s+(\d+)\s+added,\s+(\d+)\s+removed,\s+(\d+)\s+changed\.$/;
const COMPUTER_MORE_CHANGES_RE = /^\.\.\.\s+(\d+)\s+more changes not listed\.$/;
const COMPUTER_FOCUS_STOLEN_RE = /^Focus was taken by\s+"((?:\\.|[^"\\])*)"\s+\((focus restored|focus NOT restored)\)\.$/;
const COMPUTER_OTHER_APP_FOCUS_RE = /^Another app came to the front after the last action:\s+"((?:\\.|[^"\\])*)"\s+\((focus restored|focus NOT restored)\);.*$/;
const COMPUTER_FOCUSED_LINE_RE = /^Focused:\s+(.+)$/;
const COMPUTER_SELECTED_TEXT_RE = /^Selected text:\s+"((?:\\.|[^"\\])*)"$/;
// 同时兼容新版无 scale 的 `Screenshot: 1568x820 px.` 与旧版带 scale 的 `Screenshot: 1280x720 px, scale 1 px/pt.`
const COMPUTER_SCREENSHOT_META_RE = /^Screenshot:\s+(\d+x\d+)\s+px(?:,\s+scale\s+([^\s]+)\s+px\/pt)?\.$/;
const COMPUTER_SCREENSHOT_FILE_RE = /^Screenshot file:\s+"((?:\\.|[^"\\])*)"$/;
const ELEMENT_KV_RE = /^(title|value|desc)="((?:\\.|[^"\\])*)"(?:\s+|$)/;
const ELEMENT_ACTIONS_RE = /^actions=((?:"(?:\\.|[^"\\])*"(?:,)?)+)(?:\s+|$)/;
const COMPUTER_SCREENSHOT_UNAVAILABLE_RE = /^Screenshot unavailable:\s+(.+)$/;

const BROWSER_URL_OPEN = "<browser__document__url>";
const BROWSER_URL_CLOSE = "</browser__document__url>";
const BROWSER_TITLE_OPEN = "<browser__document__title>";
const BROWSER_TITLE_CLOSE = "</browser__document__title>";
const BROWSER_CONTENT_OPEN = "<browser__document__content>";
const BROWSER_CONTENT_CLOSE = "</browser__document__content>";
const BROWSER_TRUNCATED_TAG = "<browser__truncated />";
const BROWSER_REDACTED_TAG = "<browser__redacted_form_control />";

const SKILL_OPEN_RE = /^<skill_content\s+name="([^"]+)">\r?\n/;
const SKILL_CLOSE_RE = /\r?\n<\/skill_content>$/;

const FILE_HEADER_RE = /^<path>([^\r\n]+)<\/path>\r?\n<type>([a-zA-Z0-9_-]+)<\/type>(?:\r?\n([\s\S]*))?$/;

const KNOWN_WINDOW_FLAGS = new Set(["main", "focused", "minimized", "on-screen"]);

/** 解码 Rust `Debug` / 引号字符串里的常见转义与 `\u{...}` Unicode 转义，保留无法识别的片段原样显示。 */
function unescapeQuoted(value: string): string {
  return value.replace(/\\(?:u\{([0-9a-fA-F]{1,6})\}|(["\\ntr]))/g, (full, hex: string | undefined, ch: string | undefined) => {
    if (hex) {
      const code = Number.parseInt(hex, 16);
      if (Number.isFinite(code) && code >= 0 && code <= 0x10ffff) {
        return String.fromCodePoint(code);
      }
      return full;
    }
    switch (ch) {
      case "n":
        return "\n";
      case "t":
        return "\t";
      case "r":
        return "\r";
      default:
        return ch ?? full;
    }
  });
}

/** 解码 XML 文本与属性中的 5 种基本实体（对应 Rust `escape_attr` / `escape_text`）。 */
function unescapeXmlEntities(value: string): string {
  return value.replace(/&(quot|apos|lt|gt|amp);/g, (_, entity: string) => {
    switch (entity) {
      case "quot":
        return '"';
      case "apos":
        return "'";
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "amp":
        return "&";
      default:
        return `&${entity};`;
    }
  });
}

const KNOWN_ELEMENT_FLAGS = new Set<ComputerElementFlag>(["disabled", "focused", "selected", "editable"]);

/** 从元素详情串拆出坐标框、title/value/desc、状态标记与 actions，保留原始 detail 兼容既有断言。 */
function parseElementDetail(detail: string): Pick<
  ComputerElementEntry,
  "bounds" | "title" | "value" | "desc" | "flags" | "actions"
> {
  if (!detail) return {};
  let cursor = detail.trim();
  const parsed: Pick<ComputerElementEntry, "bounds" | "title" | "value" | "desc" | "flags" | "actions"> = {};

  const boundsMatch = /^\[(-?\d+,-?\d+\s+\d+[×x]\d+)\](?:\s+|$)/.exec(cursor);
  if (boundsMatch) {
    parsed.bounds = boundsMatch[1];
    cursor = cursor.slice(boundsMatch[0].length);
  }

  const flags: ComputerElementFlag[] = [];
  while (cursor.length > 0) {
    const kv = ELEMENT_KV_RE.exec(cursor);
    if (kv) {
      const key = kv[1] as "title" | "value" | "desc";
      parsed[key] = unescapeQuoted(kv[2]!);
      cursor = cursor.slice(kv[0].length);
      continue;
    }
    const actionsMatch = ELEMENT_ACTIONS_RE.exec(cursor);
    if (actionsMatch) {
      const actions: string[] = [];
      const itemRe = /"((?:\\.|[^"\\])*)"/g;
      let item: RegExpExecArray | null;
      while ((item = itemRe.exec(actionsMatch[1]!)) !== null) {
        actions.push(unescapeQuoted(item[1]!));
      }
      if (actions.length > 0) parsed.actions = actions;
      cursor = cursor.slice(actionsMatch[0].length);
      continue;
    }
    const token = /^(\S+)(?:\s+|$)/.exec(cursor);
    if (!token) break;
    const word = token[1]!;
    if (KNOWN_ELEMENT_FLAGS.has(word as ComputerElementFlag)) {
      flags.push(word as ComputerElementFlag);
    }
    cursor = cursor.slice(token[0].length);
  }

  if (flags.length > 0) parsed.flags = flags;
  return parsed;
}

/** 解析无编号元素行（用于 `- "AXStaticText" title="..."` 消失项），与 `parseElementLine` 共享属性解析。 */
function parseUnnumberedElement(rest: string): Omit<ComputerElementEntry, "indent" | "index"> | null {
  const trimmed = rest.trim();
  if (!trimmed) return null;
  const quotedRole = /^"((?:\\.|[^"\\])*)"(?::"((?:\\.|[^"\\])*)")?(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (quotedRole) {
    const role = unescapeQuoted(quotedRole[1]!);
    const subrole = quotedRole[2] !== undefined ? unescapeQuoted(quotedRole[2]) : undefined;
    const detail = (quotedRole[3] ?? "").trim();
    return {
      role: subrole ? `${role}:${subrole}` : role,
      detail,
      ...parseElementDetail(detail),
    };
  }
  const spaceIdx = trimmed.search(/\s/);
  if (spaceIdx === -1) {
    return { role: trimmed, detail: "" };
  }
  const detail = trimmed.slice(spaceIdx + 1).trim();
  return {
    role: trimmed.slice(0, spaceIdx),
    detail,
    ...parseElementDetail(detail),
  };
}

function parseElementLine(line: string): ComputerElementEntry | null {
  const match = COMPUTER_ELEMENT_LINE_RE.exec(line);
  if (!match) return null;
  const indent = Math.floor(match[1]!.length / 2);
  const index = Number(match[2]);
  const parsed = parseUnnumberedElement(match[3]!);
  if (!parsed) return null;
  return { indent, index, ...parsed };
}

/** 解析 `render_changes` 的单条变更行（`+ [id] ...`、`- "role" ...`、`~ [id] ... (before: ...)`）。 */
function parseChangeItemLine(line: string): ComputerChangeItem | null {
  if (line.startsWith("+ ")) {
    const element = parseElementLine(line.slice(2));
    if (element) return { kind: "added", element };
  } else if (line.startsWith("- ")) {
    const removedEntry = parseUnnumberedElement(line.slice(2));
    if (removedEntry) return { kind: "removed", removedEntry };
  } else if (line.startsWith("~ ")) {
    const raw = line.slice(2);
    const beforeMatch = /\s+\(before:\s+([\s\S]+)\)$/.exec(raw);
    const body = beforeMatch ? raw.slice(0, beforeMatch.index) : raw;
    const element = parseElementLine(body);
    if (element) {
      return {
        kind: "changed",
        element,
        ...(beforeMatch ? { before: beforeMatch[1]!.trim() } : {}),
      };
    }
  }
  return null;
}

function extractScreenshotLines(lines: string[]): {
  remaining: string[];
  screenshot?: ComputerScreenshotInfo;
} {
  const remaining: string[] = [];
  const screenshot: ComputerScreenshotInfo = {};
  let hasScreenshot = false;

  for (const line of lines) {
    const meta = COMPUTER_SCREENSHOT_META_RE.exec(line);
    if (meta) {
      screenshot.dimensions = meta[1];
      if (meta[2]) screenshot.scale = meta[2];
      hasScreenshot = true;
      continue;
    }
    const file = COMPUTER_SCREENSHOT_FILE_RE.exec(line);
    if (file) {
      screenshot.file = unescapeQuoted(file[1]!);
      hasScreenshot = true;
      continue;
    }
    const unavailable = COMPUTER_SCREENSHOT_UNAVAILABLE_RE.exec(line);
    if (unavailable) {
      screenshot.unavailable = unavailable[1]!.trim();
      hasScreenshot = true;
      continue;
    }
    remaining.push(line);
  }

  return { remaining, screenshot: hasScreenshot ? screenshot : undefined };
}

function parseComputerExternal(text: string): StructuredToolResult | null {
  const match = COMPUTER_EXTERNAL_RE.exec(text);
  if (!match) return null;

  const source = match[1] as "apps" | "windows" | "state" | "find" | "action";
  const body = match[3] ?? "";
  const trailingRaw = match[4]?.trim();
  const trailingNote = trailingRaw ? trailingRaw : undefined;
  const rawLines = body.split(/\r?\n/);

  if (source === "apps") {
    const trimmed = body.trim();
    if (trimmed === "No applications found.") {
      return {
        kind: "computerApps",
        apps: [],
        emptyMessage: trimmed,
        extraLines: [],
        trailingNote,
      };
    }
    const apps: ComputerAppEntry[] = [];
    const extraLines: string[] = [];
    for (const line of rawLines) {
      if (!line.trim()) continue;
      const appMatch = COMPUTER_APP_LINE_RE.exec(line);
      if (appMatch) {
        apps.push({
          name: appMatch[1]!,
          bundleId: appMatch[2]!,
          running: appMatch[3] === "running",
          pid: appMatch[4] ? Number(appMatch[4]) : undefined,
          blocked: appMatch[5]?.trim() || undefined,
        });
      } else {
        extraLines.push(line);
      }
    }
    if (apps.length > 0) {
      return { kind: "computerApps", apps, extraLines, trailingNote };
    }
    return { kind: "computerGeneric", source, body, trailingNote };
  }

  if (source === "windows") {
    const windows: ComputerWindowEntry[] = [];
    const extraLines: string[] = [];
    for (const line of rawLines) {
      if (!line.trim()) continue;
      const winMatch = COMPUTER_WINDOW_LINE_RE.exec(line);
      if (winMatch) {
        const flagTokens = (winMatch[3] ?? "")
          .trim()
          .split(/\s+/)
          .filter((token) => KNOWN_WINDOW_FLAGS.has(token));
        windows.push({
          windowId: Number(winMatch[1]),
          title: winMatch[2] !== undefined ? unescapeQuoted(winMatch[2]) : undefined,
          flags: flagTokens,
        });
      } else {
        extraLines.push(line);
      }
    }
    if (windows.length > 0) {
      return { kind: "computerWindows", windows, extraLines, trailingNote };
    }
    return { kind: "computerGeneric", source, body, trailingNote };
  }

  if (source === "state") {
    const { remaining, screenshot } = extractScreenshotLines(rawLines);
    let appName: string | undefined;
    let bundleId: string | undefined;
    let pid: number | undefined;
    let windowId: number | undefined;
    let windowTitle: string | undefined;
    let windowSize: string | undefined;
    let elementsSummary: { shown: number; total: number } | undefined;
    let hiddenElementsCount: number | undefined;
    let launchMs: number | undefined;
    let stillChangingMs: number | undefined;
    let truncatedReason: string | undefined;
    let scrolledOutItems: number | undefined;
    let windowMinimized: boolean | undefined;
    let changes: ComputerStateChanges | undefined;
    let inChangesSection = false;
    let focusStolen: ComputerFocusStolenInfo | undefined;
    let focusedElement: ComputerElementEntry | undefined;
    let selectedText: string | undefined;
    const elements: ComputerElementEntry[] = [];
    const notices: string[] = [];

    for (const line of remaining) {
      if (!line.trim()) continue;
      if (inChangesSection && changes) {
        const changeItem = parseChangeItemLine(line);
        if (changeItem) {
          changes.items.push(changeItem);
          continue;
        }
        const moreChanges = COMPUTER_MORE_CHANGES_RE.exec(line);
        if (moreChanges) {
          changes.moreCount = Number(moreChanges[1]);
          inChangesSection = false;
          continue;
        }
        inChangesSection = false;
      }
      const appHeader = COMPUTER_STATE_APP_LINE_RE.exec(line);
      if (appHeader && !appName) {
        appName = unescapeQuoted(appHeader[1]!);
        bundleId = unescapeQuoted(appHeader[2]!);
        pid = Number(appHeader[3]);
        windowId = Number(appHeader[4]);
        continue;
      }
      const winHeader = COMPUTER_STATE_WINDOW_LINE_RE.exec(line);
      if (winHeader && windowId === undefined) {
        windowId = Number(winHeader[1]);
        windowTitle = unescapeQuoted(winHeader[2]!);
        windowSize = winHeader[3]?.trim();
        continue;
      }
      const launchMatch = COMPUTER_LAUNCH_MS_RE.exec(line);
      if (launchMatch && launchMs === undefined) {
        launchMs = Number(launchMatch[1]);
        continue;
      }
      const stillChangingMatch = COMPUTER_STILL_CHANGING_RE.exec(line);
      if (stillChangingMatch && stillChangingMs === undefined) {
        stillChangingMs = Number(stillChangingMatch[1]);
        continue;
      }
      const countMatch = COMPUTER_ELEMENTS_COUNT_RE.exec(line);
      if (countMatch && !elementsSummary) {
        elementsSummary = { shown: Number(countMatch[1]), total: Number(countMatch[2]) };
        continue;
      }
      const moreMatch = COMPUTER_MORE_ELEMENTS_RE.exec(line);
      if (moreMatch && hiddenElementsCount === undefined) {
        hiddenElementsCount = Number(moreMatch[1]);
        continue;
      }
      const truncatedMatch = COMPUTER_TRUNCATED_RE.exec(line);
      if (truncatedMatch && !truncatedReason) {
        truncatedReason = truncatedMatch[1]!.trim();
        continue;
      }
      const scrolledOutMatch = COMPUTER_SCROLLED_OUT_RE.exec(line);
      if (scrolledOutMatch && scrolledOutItems === undefined) {
        scrolledOutItems = Number(scrolledOutMatch[1]);
        continue;
      }
      if (COMPUTER_MINIMIZED_RE.test(line)) {
        windowMinimized = true;
        continue;
      }
      if (COMPUTER_NO_CHANGES_RE.test(line) && !changes) {
        changes = { addedCount: 0, removedCount: 0, changedCount: 0, items: [] };
        continue;
      }
      const changesHeader = COMPUTER_CHANGES_HEADER_RE.exec(line);
      if (changesHeader && !changes) {
        changes = {
          addedCount: Number(changesHeader[1]),
          removedCount: Number(changesHeader[2]),
          changedCount: Number(changesHeader[3]),
          items: [],
        };
        inChangesSection = true;
        continue;
      }
      const focusMatch = COMPUTER_FOCUS_STOLEN_RE.exec(line);
      if (focusMatch && !focusStolen) {
        focusStolen = {
          by: unescapeQuoted(focusMatch[1]!),
          restored: focusMatch[2] === "focus restored",
          otherApp: false,
        };
        continue;
      }
      const otherAppFocus = COMPUTER_OTHER_APP_FOCUS_RE.exec(line);
      if (otherAppFocus && !focusStolen) {
        focusStolen = {
          by: unescapeQuoted(otherAppFocus[1]!),
          restored: otherAppFocus[2] === "focus restored",
          otherApp: true,
        };
        continue;
      }
      const focusedLine = COMPUTER_FOCUSED_LINE_RE.exec(line);
      if (focusedLine && !focusedElement) {
        const parsedFocused = parseElementLine(focusedLine[1]!);
        if (parsedFocused) {
          focusedElement = parsedFocused;
          continue;
        }
      }
      const selectedMatch = COMPUTER_SELECTED_TEXT_RE.exec(line);
      if (selectedMatch && selectedText === undefined) {
        selectedText = unescapeQuoted(selectedMatch[1]!);
        continue;
      }
      const elem = parseElementLine(line);
      if (elem) {
        elements.push(elem);
        continue;
      }
      notices.push(line);
    }

    if (appName || windowId !== undefined || elements.length > 0 || screenshot) {
      return {
        kind: "computerState",
        appName,
        bundleId,
        pid,
        windowId,
        windowTitle,
        windowSize,
        elementsSummary,
        elements,
        ...(hiddenElementsCount !== undefined ? { hiddenElementsCount } : {}),
        ...(launchMs !== undefined ? { launchMs } : {}),
        ...(stillChangingMs !== undefined ? { stillChangingMs } : {}),
        ...(truncatedReason ? { truncatedReason } : {}),
        ...(scrolledOutItems !== undefined ? { scrolledOutItems } : {}),
        ...(windowMinimized ? { windowMinimized } : {}),
        ...(changes ? { changes } : {}),
        ...(focusStolen ? { focusStolen } : {}),
        ...(focusedElement ? { focusedElement } : {}),
        ...(selectedText !== undefined ? { selectedText } : {}),
        notices,
        screenshot,
        trailingNote,
      };
    }
    return { kind: "computerGeneric", source, body, trailingNote };
  }

  if (source === "find") {
    const elements: ComputerElementEntry[] = [];
    const extraLines: string[] = [];
    for (const line of rawLines) {
      if (!line.trim()) continue;
      const elem = parseElementLine(line);
      if (elem) elements.push(elem);
      else extraLines.push(line);
    }
    if (elements.length > 0) {
      return { kind: "computerElements", source: "find", elements, extraLines, trailingNote };
    }
    return { kind: "computerGeneric", source, body, trailingNote };
  }

  // `action`：剥离外层边界，顺带提取末尾可能附带的截图元信息。
  const { remaining, screenshot } = extractScreenshotLines(rawLines);
  return {
    kind: "computerGeneric",
    source,
    body: remaining.join("\n").trim(),
    screenshot,
    trailingNote,
  };
}

/** 按 `<browser__redacted_form_control />` 拆分浏览器正文，返回安全的纯文本与脱敏占位段。 */
export function splitBrowserRedactedSegments(text: string): BrowserContentSegment[] {
  const parts = text.split(BROWSER_REDACTED_TAG);
  const segments: BrowserContentSegment[] = [];
  for (let i = 0; i < parts.length; i++) {
    if (parts[i]!.length > 0) {
      segments.push({ kind: "text", text: parts[i]! });
    }
    if (i < parts.length - 1) {
      segments.push({ kind: "redactedControl" });
    }
  }
  return segments;
}

function parseBrowserDocument(text: string): StructuredToolResult | null {
  const unwrapped = unwrapUntrustedPageContent(text);
  if (!unwrapped.startsWith(BROWSER_URL_OPEN)) return null;

  const urlCloseIdx = unwrapped.indexOf(BROWSER_URL_CLOSE, BROWSER_URL_OPEN.length);
  if (urlCloseIdx === -1) return null;
  const url = unwrapped.slice(BROWSER_URL_OPEN.length, urlCloseIdx).trim();

  let cursor = urlCloseIdx + BROWSER_URL_CLOSE.length;
  const nlAfterUrl = unwrapped.slice(cursor).match(/^\r?\n/);
  if (!nlAfterUrl) return null;
  cursor += nlAfterUrl[0].length;

  if (!unwrapped.startsWith(BROWSER_TITLE_OPEN, cursor)) return null;
  const titleStart = cursor + BROWSER_TITLE_OPEN.length;
  const titleCloseIdx = unwrapped.indexOf(BROWSER_TITLE_CLOSE, titleStart);
  if (titleCloseIdx === -1) return null;
  const title = unwrapped.slice(titleStart, titleCloseIdx).trim();

  cursor = titleCloseIdx + BROWSER_TITLE_CLOSE.length;
  const nlAfterTitle = unwrapped.slice(cursor).match(/^\r?\n/);
  if (!nlAfterTitle) return null;
  cursor += nlAfterTitle[0].length;

  if (!unwrapped.startsWith(BROWSER_CONTENT_OPEN, cursor)) return null;
  let rest = unwrapped.slice(cursor + BROWSER_CONTENT_OPEN.length);

  // 允许尾部带 `\n<browser__truncated />` 标记；正文用 endsWith 剥离最外层闭合标签，避免误吃页面伪造的闭合标签。
  let truncated = false;
  const trimmedEnd = rest.trimEnd();
  if (trimmedEnd.endsWith(BROWSER_TRUNCATED_TAG)) {
    const beforeTag = trimmedEnd.slice(0, -BROWSER_TRUNCATED_TAG.length);
    const nlBefore = beforeTag.match(/\r?\n$/);
    if (nlBefore) {
      rest = beforeTag.slice(0, -nlBefore[0].length);
      truncated = true;
    }
  }

  if (!rest.endsWith(BROWSER_CONTENT_CLOSE)) return null;
  const content = rest.slice(0, -BROWSER_CONTENT_CLOSE.length);

  return {
    kind: "browserDocument",
    url,
    title,
    segments: splitBrowserRedactedSegments(content),
    truncated,
  };
}

function parseSkillContent(text: string): StructuredToolResult | null {
  const openMatch = SKILL_OPEN_RE.exec(text);
  if (!openMatch || !SKILL_CLOSE_RE.test(text)) return null;

  const name = unescapeXmlEntities(openMatch[1]!);
  const inner = text.slice(openMatch[0].length).replace(SKILL_CLOSE_RE, "");

  let resourceBase: string | undefined;
  const resourceNotes: string[] = [];
  let remainder = inner;

  const resourcesMatch = /^<skill_resources>\r?\n?([\s\S]*?)\r?\n?<\/skill_resources>(?:\r?\n)*/.exec(remainder);
  if (resourcesMatch) {
    const resLines = resourcesMatch[1]!
      .split(/\r?\n/)
      .map((line) => unescapeXmlEntities(line.trim()))
      .filter(Boolean);
    for (const line of resLines) {
      const baseMatch = /^(?:Base directory(?: for this skill)?|Base URL(?: for this skill)?|Resources for this skill):\s*(.+)$/i.exec(line);
      if (baseMatch && !resourceBase) {
        resourceBase = baseMatch[1]!.trim();
      } else if (!/^Load referenced resources only as needed\.$/i.test(line)) {
        resourceNotes.push(line);
      }
    }
    remainder = remainder.slice(resourcesMatch[0].length);
  }

  // 指令正文匹配到最后一个闭合标记，防止技能示例文本中出现 `</skill_instructions>` 时被提前截断。
  const instOpen = "<skill_instructions>";
  const instClose = "</skill_instructions>";
  if (!remainder.startsWith(instOpen)) return null;
  const instCloseIdx = remainder.lastIndexOf(instClose);
  if (instCloseIdx === -1 || remainder.slice(instCloseIdx + instClose.length).trim() !== "") {
    return null;
  }
  const instructions = stripOuterNewlines(remainder.slice(instOpen.length, instCloseIdx));

  return {
    kind: "skillContent",
    name,
    resourceBase,
    resourceNotes,
    instructions,
  };
}

/** 包装标签内正文首尾各去掉一个换行。 */
function stripOuterNewlines(body: string): string {
  return body.replace(/^\r?\n/, "").replace(/\r?\n$/, "");
}

function parseFileOutput(text: string): StructuredToolResult | null {
  const match = FILE_HEADER_RE.exec(text);
  if (!match) return null;

  const path = match[1]!.trim();
  const fileType = match[2]!.trim();
  const rest = match[3];

  if (rest === undefined || rest === "") {
    return { kind: "fileOutput", path, fileType };
  }

  const contentOpen = "<content>";
  const contentClose = "</content>";
  if (!rest.startsWith(contentOpen)) return null;
  const closeIdx = rest.lastIndexOf(contentClose);
  if (closeIdx === -1 || rest.slice(closeIdx + contentClose.length).trim() !== "") {
    return null;
  }

  const content = stripOuterNewlines(rest.slice(contentOpen.length, closeIdx));

  return {
    kind: "fileOutput",
    path,
    fileType,
    content,
  };
}

/**
 * 尝试把工具原始输出解析为前端可结构化渲染的模型；不匹配任何受支持的内部包装格式时返回 `null`。
 */
export function parseStructuredToolResult(text: string): StructuredToolResult | null {
  if (!text || text[0] !== "<") return null;
  return (
    parseComputerExternal(text) ??
    parseBrowserDocument(text) ??
    parseSkillContent(text) ??
    parseFileOutput(text)
  );
}

/**
 * 按 Unicode 码点上限截断浏览器文档的正文段，避免超长网页撑爆 DOM，同时保留 URL / 标题与脱敏徽标。
 */
export function truncateBrowserDocument(
  doc: Extract<StructuredToolResult, { kind: "browserDocument" }>,
  maxChars: number,
): { doc: Extract<StructuredToolResult, { kind: "browserDocument" }>; truncated: boolean } {
  let remaining = maxChars;
  let cut = false;
  const nextSegments: BrowserContentSegment[] = [];

  for (const segment of doc.segments) {
    if (remaining <= 0) {
      cut = true;
      break;
    }
    if (segment.kind === "redactedControl") {
      nextSegments.push(segment);
      continue;
    }
    if (segment.text.length <= remaining) {
      nextSegments.push(segment);
      remaining -= [...segment.text].length;
      continue;
    }
    const codePoints = [...segment.text];
    if (codePoints.length <= remaining) {
      // UTF-16 长度超出预算，但码点数没有超出：整段保留。
      nextSegments.push(segment);
      remaining -= codePoints.length;
      continue;
    }
    if (remaining > 0) {
      nextSegments.push({ kind: "text", text: codePoints.slice(0, remaining).join("") });
    }
    cut = true;
    remaining = 0;
  }

  return {
    doc: cut ? { ...doc, segments: nextSegments } : doc,
    truncated: cut,
  };
}
