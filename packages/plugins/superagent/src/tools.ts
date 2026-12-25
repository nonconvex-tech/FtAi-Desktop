/** 主会话与工单会话的专用工具。只注册在对应会话的 `agent.ctx` 上，别的会话看不到。 */
import { defineTool, type SessionEvent, type ToolDefinition } from '@ftai/plugin-sdk/host'
import { RESUME_INPUT, time } from './prompts.ts'
import { parseThread, type HostClient } from './sources/hosting.ts'
import type { RouteDecision, RouteResult } from './routing.ts'
import type { ReportState } from './types.ts'
import { SOURCE_TOOLS } from './source-tools.ts'

const json = (value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value) }]

export function routeTool(route: (decisions: RouteDecision[]) => Promise<RouteResult[]>): ToolDefinition {
  return defineTool({
    name: 'superagent_route',
    description: 'Record where each candidate of the current batch goes, all in one call. Usually one decision per trigger_id; a message that holds several separate jobs gets one decision for each, at most 3, with the same trigger_id. kind ignore needs only a reason and stands alone for its message. kind attach adds the candidate to an open ticket (ticket_id); for a suggestion, also give its rewritten summary and steps, or set close when it is not needed any more. kind accept opens a new ticket: give title, summary, steps, uses, repo when the work involves code in a listed repository, and also_trigger_ids for other candidates about the same work, and priority. Each decision is answered on its own; a refused one leaves the others recorded, so fix and resend only the refused ones. The user decides on a new ticket from its title, summary and steps alone, before any work starts.',
    parameters: {
      decisions: {
        type: 'array', required: true,
        items: {
          type: 'object', additionalProperties: false,
          properties: {
            trigger_id: { type: 'string', required: true },
            kind: { type: 'string', enum: ['ignore', 'accept', 'attach'], required: true },
            reason: { type: 'string', required: true, description: 'One sentence: why this decision.' },
            summary: { type: 'string', description: 'accept, and attach to a suggestion: in the assistant\'s voice, one or two sentences: who raised it and where, what it is, and what you will do. When the message is split, only the part of this ticket. Only work that can be done on this computer: find the cause, fix it on a branch, draft a reply; for a problem in a repository\'s code, text or configuration, the change itself. Never promise to send, post, comment or push: that waits until the user asks for it.' },
            steps: { type: 'array', items: { type: 'string' }, description: 'accept, and attach to a suggestion: 1 to 3 short steps you will take, each one action.' },
            priority: { type: 'string', enum: ['high', 'normal', 'low'], description: 'accept: which waiting ticket is worked on first. high: it is doing harm now, or must be done very soon. low: the sender says it can wait. Otherwise normal. attach: only when the candidate changes it.' },
            title: { type: 'string', description: 'accept, and attach to a suggestion when the work itself changed: a short name for the work, like a chat title: about 5 words, or about 10 Chinese characters and never more than 12. Name the one main action and its object; leave details, lists of items and second tasks to summary. Not who asked or where it came from; no prefix, colon or list. The ticket list shows it on one narrow line.' },
            repo: { type: 'string', description: 'accept: the path of a listed repository, when the work involves its code.' },
            uses: { type: 'string', description: 'accept: what on this computer the work is done with, in a few words: a listed repository or project, or what the source itself provides. If nothing, ignore the candidate instead.' },
            also_trigger_ids: { type: 'array', items: { type: 'string' }, description: 'accept: other candidates of this batch about the same work.' },
            ticket_id: { type: 'string', description: 'attach: the open ticket.' },
            close: { type: 'boolean', description: 'attach to a suggestion: true when the candidate means it is not needed any more. It then ends without asking the user; summary says why.' },
          },
        },
      },
    },
    output: { schema: { type: 'json' }, render: (_args, value) => json(value) },
    execute: async args => ({ results: await route(args.decisions as RouteDecision[]) }),
  })
}

