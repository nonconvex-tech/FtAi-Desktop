/**
 * 本插件注册的功能 id。沿用内置终端时的 id：右栏标签的 kind（`feature:terminal`）与菜单命令 key 都由它派生，
 * 已保存的终端标签与用户改过的快捷键照旧认得出来，e2e 也按它打开终端。
 */
export const TERMINAL_FEATURE_ID = 'terminal'

/** 终端标签的数据：标签身份、所属会话与工作目录跨重启保存，会话句柄与退出态只在运行时。 */
export interface TerminalTabData {
  /** 所属会话（宿主上的会话 id）：shell 由宿主在这个会话里起，编辑重发搬到新会话后随接替改绑新会话。 */
  sessionId: string
  /** 标签的稳定身份：本插件的终端模型据此把标签对应到宿主上的终端，页面重载后重连同一个 shell。 */
  contentId: string
  /** 打开时的工作目录，只用于标签的标题与提示；shell 实际在宿主记录的会话工作目录里起。 */
  cwd: string
  /** Shell 通过 OSC 0/2 上报的标题；为空时标签栏回退显示 cwd 目录名。 */
  title: string
  /** 运行时：终端会话管理器里的句柄，不参与持久化；重启恢复后由终端视图惰性重建。 */
  handle?: string
  /** Shell 已退出（运行时态，不持久化）；标签栏据此降灰提示。 */
  exited?: boolean
}

const TITLE_MAX_LENGTH = 256

/** Shell 上报的标题可能很长，存进标签前截断。 */
export function clampTerminalTitle(title: string): string {
  return title.slice(0, TITLE_MAX_LENGTH)
}

/** 运行时句柄与退出态不保存：重启后由视图重新连接。 */
export function saveTerminalTab(data: TerminalTabData): Pick<TerminalTabData, 'sessionId' | 'contentId' | 'cwd' | 'title'> {
  return { sessionId: data.sessionId, contentId: data.contentId, cwd: data.cwd, title: data.title }
}

/**
 * 快照来自 localStorage，可能被旧版本写坏：没有所属会话或内容 id 的丢弃（含主进程 PTY 时代只存目录的标签），
 * 标题按上限截断。
 */
export function restoreTerminalTab(
  saved: Record<string, unknown>,
  context?: { sessionId?: string },
): TerminalTabData | null {
  if (typeof saved.sessionId !== 'string' || !saved.sessionId) return null
  if (typeof saved.contentId !== 'string' || !saved.contentId) return null
  return {
    // 兼容旧版本在编辑重发后遗留的旧会话 id：恢复到具体会话作用域时以当前作用域所属会话为准。
    sessionId: context?.sessionId || saved.sessionId,
    contentId: saved.contentId,
    cwd: typeof saved.cwd === 'string' ? saved.cwd : '',
    title: typeof saved.title === 'string' ? clampTerminalTitle(saved.title) : '',
  }
}

/** 路径的最后一段（标签标题用）；Windows 路径的反斜杠与末尾的分隔符都认。 */
export function directoryName(path: string): string {
  const normalized = path.replaceAll('\\', '/').replace(/\/+$/, '')
  return normalized.split('/').filter(Boolean).pop() ?? normalized
}
