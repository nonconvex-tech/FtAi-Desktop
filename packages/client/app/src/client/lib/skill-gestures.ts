import type { ChatSkill, Skill } from "@/types";
import { parseMarkdownEditorTokens, serializeSkillEditorToken } from "./markdown-links";
import { skillDisplayDescription, skillDisplayName } from "./skill-presentation";

type Translate = (key: string) => string;

/** 渲染用户气泡内行内 Skill 芯片所需的已解析信息。 */
export interface ResolvedInlineSkill {
  name: string;
  displayName: string;
  path: string;
  scope?: string;
  pluginId?: string;
  description: string;
}

const SKILL_NAME = "[a-z0-9]+(?:-[a-z0-9]+)*";
const SKILL_NAME_RE = new RegExp(`^${SKILL_NAME}$`);
/** 在 `lastIndex` 处匹配 `/<name>`，名称之后必须是空白或结尾。 */
const SKILL_GESTURE_RE = new RegExp(`/(${SKILL_NAME})(?=\\s|$)`, "y");
const MARKDOWN_BLOCK_START_RE = /^(?:#{1,6}(?:\s|$)|[-*+]\s|\d+\.\s|>\s?|```|~~~|\|)/;

/** 与 Rust 宿主 `is_skill_name` 保持一致：全小写 ASCII 字母/数字的 kebab-case。 */
export function isSkillGestureName(name: string): boolean {
  return SKILL_NAME_RE.test(name);
}

/**
 * 扫描正文里所有以空白（或首尾）分隔的 `/<name>` Skill 手势，返回位置与名称。
 * 边界规则与 Rust 宿主 `apps/rust-host/plugins/skills/src/catalog.rs::gestures` 逐字符对齐，
 * 避免路径（`/usr/bin`）与分数（`5/8`）误判。
 */
export function findSkillGestures(text: string): { name: string; start: number; end: number }[] {
  const found: { name: string; start: number; end: number }[] = [];
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) !== 0x2f) continue;
    if (index > 0 && !/\s/.test(text.charAt(index - 1))) continue;

    SKILL_GESTURE_RE.lastIndex = index;
    const match = SKILL_GESTURE_RE.exec(text);
    if (match) found.push({ name: match[1]!, start: index, end: index + match[0].length });
  }
  return found;
}

/** 按首次出现顺序提取正文中的 Skill 手势名称（不去重）。 */
export function extractSkillGestureNames(text: string): string[] {
  return findSkillGestures(text).map((item) => item.name);
}

/**
 * 将输入框草稿中的 `[/label](skill://...)` chip 按原位替换为宿主可识别的 `/<name>` 手势。
 *
 * Rust 宿主只认空白分隔的 `/<name>`，中文等无空格上下文里紧邻字符时需要补单空格边界；
 * 相邻已有空白时不重复加空格，保留用户原有的换行结构。未匹配到已选 Skill 的残留 token 会被清除。
 */
export function inlineSkillGestures(
  editorContent: string,
  skills: readonly Pick<ChatSkill, "name" | "path">[],
): string {
  const byPath = new Map(skills.map((skill) => [skill.path, skill]));
  const tokens = parseMarkdownEditorTokens(editorContent);
  let output = "";
  // 下一个 token 输出时的开头：已匹配的 Skill 以 `/` 开头，未匹配的会被清除。
  const leadingText = (token: (typeof tokens)[number]) => {
    if (token.type === "text") return token.value;
    if (token.type === "skill") return byPath.has(token.skillPath) ? "/" : "";
    return token.serialized;
  };

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.type !== "skill") {
      const part = token.type === "text" ? token.value : token.serialized;
      // 被跳过的孤立 Skill token 两侧都是普通空格时，合并多余空格，避免正文出现双空格。
      if (output.endsWith(" ") && part.startsWith(" ")) output += part.slice(1);
      else output += part;
      continue;
    }
    const matched = byPath.get(token.skillPath);
    if (!matched) continue;
    const gestureName = matched.name.replace(/^\/+/, "");
    if (!gestureName) continue;

    if (output.length > 0 && !/\s$/.test(output)) output += " ";
    output += `/${gestureName}`;

    // 若后续紧跟非空白内容（如中文正文或下一个紧贴的 Skill chip），补一个空格确保宿主能正确切分手势边界。
    const next = tokens[index + 1];
    if (next) {
      const nextText = leadingText(next);
      if (nextText.length > 0 && !/^\s/.test(nextText)) output += " ";
    }
  }

  return output.replace(/[ \t]+\n/g, "\n").trim();
}

