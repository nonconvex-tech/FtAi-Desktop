import { isFeatureKey, type FeatureKey } from "./feature-ids";
import { isMac } from "./platform-info";

/**
 * 核心快捷键定义与纯函数工具（不依赖界面框架、状态库和功能注册表）。
 *
 * 组合键序列化格式：小写、"+" 连接、修饰键固定顺序 mod → ctrl → alt → shift，主键放最后。
 * 如 "mod+b"、"mod+shift+k"。mod = macOS 的 metaKey / 其他平台的 ctrlKey；
 * "ctrl" 仅在 macOS 上作为独立修饰键出现（⌃，如 "ctrl+shift+g"），其他平台 ctrlKey 即 mod。
 */

export type KeybindingActionId =
  | "toggleSidebar"
  | "toggleChangeSidebar"
  | "toggleFullView"
  | "focusTerminal"
  | "toggleSettings"
  | "goBack"
  | "goForward"
  | "previousMode"
  | "nextMode"
  | "newChat"
  | "openSearch"
  | "openSideChat"
  | "previousSession"
  | "nextSession"
  | "nextAttentionSession"
  | `openSession${1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9}`
  | "togglePinSession"
  | "archiveSession"
  | "markSessionUnread"
  | "openFileTab"
  | "openReview"
  | "openFolder"
  | "quitApp"
  | "zoomIn"
  | "zoomOut"
  | "zoomReset";

/** 快捷键 id：核心动作，或功能命令的 key（`feature:<功能 id>:<命令 id>`）。 */
export type KeybindingId = KeybindingActionId | FeatureKey;

export type KeybindingCategory = "general" | "session";

export interface KeybindingDefinition {
  id: KeybindingId;
  /** 默认组合键，如 "mod+b" */
  defaultKeys: string;
  /** 可选的同义/备用默认组合键（如快速唤起终端同时支持 Cmd+J 和 Ctrl+`） */
  aliasKeys?: string[];
  category: KeybindingCategory;
  /** 核心动作的稳定语义键；翻译由消费方完成。 */
  labelKey: string;
  /** 只在此刻有这个动作时才占键位、列进设置页；其余核心动作始终占着。 */
  conditional?: boolean;
}

/** 核心动作的名称取 `shortcuts.actions.<id>`。 */
function core(
  id: KeybindingActionId,
  defaultKeys: string,
  category: KeybindingCategory,
  aliasKeys?: string[],
): KeybindingDefinition {
  return { id, defaultKeys, category, labelKey: `shortcuts.actions.${id}`, ...(aliasKeys ? { aliasKeys } : {}) };
}

export const CORE_KEYBINDINGS: readonly KeybindingDefinition[] = [
  core("toggleSidebar", "mod+b", "general"),
  core("toggleChangeSidebar", "mod+alt+b", "general"),
  // 对标 Codex 的 ⌘⇧F：进入 / 退出完整视图
  core("toggleFullView", "mod+shift+f", "general"),
  // 快速唤起终端：保留原有主键和备用键。mac 上默认 ⌘J 且别名支持 ⌃`；Windows/Linux 默认 Ctrl+` 且别名支持 Ctrl+J
  core("focusTerminal", isMac ? "mod+j" : "mod+`", "general", isMac ? ["ctrl+`"] : ["mod+j"]),
  core("toggleSettings", "mod+,", "general"),
  core("goBack", "mod+[", "general"),
  core("goForward", "mod+]", "general"),
  // 顶层模式：切到左边、右边相邻的一个；只有一个模式时没有这两个动作
  { ...core("previousMode", "mod+alt+arrowleft", "general"), conditional: true },
  { ...core("nextMode", "mod+alt+arrowright", "general"), conditional: true },
  core("newChat", "mod+n", "session"),
  core("openSearch", "mod+k", "session"),
  core("openSideChat", "mod+alt+s", "session"),
  // 侧栏会话：上一条、下一条按侧栏可见顺序、首尾相接；第 1–9 条数未折叠分区里可见的行
  core("previousSession", "mod+alt+[", "session"),
  core("nextSession", "mod+alt+]", "session"),
  core("nextAttentionSession", "mod+alt+a", "session"),
  ...([1, 2, 3, 4, 5, 6, 7, 8, 9] as const).map((n) => core(`openSession${n}`, `mod+${n}`, "session")),
  core("togglePinSession", "mod+alt+p", "session"),
  // 避开 ⌘⇧A / Ctrl+Shift+A（微信/企微/QQ 常用全局截图快捷键），归档改用 E（Archive 常见惯例）
  core("archiveSession", "mod+shift+e", "session"),
  core("markSessionUnread", "mod+shift+u", "session"),
  core("openFileTab", "mod+p", "general"),
  // 对标 Codex 的 ^⇧G；非 mac 上 ctrlKey 即 mod，同一物理组合序列化为 mod+shift+g
  core("openReview", isMac ? "ctrl+shift+g" : "mod+shift+g", "general"),
  // 菜单补充：打开文件夹、退出应用与视图缩放。缩放三项沿用浏览器惯例（Ctrl/⌘ = / - / 0）。
  core("openFolder", "mod+o", "general"),
  core("quitApp", "mod+q", "general"),
  core("zoomIn", "mod+=", "general"),
  core("zoomOut", "mod+-", "general"),
  core("zoomReset", "mod+0", "general"),
];

/** 功能命令的快捷键 id；按下时交给注册表执行。 */
export function isFeatureKeybinding(id: string): id is FeatureKey {
  return isFeatureKey(id);
}

