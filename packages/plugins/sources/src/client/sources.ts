import type {
  ChatSourceContext,
  ChatSourceEntry,
  ChatSourceProvider,
  SessionActivity,
  SessionAttachment,
  SessionFile,
} from '@ftai/plugin-sdk-internal/app'

export interface WebPage { url: string; title: string }
export interface DataNode {
  /** 空串表示没有指定条目。 */
  id: string
  /** 模型给这次调用写的标题，目录里查不到条目时用。 */
  title: string | null
  calls: number
}

export type BuiltinSource =
  | { kind: 'file'; key: string; name: string; path: string; image: boolean; attached: boolean; file: SessionFile }
  | { kind: 'link'; key: string; url: string; title: string }
  | { kind: 'data'; key: string; sourceId: string; nodes: DataNode[] }
  | { kind: 'tool'; key: string; server: string; tools: { name: string; calls: number }[] }
  | { kind: 'web'; key: string; queries: string[]; searches: number; pages: WebPage[]; results: WebPage[] }

export type Source =
  | BuiltinSource
  | { kind: 'provider'; key: string; providerId: string; entry: ChatSourceEntry }

/** 内置来源类别的排序权重；外部来源提供方默认排在数据源（30）与 MCP 工具（50）之间。 */
export const SOURCE_ORDER = {
  file: 10,
  link: 20,
  data: 30,
  providerDefault: 40,
  tool: 50,
  web: 60,
} as const

/** 读到网页内容的工具；其余浏览器工具操作已打开的页面，不算打开了新来源。 */
const PAGE_TOOLS = new Set(['web_fetch', 'browser_open', 'browser_navigate'])
/** 真正读到数据的工具；`data_list`、`data_search` 只是浏览与检索目录。 */
const DATA_TOOLS = new Set(['data_read', 'data_query'])

