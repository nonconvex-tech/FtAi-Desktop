import type { TerminalView } from "../model.ts";
/** 终端模型只接受明确的会话与内容身份，不跟随当前主会话漂移。 */
export interface TerminalTabIdentity {
  readonly sessionId: string;
  readonly contentId: string;
}
/** 两框架共用资源管理器的窄端口，所有 IO 仍由原 SDK 与本插件模型执行。 */
export interface TerminalPorts {
  t(key: string, named?: Record<string, unknown>): string;
  logger: {
    warn(message: string, ...details: unknown[]): void;
    error(message: string, ...details: unknown[]): void;
  };
  keyCombo(event: KeyboardEvent): string | null;
  isAppShortcut(combo: string): boolean;
  openExternal(url: string): Promise<void>;
  openTerminalView(
    tab: TerminalTabIdentity,
    signal: AbortSignal,
  ): Promise<TerminalView>;
  closeTerminal(tab: TerminalTabIdentity): Promise<void>;
  retainTerminals(tabs: readonly TerminalTabIdentity[]): Promise<void>;
}