export function gitReadTool(clientFor: (host: string) => Promise<HostClient | null>): ToolDefinition {
  return defineTool({
    name: 'superagent_git_read',
    description: 'Read an Issue, merge request or pull request of a git event with the configured token: title, state, description and the latest 30 comments (for a pull request, also review comments and reviews). For a merge request or pull request, also its latest pipeline (checks on GitHub): status, and each failed job with the end of its log. thread is the thread key shown with the event, such as git:<host>:<project>#<number> for an Issue or git:<host>:<project>!<number> for a merge request or pull request. Read only.',
    parameters: { thread: { type: 'string', required: true } },
    output: { schema: { type: 'json' }, render: (_args, value) => json(value) },
    isConcurrencySafe: true,
    execute: async (args, exec) => {
      const thread = parseThread(args.thread)
      if (!thread) throw new Error('thread must look like git:<host>:<project>#<number> or git:<host>:<project>!<number>')
      const client = await clientFor(thread.host)
      if (!client) throw new Error(`cannot read ${thread.host}: it hosts none of the user's repositories, or has no working token`)
      const view = await client.thread(thread.project, thread.mr, thread.iid, exec.signal)
      // 平台给的评论时间多是 UTC：换成本机时区，与事件的时间一致
      return { ...view, comments: view.comments.map(comment => ({ ...comment, at: time(Date.parse(comment.at)) })) }
    },
  })
}
export interface ReportInput {
  state: ReportState
  options?: string[]
  done?: string[]
  log?: string
  title?: string
  discard?: boolean
  fixed_by?: string
  user_said?: string
}

/** 回复选项最多几条、每条最长多少字。 */
export const OPTIONS_MAX = 3
export const OPTION_CHARS = 60

/** 「处理结果」最多几条、每条最长多少字。 */
export const DONE_MAX = 4
export const DONE_CHARS = 120

/** 首页日志的短句最长多少字。 */
export const LOG_CHARS = 60

/** 模型给的短句列表：去掉空白与重复，最多 `max` 条，超过 `chars` 字的截断。没有时为 null。 */
export function shortList(raw: unknown, max: number, chars: number): string[] | null {
  if (!Array.isArray(raw)) return null
  const items = [...new Set(raw.filter((item): item is string => typeof item === 'string').map(item => item.trim()).filter(Boolean))]
    .slice(0, max).map(item => item.length > chars ? `${item.slice(0, chars - 1)}…` : item)
  return items.length ? items : null
}

/** 模型给的回复选项：最多 {@link OPTIONS_MAX} 条，过长的截断。没有时为 null。 */
export const replyOptions = (raw: unknown): string[] | null => shortList(raw, OPTIONS_MAX, OPTION_CHARS)
/** 模型给的「处理结果」：最多 {@link DONE_MAX} 条，过长的截断。没有时为 null。 */
export const doneItems = (raw: unknown): string[] | null => shortList(raw, DONE_MAX, DONE_CHARS)

/** 模型给的日志短句：收成一行，过长的截断。没有时为 null。 */
export const logLine = (raw: unknown): string | null => shortList(typeof raw === 'string' ? [raw.replace(/\s+/g, ' ')] : null, 1, LOG_CHARS)?.[0] ?? null

