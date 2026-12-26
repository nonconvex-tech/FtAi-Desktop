/**
 * 代码托管平台的共用一层：Git 来源按勾选仓库 origin 的托管地址分组，每个地址认一个平台，各平台的客户端实现同一个接口。
 * 线程键与平台无关：`git:<地址>:<项目路径>#<编号>`（Issue）或 `!<编号>`（GitLab 的 MR、GitHub 的 PR）。
 */
import type { FeedEvent } from '@ftai/plugin-sdk/host'

export type Platform = 'gitlab' | 'github'

export type Fetch = (url: string, init: { headers: Record<string, string>; signal?: AbortSignal }) => Promise<{
  ok: boolean
  status: number
  json(): Promise<unknown>
  text(): Promise<string>
  headers?: { get(name: string): string | null }
}>

/** 一个托管地址上已登录的账号。 */
export interface HostUser {
  id: number
  username: string
  name: string
}

/** 请求失败：令牌无效或权限不够、不是认得的平台、连不上（含限流，下一轮重试）。 */
export class HostError extends Error {
  constructor(readonly code: 'unauthorized' | 'unsupported' | 'unreachable', message: string) {
    super(message)
  }
}

/** 给模型读的一个 Issue、MR 或 PR：标题、状态、描述与最近的评论（时间先后）。 */
export type ThreadView = {
  title: string
  state: string
  url: string
  description: string
  comments: { author: string; at: string; body: string }[]
  /** MR / PR 才有：最近一次流水线；没有流水线时为 null，令牌读不了时是原因。 */
  pipeline?: PipelineView | { error: string } | null
}

/**
 * 最近一次流水线（GitLab pipeline，GitHub 是 PR 头提交的 check runs）：总状态与没通过的作业，作业日志只留末尾。
 * 允许失败的作业不算。最多 {@link FAILED_JOBS_MAX} 个作业，每个日志最多 {@link LOG_TAIL_CHARS} 字符。
 */
export type PipelineView = {
  status: string
  sha: string
  url: string
  failedJobs: { name: string; url: string; log: string }[]
}

export const FAILED_JOBS_MAX = 5
export const LOG_TAIL_CHARS = 4000

/** 作业日志末尾：去掉终端颜色与 GitLab 的折叠段标记，按回车只留每行最后一次刷新的内容，取最后 {@link LOG_TAIL_CHARS} 字符。 */
export function logTail(raw: string): string {
  const text = raw
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
    .replace(/section_(start|end):\d+:[^\r\n]*\r?/g, '')
    .split('\n').map(line => line.split('\r').filter(Boolean).at(-1) ?? '').join('\n')
    .trimEnd()
  return text.length > LOG_TAIL_CHARS ? `…${text.slice(-LOG_TAIL_CHARS)}` : text
}

/** 读不到日志时给模型的说明：多半是令牌权限不够。 */
export const logUnavailable = (error: unknown, scope: string) => `(log unavailable: ${error instanceof Error ? error.message : String(error)}; the token may lack ${scope})`

/** 一轮读到的事件，与这一轮见到的最新时间（服务器时间，毫秒）；没见到新的时为 null，游标不动。 */
export interface HostRead {
  events: FeedEvent[]
  latest: number | null
  /** 这一轮没去读（限流间隔内）：游标不能动，免得跳过还没读的。 */
  skipped?: true
  /** 临时出错（超时、5xx、限流）没读成的项目：游标不能动，下一轮重读；已读到的按事件 id 去重。 */
  failed?: string[]
}

/** 单个项目或线程没读成：被删、改路径（404）或无权限（403）的跳过，不拖垮同一地址的其余；其余是临时出错，返回 true，由调用方记进 `failed`。中止与令牌失效（401）照样抛出。 */
export function isTransient(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted || (error instanceof HostError && error.code === 'unauthorized' && error.message === 'HTTP 401')) throw error
  return !(error instanceof HostError) || error.code === 'unreachable'
}

/** 一个托管地址的只读客户端。插件里没有任何写托管平台的请求。 */
export interface HostClient {
  readonly host: string
  readonly platform: Platform
  /** 校验令牌，返回账号。 */
  user(signal?: AbortSignal): Promise<HostUser>
  /** 勾选项目里 `since`（毫秒，服务器时间）之后与我有关的事件。 */
  events(projects: string[], me: HostUser, since: number, signal?: AbortSignal): Promise<HostRead>
  /** 进行中工单所在线程（线程键）在 `since` 之后的新评论与状态变化；不是这个地址的线程跳过。 */
  threadNotes(threads: string[], me: HostUser, since: number, signal?: AbortSignal): Promise<HostRead>
  thread(project: string, mr: boolean, iid: number, signal?: AbortSignal): Promise<ThreadView>
}

export const threadOf = (host: string, project: string, mr: boolean, iid: number) => `git:${host}:${project}${mr ? '!' : '#'}${iid}`

/** 解析线程键；不是 Issue、MR 或 PR 的线程时为 null。 */
export function parseThread(thread: string): { host: string; project: string; mr: boolean; iid: number } | null {
  const match = /^git:([^:]+):(.+)([#!])(\d+)$/.exec(thread)
  return match ? { host: match[1]!, project: match[2]!, mr: match[3] === '!', iid: Number(match[4]) } : null
}

/** 托管平台的事件都是高优先级：评估时先于群聊这类低优先级来源的积压。 */
export function hostEvent(fields: Required<Pick<FeedEvent, 'id' | 'thread' | 'at' | 'author' | 'title' | 'text' | 'url' | 'kind'>> & Pick<FeedEvent, 'ends'>): FeedEvent {
  return { ...fields, priority: fields.kind === 'own' ? 'low' : 'high' }
}
