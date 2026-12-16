import { useCallback, useEffect, useMemo } from 'react'
import { useStore } from 'zustand'
import { useShallow } from 'zustand/react/shallow'
import type { SessionActivity, SessionFile, SourceLabels } from '@ftai/plugin-sdk-internal/app'
import { resolveDataSourceDisplay } from '@/services/data-sources.service'
import { appOnly } from '@/lib/session-app'
import { isVisualizeMcpTool } from '@/lib/mcp-app-host'
import type { DataSourceCatalogNode } from '@/types/host/data-sources'
import type { ChatItem, JsonValue, Message } from '@/types'
import { useApplication } from './useApplication'
import { useCoreMessages } from './useCoreMessages'
import { useShell } from './useShell'

const EMPTY: readonly SessionActivity[] = []
// 按消息和工具卡片的对象缓存：流式时只有正文在变，工具卡片的对象不变，结果也就不变，插件不用跟着每个字重算。
const ofMessage = new WeakMap<Message, SessionActivity>()
const ofItem = new WeakMap<ChatItem, SessionActivity | null>()

function userActivity(message: Message): SessionActivity {
  let activity = ofMessage.get(message)
  if (!activity) {
    activity = {
      kind: 'message',
      text: message.content,
      attachments: (message.attachments ?? []).map(({ kind, name, path, hostAttachment }) => ({ kind, name, path, ...(hostAttachment ? { hostAttachment } : {}) })),
    }
    ofMessage.set(message, activity)
  }
  return activity
}

function toolActivity(tool: string, args: JsonValue, status: 'inProgress' | 'completed' | 'failed', meta?: JsonValue, output?: string | null): SessionActivity {
  return { kind: 'tool', tool, arguments: args, status, ...(meta === undefined ? {} : { meta }), ...(typeof output === 'string' ? { output } : {}) }
}

/**
 * 卡片对应的、模型看到的工具名。内置可视化借 MCP App 卡片显示，模型调的却是内置工具 `show_widget`，不是哪个 MCP 服务器的工具：
 * 按卡片的服务器拼成 `mcp__ftai_visualize__…`，来源等插件就会把它当成用户接入的 MCP 服务器。
 */
function mcpToolName(item: Extract<ChatItem, { type: 'mcpToolCall' }>): string {
  return isVisualizeMcpTool(item.server, item.tool) ? item.tool : `mcp__${item.server}__${item.tool}`
}

function itemActivity(item: ChatItem): SessionActivity | null {
  let activity = ofItem.get(item)
  if (activity === undefined) {
    activity = item.type === 'webSearch' ? { kind: 'search', queries: item.queries, results: item.results ?? [] }
      : item.type === 'toolCall' ? toolActivity(item.tool, item.arguments, item.status, item.meta, item.output)
        : item.type === 'dynamicToolCall' ? toolActivity(item.tool, item.arguments, item.status)
          : item.type === 'mcpToolCall' ? toolActivity(mcpToolName(item), item.arguments, item.status)
            : null
    ofItem.set(item, activity)
  }
  return activity
}

function activityOf(messages: readonly Message[]): SessionActivity[] {
  return messages.flatMap((message): SessionActivity[] => {
    if (message.role === 'user') return [userActivity(message)]
    return message.blocks?.flatMap(block => {
      const activity = block.type === 'tool' ? itemActivity(block.item) : null
      return activity ? [activity] : []
    }) ?? []
  })
}

/** 一个会话的用户消息与工具调用，从应用已有的消息算出，历史与实时同一来源；没有变化时返回同一个引用。 */
export function usePluginSessionActivity(sessionId: string): readonly SessionActivity[] {
  const { workspace } = useApplication()
  const select = useMemo(() => {
    let seen: readonly Message[] | undefined, result = EMPTY
    return (state: ReturnType<typeof workspace.messages.store.getState>) => {
      const messages = state.messages.get(sessionId)
      if (messages === seen) return result
      seen = messages
      const next = messages ? activityOf(messages) : EMPTY
      if (next.length !== result.length || next.some((activity, index) => activity !== result[index])) result = next
      return result
    }
  }, [workspace, sessionId])
  return useStore(workspace.messages.store, select)
}

function nodeTitle(nodes: readonly DataSourceCatalogNode[], id: string): string | null {
  for (const node of nodes) {
    if (node.id === id) return node.title
    const found = node.kind === 'category' ? nodeTitle(node.children, id) : null
    if (found) return found
  }
  return null
}

/** 来源的显示名。给了 `catalogsFor` 时按需加载这些数据源的目录，只对已安装的源加载；目录到之前条目标题为 null。 */
export function usePluginSourceLabels(catalogsFor: readonly string[] = []): SourceLabels {
  const { composer } = useApplication(), messages = useCoreMessages(), locale = messages.locale()
  const sources = useStore(composer.store, state => state.sources)
  const catalogs = useStore(composer.store, state => state.catalogs)
  const servers = useStore(composer.store, state => state.servers)
  const wanted = useStore(composer.store, useShallow(state =>
    catalogsFor.filter(id => !state.catalogs[id] && state.sources.some(source => source.id === id))))
  useEffect(() => { for (const id of wanted) void composer.ensureDataCatalog(id) }, [composer, wanted])
  return useMemo(() => ({
    dataSource(id) {
      const source = sources.find(entry => entry.id === id)
      return source ? resolveDataSourceDisplay(source.locales, source.id, locale).name : id
    },
    dataNode(sourceId, nodeId) {
      const catalog = catalogs[sourceId]
      return catalog ? nodeTitle(catalog.roots, nodeId) : null
    },
    mcpServer(name) {
      return servers.find(server => server.name === name)?.serverInfo?.title?.trim() || name
    },
  }), [sources, catalogs, servers, locale])
}

/** 对话是否属于项目。不属于项目的对话跑在应用的默认目录里，目录不是用户选的。 */
export function usePluginSessionInProject(sessionId: string) {
  const { workspace } = useApplication()
  return useStore(workspace.store, state => !!state.sessions.get(sessionId)?.projectId)
}

/** 打开文件选择，选中的文件进这个对话的输入框，与输入框的「添加附件」相同。已归档的、外部应用声明不列出的对话没有输入框，返回 null。 */
export function usePluginAttachFiles(sessionId: string): (() => void) | null {
  const { workspace, composer, foundation } = useApplication(), { t } = useCoreMessages()
  const sendable = useStore(workspace.store, state => {
    const session = state.sessions.get(sessionId)
    return !!session && !session.archived && !appOnly(session)
  })
  if (!sendable) return null
  return () => {
    const notify = (notice: string) => foundation.notices.showNotice('error', notice, { page: true })
    void composer.chooseAttachments(sessionId).then(notice => { if (notice) notify(notice) }, () => notify(t('chat.attachments.addFailed')))
  }
}

/** 打开来源里的文件：提到的文件在右栏打开；目录和附件在文件管理器里显示，附件与消息气泡里点击的行为相同。 */
export function usePluginOpenSessionFile() {
  const app = useApplication(), shell = useShell()
  return useCallback(async (sessionId: string, file: SessionFile): Promise<boolean> => {
    if (file.attachment) return app.content.revealAttachment(file.attachment)
    if (file.directory) return app.content.revealFile(file.path)
    return shell.panels.openFile(file.path, sessionId, true)
  }, [app, shell])
}