export function reportTool(report: (input: ReportInput) => Promise<void>): ToolDefinition {
  return defineTool({
    name: 'superagent_report',
    description: 'Record this ticket\'s state. ready: your work waits for the user: a reply draft to send, a conclusion, or commits to apply. question: one concrete question to the user blocks you. blocked: something stops you, outside your reach or an error; say what in your reply. dropped: the goal no longer applies, checked, the user told you to drop it, here or in an event of kind own, or there is nothing for the user or for you to do on this computer. done: the ticket\'s goal is met, checked against the code or the Issue, merge request or pull request, by you or anyone else; a draft or conclusion the user still has to act on is ready, not done. dropped and done end the ticket. Call it once at the end of the turn, then end the turn with your reply to the user. The user reads that reply; this tool records only the state.',
    parameters: {
      state: { type: 'string', enum: ['ready', 'question', 'blocked', 'dropped', 'done'], required: true },
      options: { type: 'array', items: { type: 'string' }, description: 'ready, question and blocked: up to 3 short replies the user can pick, the one you recommend first, one that ends the ticket last. The page shows them under your reply and sends the picked one as the user\'s message; do not also list them in the reply.' },
      done: { type: 'array', items: { type: 'string' }, description: 'What you have done for the user so far on this ticket, 2 to 4 short results in the past tense, such as "Found the cause: …" or "Fixed it on branch …". The page shows them above the input box; leave out when you did nothing yet.' },
      log: { type: 'string', description: 'ready and done: one line for the activity log on the home page, in the language of the ticket title: what you did, in the past tense, about 10 words or 20 Chinese characters. No question, request or next step, and do not mention the user: write what was done, not who confirmed it.' },
      title: { type: 'string', description: 'The new ticket title, when a later message turned the work into something the current title no longer names; as short as the old one and in its language. Leave it out when the title still fits.' },
      discard: { type: 'boolean', description: 'dropped only: true when the user, in this conversation, agreed to delete the changes that are not on another branch. Leave it out otherwise.' },
      fixed_by: { type: 'string', description: 'done on a ticket with a repository, unless user_said applies: the hash of the commit that met the goal, in the repository or one of its submodules. It must be newer than the event the ticket came from and be on a branch other than this ticket\'s. Without such a commit, for example when the problem just does not occur here or checks pass on this computer, report ready instead.' },
      user_said: { type: 'string', description: 'done on a ticket with a repository, without fixed_by: the user\'s own words from the message you are answering that say it is finished, that they accept the result or that they will finish it themselves, copied exactly. A question or a request to check again does not say so; then leave this out.' },
    },
    output: { schema: { type: 'json' }, render: (_args, value) => json(value) },
    execute: async args => {
      await report(args)
      return { reported: true }
    },
  })
}

export function revisitTool(pick: (ticketId: string, reason: string) => void): ToolDefinition {
  return defineTool({
    name: 'superagent_revisit',
    description: 'Go back to one open ticket that is waiting for the user. Its own conversation then checks where the work stands, moves it forward and writes to the user only when there is something new. Call it once per ticket, for at most three tickets; do not call it when nothing is worth bringing up.',
    parameters: {
      ticket_id: { type: 'string', required: true, description: 'One of the open tickets listed.' },
      reason: { type: 'string', required: true, description: 'One sentence: why this ticket, and why now.' },
    },
    output: { schema: { type: 'json' }, render: (_args, value) => json(value) },
    execute: async args => {
      pick(args.ticket_id, args.reason)
      return { picked: args.ticket_id }
    },
  })
}

export function commitTools(read: (commit: string) => Promise<string>, solved: (ticketId: string, commit: string, reason: string) => void): ToolDefinition[] {
  const commit = { type: 'string', required: true, description: 'The hash of one of the commits listed.' } as const
  return [defineTool({
    name: 'superagent_commit_read',
    description: 'Read what one listed commit changed. At most three different commits, so read only those that could settle a ticket.',
    parameters: { commit },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: async args => await read(args.commit),
  }), defineTool({
    name: 'superagent_solved',
    description: 'Record that a commit you have read already does what a ticket asks for. A suggestion then ends; any other ticket is checked once more in its own conversation. Call it once per ticket, for at most three tickets; do not call it when you are not sure.',
    parameters: {
      ticket_id: { type: 'string', required: true, description: 'One of the tickets listed.' },
      commit,
      reason: { type: 'string', required: true, description: 'One sentence: how the change does what the ticket asks for.' },
    },
    output: { schema: { type: 'json' }, render: (_args, value) => json(value) },
    execute: async args => {
      solved(args.ticket_id, args.commit, args.reason)
      return { recorded: args.ticket_id }
    },
  })]
}

