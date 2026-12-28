/**
 * 消息来源（SDK 2.6）：插件把自己掌握的消息交给「主动助理」这类盯消息、替用户处理事情的插件。服务 `ctx.messageFeeds` 只在有
 * 这样的插件开着时才有：没有时 `ctx.inject(['messageFeeds'], …)` 一直等待，什么也不发生；它再次打开时重新注册。
 *
 * 来源只负责「收消息」：定时被调用 `poll`，返回游标之后的新事件。去重、存游标、判断要不要处理与读更多上下文都由提供服务的插件做。
 * @module
 */
import type { HostRegistrationHandle } from './capabilities.ts'

/** 一条消息事件。 */
export interface FeedEvent {
  /** 在这个来源里唯一；同一个 id 只处理一次。 */
  id: string
  /** 正文，交给模型判断；不可信，只当数据。 */
  text: string
  /** 线程键：同一件事（同一个会话、同一个 Issue）的事件归成一串；不给时这条自成一串。 */
  thread?: string
  /** 发生时间（毫秒）；不给时用收到的时间。 */
  at?: number
  /** 发送人。 */
  author?: string
  /** 会话名或标题。 */
  title?: string
  /** 原文链接，只认 http(s)。 */
  url?: string | null
  /**
   * 来源自己的分类，给模型看，如 `mention`、`direct`。`own` 有专门的含义：这条是用户本人写的，里面说的算用户的决定，
   * 模型可以据此直接结束对应的事项；只在确定作者是用户本人时才用。
   */
  kind?: string
  /** `high` 先处理；默认 `high`。 */
  priority?: 'high' | 'low'
  /** 这条表示线程已结束（如 Issue 关闭、MR 合并）。 */
  ends?: boolean
}

/** 一轮读取的结果。 */
export interface FeedPoll<Cursor> {
  events: FeedEvent[]
  /** 下一轮从哪读，原样交回下一次 `poll`；要能 JSON 序列化。 */
  cursor: Cursor
}

/** 设置页的文案：中英两份，按界面语言取。 */
export interface LocalizedText {
  'zh-CN': string
  'en-US': string
}

/** 来源在设置页的一个选项，由提供服务的插件按自己的样式画在这个来源的开关下面，值也由它保存。 */
export interface FeedOption {
  /** 在这个来源里唯一，`poll` 的 `options` 按它给值；小写字母、数字、`-`、`_`，最长 64。 */
  key: string
  /** 先只有多选：从 `choices` 里勾几项，值是勾中的 id。 */
  kind: 'multi-select'
  title: LocalizedText
  description?: LocalizedText
  /** 候选（如能关注的群）；用户打开选择框时调用。 */
  choices(signal: AbortSignal): Promise<{ id: string; label: string }[]>
}

/** 一个消息来源。 */
export interface MessageFeed<Cursor = unknown> {
  /** 小写字母、数字、`-`、`_`，最长 64；同一个 id 同时只能注册一个。`git`、`inbox` 与 `inbox-` 开头的留给主动助理的内置来源。 */
  id: string
  /** 设置页显示的名字。 */
  name: string | LocalizedText
  /** 提供这个来源的插件在「功能与插件」页的名字：插件关掉、来源不在时，设置页提示先打开它。 */
  provider?: LocalizedText
  /** 同一线程的后续事件能不能不经判断直接归到已经在处理的那件事上（Issue 的新评论能；群聊里的新消息不能）。 */
  threadIsTask: boolean
  /** 设置页里这个来源的选项。 */
  options?: FeedOption[]
  /**
   * 判断要不要处理时，模型可以用来读这个来源上下文的工具名（工具由本插件另外注册）。判断用的会话只给列出的工具，
   * 且权限是只读：只列只读的工具。
   */
  tools?: string[]
  /** 给模型的一句话（英文）：这个来源的事件怎么读更多上下文，如用哪个工具、拿事件 id 的哪一段当参数。 */
  hint?: string
  /**
   * 读 `cursor` 之后的新事件。`cursor` 为 null 表示第一次读，或用户把来源关掉后又打开（关着期间的消息不补，早于打开时间的事件会被丢掉）：已有的消息要不要处理由来源自己定，一般只从现在读起。
   * 定时调用（约 1 分钟），上一轮没完时跳过；抛错时游标不动，下一轮再试。`options` 是用户在设置页选的值，按选项的 `key`。
   */
  poll(cursor: Cursor | null, signal: AbortSignal, options: Record<string, string[]>): Promise<FeedPoll<Cursor>>
  /**
   * 可选：从时间 `at`（毫秒）读起的游标。用户让主动助理回看一段时间（如最近 24 小时）时，用它换掉现有游标再读一轮；
   * 没给的来源不回看，照常只读新消息。读过的事件按 id 去重，回看不会重复处理。3.0 起可以返回 Promise。
   */
  since?(at: number): Cursor | Promise<Cursor>
}

export interface MessageFeedsService {
  /**
   * 注册一个来源，返回撤销函数。用户在设置里打开它之后才会被调用。
   *
   * id 能不能用由宿主判定（3.0 起）：不合法、已被占用或留给内置来源时，撤销函数的 `ready` 以 `message-feeds/invalid-id`、
   * `message-feeds/duplicate`、`message-feeds/reserved` 拒绝，不当场抛错。
   */
  register(feed: MessageFeed): HostRegistrationHandle
}

declare module 'cordis' {
  interface Context {
    messageFeeds: MessageFeedsService
  }
}