/**
 * 兜底补齐未出现在正文中的已触发 Skill（用于早期导入的历史会话，正文里原本没有 `/<name>`）。
 * 若正文已包含全部 Skill 手势则原样返回，不改写用户原有换行与格式。
 */
export function ensureInlineSkillGestures(
  content: string,
  skills: readonly Pick<ChatSkill, "name">[] | undefined,
): string {
  if (!skills?.length) return content;
  const present = new Set(extractSkillGestureNames(content));
  const missing: string[] = [];
  for (const skill of skills) {
    if (!present.has(skill.name)) {
      present.add(skill.name);
      missing.push(`/${skill.name}`);
    }
  }
  if (!missing.length) return content;
  const prefix = missing.join(" ");
  if (!content.trim()) return prefix;
  // 正文以 Markdown 块语法开头时必须换行隔开，否则会把标题/列表/代码块合并进普通段落。
  const separator = content.startsWith("\n") || MARKDOWN_BLOCK_START_RE.test(content) ? "\n" : " ";
  return `${prefix}${separator}${content}`;
}

/**
 * 结合当前会话实时 Skill 目录补全消息上记录的 Skill 元数据（本地化显示名、路径、来源与简介）。
 * 历史会话重载后 `ChatSkill.path` 为空，通过 `configName`/`name` 反查目录恢复点击打开与悬浮提示。
 */
export function resolveMessageSkills(
  skills: readonly ChatSkill[] | undefined,
  catalog: readonly Skill[],
  t: Translate,
): ResolvedInlineSkill[] {
  if (!skills?.length) return [];
  const seen = new Set<string>();
  const resolved: ResolvedInlineSkill[] = [];
  for (const skill of skills) {
    if (!skill.name || seen.has(skill.name)) continue;
    seen.add(skill.name);
    const byPath = skill.path ? catalog.find((item) => item.path === skill.path) : undefined;
    const byName = !byPath
      ? catalog.find((item) => item.enabled && (item.configName === skill.name || item.name === skill.name))
        ?? catalog.find((item) => item.configName === skill.name || item.name === skill.name)
      : undefined;
    const live = byPath ?? byName;
    const merged = {
      name: skill.name,
      configName: live?.configName ?? skill.name,
      displayName: live?.name || skill.displayName,
      path: skill.path || live?.path || "",
      scope: skill.scope ?? live?.scope,
      pluginId: skill.pluginId ?? live?.pluginId,
      description: live?.description,
      shortDescription: live?.shortDescription,
    };
    resolved.push({
      name: skill.name,
      displayName: skillDisplayName(merged, t),
      path: merged.path,
      scope: merged.scope,
      pluginId: merged.pluginId,
      description: live ? skillDisplayDescription(merged, t) : "",
    });
  }
  return resolved;
}

/**
 * 将已发送消息中的行内 `/<name>` 还原为编辑器 `[/label](skill://...)` chip（用于消息编辑态）。
 * 跳过围栏代码块与行内代码反引号区域，避免改坏代码片段里的斜杠文本。
 * 找不到本地路径的 Skill（如已被卸载）保留 `/<name>` 原文，方便用户直接修改或删除。
 */
export function skillGesturesToEditorTokens(
  content: string,
  skills: readonly Pick<ChatSkill, "name" | "displayName" | "path">[],
): string {
  const full = ensureInlineSkillGestures(content, skills);
  const byName = new Map<string, Pick<ChatSkill, "name" | "displayName" | "path">>();
  for (const skill of skills) {
    if (skill.path && !byName.has(skill.name)) byName.set(skill.name, skill);
  }
  if (!byName.size) return full;

  const replaceSegment = (segment: string) => {
    const matches = findSkillGestures(segment).filter((item) => byName.has(item.name));
    if (!matches.length) return segment;
    let cursor = 0;
    let result = "";
    for (const item of matches) {
      const skill = byName.get(item.name)!;
      result += segment.slice(cursor, item.start);
      result += serializeSkillEditorToken(skill.displayName || skill.name, skill.path);
      cursor = item.end;
    }
    return result + segment.slice(cursor);
  };

  // 按围栏代码块（``` / ~~~）与行内反引号切段，仅在普通正文段里替换 Skill 手势。
  const codePattern = /(^|\n)(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n\2[ \t]*(?=\n|$)|$)|(`+)[^\n`]*?\3/g;
  let cursor = 0;
  let result = "";
  for (const match of full.matchAll(codePattern)) {
    const start = match.index ?? 0;
    if (start > cursor) result += replaceSegment(full.slice(cursor, start));
    result += match[0];
    cursor = start + match[0].length;
  }
  if (cursor < full.length) result += replaceSegment(full.slice(cursor));
  return result;
}