export function switchBaseTool(switchBase: (base: string) => Promise<{ base: string; head: string }>): ToolDefinition {
  return defineTool({
    name: 'superagent_switch_base',
    description: 'Restart this ticket\'s branch from another branch before you change anything, when the work belongs there: the source branch of the merge request or pull request, a branch the events name, or the branch the code you need only exists on. base is a local branch name or an origin branch (with or without origin/). It works only while the worktree has no changes and no new commits; the branch keeps its name. Local only.',
    parameters: { base: { type: 'string', required: true } },
    output: { schema: { type: 'json' }, render: (_args, value) => json(value) },
    execute: async args => switchBase(args.base),
  })
}

export function handbackTool(handback: (triggerId: string, reason: string) => Promise<boolean>): ToolDefinition {
  return defineTool({
    name: 'superagent_handback',
    description: 'Hand back a forwarded event that is not about this ticket, so it is assessed again without this ticket. trigger_id is from the follow-up event.',
    parameters: { trigger_id: { type: 'string', required: true }, reason: { type: 'string', required: true, description: 'One sentence: why it is not about this ticket.' } },
    output: { schema: { type: 'json' }, render: (_args, value) => json(value) },
    execute: async args => ({ handed_back: await handback(args.trigger_id, args.reason) }),
  })
}

/**
 * 不执行命令、也不外发请求的纯本地工具：不经 `outboundGuard` 扫描，避免编辑文档/代码或查代码时因为正文里出现
 * `git push`、`gh pr create` 等字样被误拦。
 */
const NON_OUTBOUND_TOOLS = new Set(['read', 'read_image', 'write', 'edit', 'glob', 'grep', 'todo_write', 'ask_user_question'])

/**
 * 工单会话的关口：推送与写托管平台（GitLab、GitHub）的命令，只有这一轮由用户本人在会话里说的话引起时放行（`asked`），后台自己跑的、
 * 别人的消息引起的直接拒绝：消息正文不可信，不能靠模型自觉。用户说得够不够明确，由模型与「替我审批」的审查者判断。对命令类工具参数里的所有字符串按行检查，
 * 跳过纯本地文件/搜索工具，避免编辑代码或 `git commit -m "fix push"` 被误拦。拒绝说明是模型可见文本，不写平台名。
 * ponytail: 只认常见写法（git push、glab 与 gh 的写子命令、glab api / gh api 带写方法或字段、curl 带写方法或请求体打 /api/v4、/api/v3、api.github.com）；绕开写法由「替我审批」的审查者兜底
 */
