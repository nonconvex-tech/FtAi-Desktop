/**
 * 面板标签的固定快捷键：沿用浏览器约定，不进可配置的快捷键注册表。
 *
 * 网页 Guest 拥有焦点时主窗口收不到 keydown，主进程要在 before-input-event 里识别同一组
 * 组合再转发给宿主；两端共用这一份判定，宿主界面与网页里按同一个键才会得到同一个结果。
 */
export type TabShortcut =
  | "new-tab"
  | "reopen-closed-tab"
  | "previous-tab"
  | "next-tab"
  | "close-other-tabs";

/** Electron `Input` 与 DOM `KeyboardEvent` 的公共子集。 */
export interface TabShortcutInput {
  key: string;
  code: string;
  meta: boolean;
  control: boolean;
  alt: boolean;
  shift: boolean;
}

/**
 * T 沿用原先按字符判定（⌘T 已有的行为，换键盘布局时跟着字符走）；W 与方括号按物理键位：
 * mac 上 ⌥W 的 key 是「∑」，⇧[ 的 key 是「{」，按字符根本认不出来。
 */
export function matchTabShortcut(input: TabShortcutInput, mac: boolean): TabShortcut | null {
  // mac 上只认 ⌘：⌃ 另有用途（⌃⇧G 打开审阅等）；其他平台 Ctrl 即主修饰键
  const command = mac ? input.meta && !input.control : input.control;
  if (!command) return null;
  if (input.key.toLowerCase() === "t" && !input.alt) {
    return input.shift ? "reopen-closed-tab" : "new-tab";
  }
  if (input.code === "KeyW" && input.alt && !input.shift) return "close-other-tabs";
  if (input.shift && !input.alt) {
    if (input.code === "BracketLeft") return "previous-tab";
    if (input.code === "BracketRight") return "next-tab";
  }
  return null;
}

export function matchTabShortcutEvent(event: KeyboardEvent, mac: boolean): TabShortcut | null {
  return matchTabShortcut({
    key: event.key,
    code: event.code,
    meta: event.metaKey,
    control: event.ctrlKey,
    alt: event.altKey,
    shift: event.shiftKey,
  }, mac);
}
