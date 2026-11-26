/** 两框架共用的输入语义；不引用组件或运行时。 */
/** 输入框所属的会话。侧聊也复用输入框，所以由应用经 props 与参数传入，不能用全局的当前会话。 */
export interface ComposerSession {
  /** 会话 id。新对话也有（界面预先生成），宿主上要等首条消息发出才建，建会话用的就是这个 id。 */
  readonly sessionId: string
  /** 还没发出第一条消息。 */
  readonly isNew: boolean
  /** 是右侧栏里的侧聊。 */
  readonly isSideChat: boolean
}

/** 界面发起的一次发送。 */
export interface ComposerSendRequest {
  session: ComposerSession
  /** 新一轮（输入框、示例问题、编辑重发、MCP 应用代发）、运行中追问、开始 Goal。 */
  kind: 'send' | 'followUp' | 'goal'
}

/** 斜杠命令执行时可用的界面能力。 */
export interface SlashCommandUi {
  /** 在输入框所在处显示一条提示，替换正在显示的那条，约 2.4 秒后消失。 */
  showNotice(type: 'success' | 'error', message: string): void
}

/** 输入框斜杠菜单里的一条命令，列在应用自己的命令之后、Skill 之前。 */
export interface FeatureSlashCommand {
  /** 功能内唯一的标识。 */
  id: string
  /** 用户输入的命令名，不加 `feature:` 前缀；与应用自己的命令或先注册的功能重名（不分大小写）时跳过并上报。 */
  name: `/${string}`
  /** 菜单里的标题；在 computed 里调用，随语言切换重新求值。 */
  title(): string
  /** 菜单里的一句说明；同上。 */
  description(): string
  /** 额外的搜索关键词。 */
  keywords?: readonly string[]
  /** 在 computed 里调用；返回 false 时菜单里不列。 */
  available(session: ComposerSession): boolean
  /** 会话正在运行一轮（或压缩）时也列出并可执行；缺省时运行中不列。 */
  whileBusy?: boolean
  /**
   * 执行命令。返回 true 时清掉输入框里的命令文字；会话已切走或那段文字已被改过时不动。
   * 不在组件 setup 里调用，取不到 `useShellNotice`，要提示结果用 `ui.showNotice`。
   */
  run(session: ComposerSession, ui: SlashCommandUi): Promise<boolean>
}

/** 聊天区浮层的 props。 */
export interface ChatOverlayProps {
  /** 聊天区的会话。 */
  sessionId: string
  /** 聊天区此刻有别的提示、文件正拖进来，或被设置页挡住：浮层不该显示，也不该把这时算作已展示。 */
  blocked: boolean
}