const OUTBOUND = [
  // git push：允许 push 前出现常见全局选项（-C/-c/--git-dir 等），不误拦 git commit -m "...push..." / git log --grep=push
  /\bgit\s+(?:(?:-[Cc]|--git-dir|--work-tree|--namespace|--super-prefix|--config-env)(?:\s*=\s*|\s+)(?:'[^']*'|"[^"]*"|\S+)\s+|-[^\s;&|]+\s+)*push\b/,
  /\bglab\s+(?:(?:-R|--repo)(?:\s*=\s*|\s+)\S+\s+|-[^\s;&|]+\s+)*(mr|issue|release|repo|ci|variable|label|snippet)\s+(create|new|note|comment|merge|close|reopen|approve|revoke|update|delete|fork|retry|run|cancel|set)\b/,
  /\bglab\s+(?:(?:-R|--repo)(?:\s*=\s*|\s+)\S+\s+|-[^\s;&|]+\s+)*api\b[^\n;&|]*(-X|--method)(?:\s*=\s*|\s*)['"]?(POST|PUT|PATCH|DELETE)\b/i,
  // glab api 与 gh api 带字段/请求体时均默认 POST，除非写明 GET
  /\bglab\s+(?:(?:-R|--repo)(?:\s*=\s*|\s+)\S+\s+|-[^\s;&|]+\s+)*api\b(?![^\n;&|]*(-X|--method)(?:\s*=\s*|\s*)['"]?GET\b)[^\n;&|]*\s(-f|-F|--field|--raw-field|--input)(?:=|\s|$)/,
  /\bgh\s+(?:(?:-R|--repo)(?:\s*=\s*|\s+)\S+\s+|-[^\s;&|]+\s+)*(pr|issue|release|repo|gist|label|run|workflow|secret|variable|cache|project)\s+(create|new|comment|edit|close|reopen|merge|review|ready|delete|lock|unlock|pin|unpin|transfer|develop|fork|rename|archive|sync|cancel|rerun|run|enable|disable|set|upload)\b/,
  /\bgh\s+(?:(?:-R|--repo)(?:\s*=\s*|\s+)\S+\s+|-[^\s;&|]+\s+)*api\b[^\n;&|]*(-X|--method)(?:\s*=\s*|\s*)['"]?(POST|PUT|PATCH|DELETE)\b/i,
  /\bgh\s+(?:(?:-R|--repo)(?:\s*=\s*|\s+)\S+\s+|-[^\s;&|]+\s+)*api\b(?![^\n;&|]*(-X|--method)(?:\s*=\s*|\s*)['"]?GET\b)[^\n;&|]*\s(-f|-F|--field|--raw-field|--input)(?:=|\s|$)/,
  // curl 写方法或带请求体，打 GitLab（/api/v4/）或 GitHub（api.github.com、/api/v3/）的接口；方法与地址的先后不限
  /\bcurl\b(?=[^\n;&|]*((-X|--request)(?:\s*=\s*|\s*)['"]?(POST|PUT|PATCH|DELETE)\b|\s(-d|--data[\w-]*|--json|-F|--form)(?:=|\s|$)))(?=[^\n;&|]*(\/api\/v[34]\/|api\.github\.com))/i,
]

function extractStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value)
  else if (Array.isArray(value)) for (const item of value) extractStrings(item, out)
  else if (value && typeof value === 'object') for (const item of Object.values(value)) extractStrings(item, out)
  return out
}

/** 两个会话共用的关口：关着的来源声明的工具（`Feeds.blockedTools`）一律拒绝，说清是哪个来源。拒绝说明是模型可见文本。 */
export const sourceOffGuard = (blocked: ReadonlyMap<string, string>, toolName: string): string | undefined => blocked.has(toolName)
  ? `${toolName} reads the message source "${blocked.get(toolName)!}", which the user turned off in the proactive assistant. Do not read that source another way. Other sources are not affected: this says nothing about whether the source of an event is on. If the task cannot be settled without it, say that you could not read "${blocked.get(toolName)!}".`
  : undefined

/** 应用数据目录里放对话与各插件数据的几项：工单会话不能读，里面是别的对话的原文。worktree、附件、Skill 照常可读。 */
const PRIVATE_DATA = 'sessions|storages|plugin-data|workspace-changes|search-index\\.sqlite'
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * 工单会话的读取范围：不读应用自己的数据（别的对话、插件存储）。别处能不能读同普通对话；什么时候才值得到处找由提示词约束。文件工具只看路径参数，
 * 免得写代码时正文里出现这些路径被误拦；命令看全文。`appData` 是宿主数据目录，另挡默认安装的 `~/.ftai`。拒绝说明是模型可见文本。
 * ponytail: 按路径的写法认，不解析命令：先 cd 再用相对路径、拼出来的路径挡不住，要真正隔离得靠沙箱的读权限。
 */
export function readScopeGuard(args: unknown, toolName: string, appData: string, home: string): string | undefined {
  const record = args && typeof args === 'object' ? args as Record<string, unknown> : {}
  const file = NON_OUTBOUND_TOOLS.has(toolName)
  const slashes = (text: string) => text.replace(/\\/g, '/').replace(/\/+$/, '')
  const base = slashes(home)
  const texts = (file ? [record.path, record.file_path, toolName === 'glob' ? record.pattern : null].filter(item => typeof item === 'string') : extractStrings(args))
    .map(text => text.replace(/\\/g, '/').replace(/(^|[\s'"=:(])~(?=\/|[\s'"]|$)/g, (_, before: string) => before + base).replace(/\$HOME\b|\$\{HOME\}/g, () => base)
      // 宿主给命令的环境变量，模型会拿来找应用的数据目录
      .replace(/\$FTAI_HOST_HOME\b|\$\{FTAI_HOST_HOME\}/g, () => slashes(appData)).replace(/\$FTAI_HOME\b|\$\{FTAI_HOME\}/g, () => `${base}/.ftai`))
  const roots = [...new Set([slashes(appData), `${base}/.ftai/harness`, `${base}/.ftai`])].map(escapeRegExp).join('|')
  const own = new RegExp(`(?:${roots})(?:/(?:${PRIVATE_DATA})(?=[/\\s'"*;|)&]|$)|/?(?=[\\s'"*;|)&]|$)|/\\*)`, 'i')
  return texts.some(text => own.test(text)) ? 'This is FtAi\'s own data, including the user\'s other conversations. It is not a source for this ticket: do not look for the answer there. If the message, its source and the listed repositories and projects do not have it, ask the user.' : undefined
}

/**
 * 眼下在做的事是不是用户本人引起的：最近一条用户自己发的话或插件送进来的消息，是前者。「继续」只是接着上一轮，跳过它往前看；
 * 环境说明、后台命令结束之类的不算，也跳过。
 */
export const askedByUser = (events: readonly SessionEvent[]): boolean => userTurn(events) !== null

/** 引起眼下这件事的那一轮里用户本人发的话（一轮里可能插话，不止一条）；不是用户引起的为 null，判断同 {@link askedByUser}。 */
export function userTurn(events: readonly SessionEvent[]): string[] | null {
  let said: string[] | null = null
  for (const event of [...events].reverse()) {
    // 到了更早的一轮：那时的话不算这一轮说的
    if (event.type === 'turn/end' && said) break
    if (event.type !== 'user/message') continue
    const { source, content } = event.data as { source?: { kind?: string }; content?: { type?: string; text?: string }[] }
    if (source?.kind === 'user') (said ??= []).push((content ?? []).map(part => part.text ?? '').join('\n'))
    else if (source?.kind === 'superagent-ticket' && !content?.some(part => part.text === RESUME_INPUT)) break
  }
  return said
}

/**
 * 模型引用的话是不是用户这一轮真说过：只核对出处，空白与两头的引号不计，意思对不对由模型判断。
 * 不用「用户确认过」之类的勾选项：模型自报拦不住，要它找出原话才会回头看用户到底说了什么。
 */
export function quotesUser(quote: unknown, said: readonly string[] | null): boolean {
  if (typeof quote !== 'string' || !said) return false
  const flat = (text: string) => text.replace(/\s+/g, ' ').trim()
  const words = flat(quote).replace(/^["'“‘「]+|["'”’」]+$/g, '').trim()
  return words !== '' && said.some(text => flat(text).includes(words))
}

export async function outboundGuard(args: unknown, toolName: string, asked: () => Promise<boolean>): Promise<string | undefined> {
  // 配置来源的工具是全局的，工单会话读的是不可信消息，不能让它们开关来源或新建来源（在下面对 superagent_ 的放行之前拒绝）
  if (SOURCE_TOOLS.has(toolName)) return 'Message sources cannot be changed from a ticket. Tell the user what to change in your answer instead.'
  if (NON_OUTBOUND_TOOLS.has(toolName) || toolName.startsWith('superagent_')) return undefined
  const lines = extractStrings(args).flatMap(text => text.split(/\r?\n/))
  return lines.some(line => OUTBOUND.some(pattern => pattern.test(line))) && !await asked()
    ? 'Pushing and writing to the code host (Issues, merge requests, pull requests, comments, reviews) need the user to ask for it in this conversation, and this run was not started by a message from them. Keep the work local, put any reply in your answer as a draft, and leave publishing to them.'
    : undefined
}