const MARKDOWN_LINK = /\[((?:\\.|[^\]\\\n])*)\]\(([^()\s]+)\)/g
const BARE_URL = /https?:\/\/[^\s<>()[\]"'`]+/g

/** 只接受 http、https，带账号密码的网址不算来源，也就不会被显示出来。 */
function webUrl(value: unknown): URL | null {
  if (typeof value !== 'string') return null
  try {
    const url = new URL(value)
    return (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password ? url : null
  } catch {
    return null
  }
}

/** 同一个网页的判定：不看 `#` 片段和路径结尾的斜杠。 */
function urlKey(url: URL): string {
  const copy = new URL(url.href)
  copy.hash = ''
  if (copy.pathname.length > 1) copy.pathname = copy.pathname.replace(/\/$/, '')
  return copy.href
}

function urlTitle(url: URL): string {
  return url.host.replace(/^www\./, '') + (url.pathname === '/' ? '' : url.pathname)
}

/** `@` 引用序列化成 file 链接（目录以斜杠结尾），这里还原成本机路径。 */
function localFile(href: string): { path: string; directory: boolean } | null {
  try {
    const url = new URL(href)
    if (url.protocol !== 'file:') return null
    const decoded = decodeURIComponent(url.pathname), directory = decoded.endsWith('/')
    const path = directory ? decoded.slice(0, -1) : decoded
    return { path: url.host ? `//${url.host}${path}` : /^\/[A-Za-z]:/.test(path) ? path.slice(1) : path, directory }
  } catch {
    return null
  }
}

/** 用户消息里的链接：代码块和行内代码里的不算，那是在讨论网址，不是提供来源。 */
export function linksIn(text: string): { label: string; href: string }[] {
  const links: { label: string; href: string }[] = []
  const plain = text.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\n]*`/g, ' ')
  const rest = plain.replace(MARKDOWN_LINK, (_, label: string, href: string) => {
    links.push({ label: label.replace(/\\(.)/g, '$1').trim(), href })
    return ' '
  })
  for (const [href] of rest.matchAll(BARE_URL)) links.push({ label: '', href: href.replace(/[.,;:!?。，；：！？、]+$/, '') })
  return links
}

function baseName(path: string): string {
  return path.split(/[\\/]/).pop() || path
}

function attachmentSource(attachment: SessionAttachment): BuiltinSource {
  const id = attachment.hostAttachment?.attachmentId
  return {
    kind: 'file',
    key: id ? `attachment:${id}` : `file:${attachment.path}`,
    name: attachment.name,
    path: attachment.path,
    image: attachment.kind === 'image',
    attached: true,
    file: { attachment },
  }
}

export interface DeriveSourcesOptions {
  readonly providers?: readonly ChatSourceProvider[]
  readonly context?: ChatSourceContext
  readonly internal?: boolean
}

/**
 * 把会话活动算成来源，判定规则与产品约束见 docs/features/chat-sources.md。从后往前走，每一类里新用到的排在前面；
 * 类别之间按 `SOURCE_ORDER` 固定为文件、链接、数据源、扩展来源提供方、MCP 工具、网页搜索。
 */
export function deriveSources(
  activity: readonly SessionActivity[],
  options: DeriveSourcesOptions = {},
): Source[] {
  const files = new Map<string, BuiltinSource>(), links = new Map<string, BuiltinSource>()
  const data = new Map<string, Map<string, DataNode>>()
  const tools = new Map<string, Map<string, number>>()
  const queries = new Set<string>(), pages = new Map<string, WebPage>(), results = new Map<string, WebPage>()
  let searches = 0

  for (const item of [...activity].reverse()) {
    if (item.kind === 'message') {
      for (const attachment of item.attachments) {
        const source = attachmentSource(attachment)
        if (!files.has(source.key)) files.set(source.key, source)
      }
      for (const { label, href } of linksIn(item.text)) {
        const local = localFile(href)
        if (local) {
          const key = `file:${local.path}`
          if (!files.has(key)) files.set(key, { kind: 'file', key, name: baseName(local.path), path: local.path, image: false, attached: false, file: local })
          continue
        }
        const url = webUrl(href)
        if (!url) continue
        const key = urlKey(url)
        if (!links.has(key)) links.set(key, { kind: 'link', key, url: url.href, title: label && label !== href ? label : urlTitle(url) })
      }
    } else if (item.kind === 'search') {
      searches += item.queries.length
      for (const query of item.queries) queries.add(query)
      for (const result of item.results) {
        const url = webUrl(result.url)
        if (url && !results.has(urlKey(url))) results.set(urlKey(url), { url: url.href, title: result.title?.trim() || urlTitle(url) })
      }
    } else if (item.status === 'completed') {
      const args = (item.arguments ?? {}) as Record<string, unknown>
      const mcp = /^mcp__(.+?)__(.+)$/.exec(item.tool)
      if (PAGE_TOOLS.has(item.tool)) {
        const url = webUrl(args.url)
        if (url && !pages.has(urlKey(url))) pages.set(urlKey(url), { url: url.href, title: urlTitle(url) })
      } else if (DATA_TOOLS.has(item.tool) && typeof args.source_id === 'string') {
        const nodes = data.get(args.source_id) ?? new Map<string, DataNode>()
        const id = typeof args.node_id === 'string' ? args.node_id : ''
        const node = nodes.get(id) ?? { id, title: typeof args.display_title === 'string' ? args.display_title : null, calls: 0 }
        nodes.set(id, { ...node, calls: node.calls + 1 })
        data.set(args.source_id, nodes)
      } else if (mcp) {
        const [, server = '', name = ''] = mcp
        const calls = tools.get(server) ?? new Map<string, number>()
        calls.set(name, (calls.get(name) ?? 0) + 1)
        tools.set(server, calls)
      }
    }
  }

  // 只读过的网页并进「网页搜索」，用户自己给的链接已经单独成行，不再算一次
  for (const key of links.keys()) pages.delete(key)
  // 工具参数里只有网址，搜到过这个网页时用搜索结果的标题
  for (const [key, page] of pages) page.title = results.get(key)?.title ?? page.title

  // 各个来源分组按 `order` 稳定排序合并；`internalOnly` 的提供方仅对内部用户运行。
  const groups: Array<{ order: number; index: number; items: Source[] }> = [
    { order: SOURCE_ORDER.file, index: 0, items: [...files.values()] },
    { order: SOURCE_ORDER.link, index: 1, items: [...links.values()] },
    {
      order: SOURCE_ORDER.data,
      index: 2,
      items: [...data].map(([sourceId, nodes]): Source => ({ kind: 'data', key: `data:${sourceId}`, sourceId, nodes: [...nodes.values()] })),
    },
    {
      order: SOURCE_ORDER.tool,
      index: 3,
      items: [...tools].map(([server, calls]): Source => ({ kind: 'tool', key: `tool:${server}`, server, tools: [...calls].map(([name, count]) => ({ name, calls: count })) })),
    },
    ...(searches > 0 || pages.size > 0
      ? [{
          order: SOURCE_ORDER.web,
          index: 4,
          items: [{ kind: 'web', key: 'web', queries: [...queries], searches, pages: [...pages.values()], results: [...results.values()] } satisfies Source],
        }]
      : []),
  ]

  if (options.providers?.length && options.context) {
    const internal = options.internal ?? false
    let nextIndex = groups.length
    for (const provider of options.providers) {
      if (provider.internalOnly && !internal) continue
      const extracted = provider.extract(activity, options.context)
      if (!extracted.length) continue
      groups.push({
        order: provider.order ?? SOURCE_ORDER.providerDefault,
        index: nextIndex++,
        items: extracted.map((entry): Source => ({
          kind: 'provider',
          key: `provider:${provider.id}:${entry.key}`,
          providerId: provider.id,
          entry,
        })),
      })
    }
  }

  groups.sort((a, b) => a.order - b.order || a.index - b.index)
  return groups.flatMap(group => group.items)
}