/**
 * 主键归一化。
 *
 * 字母/数字取 e.code（KeyB → "b"、Digit1 → "1"）：避免 mac 上 Alt+字母产生
 * 特殊字符（如 Alt+N → "ñ"）、Shift 改变 e.key（Shift+1 → "!"）导致同一物理键
 * 序列化结果不一致；其余键（","、"["、"f1"、"arrowup" 等）用 e.key 小写。
 * 纯修饰键返回 null。
 */
function normalizeMainKey(e: KeyboardEvent): string | null {
  const code = e.code;
  const letter = /^Key([A-Z])$/.exec(code);
  if (letter) return letter[1].toLowerCase();
  const digit = /^Digit(\d)$/.exec(code);
  if (digit) return digit[1];
  if (code === "Backquote") return "`";
  // 方括号同样取物理键：mac 上 Option+[ 的 e.key 是「“」，不按 code 取时 mod+alt+[ 永远匹配不上
  if (code === "BracketLeft") return "[";
  if (code === "BracketRight") return "]";

  const key = e.key;
  if (key === "Meta" || key === "Control" || key === "Alt" || key === "Shift") return null;
  // "+" 是序列化分隔符，主键为 "+" 时改用别名，避免 "mod++" 解析歧义
  if (key === "+") return "plus";
  return key.toLowerCase();
}

/** 当前平台的主修饰键（mac 为 Command，其他平台为 Ctrl）是否按下；键盘与鼠标事件通用。 */
export function hasModKey(e: Pick<KeyboardEvent, "metaKey" | "ctrlKey">): boolean {
  return isMac ? e.metaKey : e.ctrlKey;
}

/** 从 keydown 事件生成组合串；匹配与录制共用，保证两端序列化一致。纯修饰键返回 null。 */
export function comboFromEvent(e: KeyboardEvent): string | null {
  const key = normalizeMainKey(e);
  if (!key) return null;
  const parts: string[] = [];
  if (hasModKey(e)) parts.push("mod");
  // 仅 mac 上 Control 是独立修饰键；其他平台 ctrlKey 已计入 mod
  if (isMac && e.ctrlKey) parts.push("ctrl");
  if (e.altKey) parts.push("alt");
  if (e.shiftKey) parts.push("shift");
  parts.push(key);
  return parts.join("+");
}

/** 组合是否可作为快捷键：必须含 mod/ctrl/alt，排除裸键/纯 shift，避免劫持正常输入 */
export function isValidCombo(combo: string): boolean {
  return combo.startsWith("mod+")
    || combo.startsWith("ctrl+")
    || combo.startsWith("alt+")
    || combo.includes("+ctrl+")
    || combo.includes("+alt+");
}

/** 事件目标是否为可编辑区域（输入框/文本域/富文本） */
export function isEditableTarget(e: KeyboardEvent): boolean {
  const el = e.target as HTMLElement | null;
  if (!el) return false;
  return el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable;
}

const NATIVE_MODIFIERS: Record<string, string> = { mod: "CmdOrCtrl", ctrl: "Control", alt: "Alt", shift: "Shift" };
const MAC_MODIFIERS: Record<string, string> = { mod: "⌘", ctrl: "⌃", alt: "⌥", shift: "⇧" };
const WIN_MODIFIERS: Record<string, string> = { mod: "Ctrl", ctrl: "Ctrl", alt: "Alt", shift: "Shift" };

/** 特殊主键的显示映射；未列出的单字符键直接大写显示 */
const KEY_DISPLAY: Record<string, string> = {
  arrowup: "↑",
  arrowdown: "↓",
  arrowleft: "←",
  arrowright: "→",
  enter: "↵",
  backspace: "⌫",
  delete: "⌦",
  escape: "Esc",
  tab: "Tab",
  " ": "Space",
  plus: "+",
  "`": "`",
};

const NATIVE_ACCELERATOR_KEYS: Record<string, string> = {
  " ": "Space",
  plus: "Equal",
  _: "Minus",
  "<": "Comma",
  ">": "Period",
  ":": "Semicolon",
  '"': "Quote",
  "?": "Slash",
  "|": "Backslash",
  "~": "Backquote",
  "`": "Backquote",
  "{": "BracketLeft",
  "}": "BracketRight",
};

/** 格式化显示：mac 输出 "⌘⇧K"（符号直接拼接），其他平台 "Ctrl+Shift+K" */
export function formatShortcut(combo: string): string {
  const parts = combo.split("+");
  const mainKey = parts[parts.length - 1];
  const modifiers = parts.slice(0, -1);
  const keyLabel = KEY_DISPLAY[mainKey] ?? mainKey.toUpperCase();

  if (isMac) {
    return modifiers.map((m) => MAC_MODIFIERS[m] ?? m).join("") + keyLabel;
  }
  return [...modifiers.map((m) => WIN_MODIFIERS[m] ?? m), keyLabel].join("+");
}

/** 转为 Electron 原生菜单 accelerator；菜单会按平台渲染为 ⌘/Ctrl 等系统符号。 */
export function toNativeAccelerator(combo: string): string {
  const parts = combo.split("+");
  const mainKey = parts[parts.length - 1];
  const modifiers = parts.slice(0, -1).map((modifier) => NATIVE_MODIFIERS[modifier] ?? modifier);
  return [...modifiers, NATIVE_ACCELERATOR_KEYS[mainKey] ?? mainKey].join("+");
}
