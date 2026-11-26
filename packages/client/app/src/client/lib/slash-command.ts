/**
 * 应用自己的斜杠命令名（由 ChatInput 定义，那里用 {@link CoreSlashCommandName} 约束）。插件的斜杠命令与它们重名时，
 * 在注册时就被跳过（见 feature-registry.ts）。
 */
export const CORE_SLASH_COMMAND_NAMES = ["/goal", "/compact", "/mcp", "/init"] as const;

export type CoreSlashCommandName = (typeof CORE_SLASH_COMMAND_NAMES)[number];

/** 插件斜杠命令的名字：`/` 加一段不含空白与 `/` 的文字，菜单按 `/` 之后的部分匹配输入。 */
export function isValidSlashCommandName(name: string): boolean {
  return /^\/[^\s/]+$/.test(name);
}

/** 执行斜杠命令前记下的命令文字：所在会话、在草稿里的位置与原文。 */
export interface SlashCommandToken {
  sessionId: string;
  start: number;
  end: number;
  text: string;
}

/**
 * 插件命令异步执行完、要求清掉命令文字时，算出删掉它之后的草稿。执行期间用户可能切走会话或接着输入：
 * 会话不同、或那段文字已不是原来的命令时返回 null，不动草稿，免得删掉用户新写的内容。
 * @param draft - 当前草稿。
 * @param sessionId - 当前输入框所属的会话。
 * @param token - 执行前记下的命令文字。
 * @returns 删掉命令文字后的草稿；不该删时为 null。
 */
export function draftWithoutSlashToken(draft: string, sessionId: string | null, token: SlashCommandToken): string | null {
  if (sessionId !== token.sessionId || draft.slice(token.start, token.end) !== token.text) return null;
  return draft.slice(0, token.start) + draft.slice(token.end);
}

/** 一行斜杠命令的命令名（同宿主命令表的解析）：`/` 后面是小写字母开头的名字，接着是空白或行尾。不是命令时为 null。 */
export function hostCommandName(line: string): string | null {
  return /^\/([a-z][a-z0-9_-]*)(?=$|[\t\n\r ])/.exec(line)?.[1] ?? null;
}

/**
 * 宿主命令能不能用这个名字：核心命令与界面插件的 `slashCommands` 优先，同名的宿主命令不列出、也不执行。
 * @param name - 宿主命令名，不带斜杠。
 * @param featureNames - 界面插件斜杠命令的名字（带斜杠，同 {@link isValidSlashCommandName}）。
 */
export function hostCommandAllowed(name: string, featureNames: readonly string[]): boolean {
  const slash = `/${name}`;
  return !(CORE_SLASH_COMMAND_NAMES as readonly string[]).includes(slash) && !featureNames.some((item) => item.toLowerCase() === slash);
}
