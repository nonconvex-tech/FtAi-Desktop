import { createStore } from 'zustand/vanilla'
import type { ChatService } from '@/services/chat.service'
import type { AttachmentService } from '@/services/attachment.service'
import type { pluginService, PackEntry } from '@/services/plugin.service'
import type { mcpService, McpServerEntry } from '@/services/mcp.service'
import type { workspaceFilesService } from '@/services/workspace-files.service'
import type {
  listDataSources,
  getDataSourceEnablement,
  getDataSourceCatalog,
  onDataSourcesChanged,
  DataSourceSummary,
  DataSourceEnablement,
  DataSourceCatalog,
} from '@/services/data-sources.service'
import type { ProviderService } from '@/services/provider.service'
import type { PersistenceService } from '@/types/persistence'
import type { Skill, PermissionMode, ChatReasoningEffort } from '@/types'
import type { QueuedMessagePayload } from '@/lib/message-queue'
import { mergeChatAttachments } from '@/lib/chat-attachment'
import {
  parseSkillEditorTokens,
  serializeSkillEditorToken,
  stripSkillEditorTokens,
} from '@/lib/markdown-links'
import {
  hasInput,
  hasText,
  toPayload,
  withPrompt,
  withReturned,
  withoutComments,
  withoutSent,
  type InputDraft,
} from '@/lib/input-draft'
import { modelPermission, resolveModelSelection } from '@/lib/model-selection'
import { createInputActions } from './input-actions'
import {
  WORKSPACE_MENTION_LIMIT,
  workspaceMentionQuery,
  type WorkspaceMention,
} from '@/lib/workspace-mentions'
import { logger } from '@/lib/logger'
import { modelsOn, type ReactWorkspace } from './workspace'

export interface ComposerServices {
  attachments: Pick<
    AttachmentService,
    | 'chooseFiles'
    | 'inspectPaths'
    | 'readClipboardFiles'
    | 'saveImageDataUrlToTemp'
  >
  pathForFile: (file: File) => string | undefined
  chat: Pick<ChatService, 'listSkills'>
  packs: Pick<typeof pluginService, 'list' | 'onChanged'>
  mcp: Pick<typeof mcpService, 'list' | 'onEvent' | 'reload'>
  files: Pick<
    typeof workspaceFilesService,
    'listDir' | 'search' | 'cancelSearch'
  >
  data: {
    list: typeof listDataSources
    enablement: typeof getDataSourceEnablement
    catalog: typeof getDataSourceCatalog
    /** 本机的源有变化（含宿主后台的预装与自动更新）时重读。 */
    onChanged: typeof onDataSourcesChanged
  }
  provider: Pick<ProviderService, 'refreshManagedModels'>
}
export interface ComposerSnapshot {
  sessionId: string
  payload: QueuedMessagePayload
  config: {
    delegated?: boolean
    providerName: string
    model: string
    reasoningEffort: ChatReasoningEffort
    permissionMode: PermissionMode
  }
}
interface SkillState {
  cwd: string
  items: Skill[]
  loading: boolean
  failed: boolean
}

/** 应用拥有目录订阅和草稿操作；界面卸载只撤销自己的搜索，不能清掉其他会话草稿。 */
export function createComposer(
  workspace: ReactWorkspace,
  services: ComposerServices,
  persistence: PersistenceService,
  t: (key: string, params?: Record<string, unknown>) => string,
  submit?: (id: string, message?: { content: string }) => Promise<boolean>,
  attachmentsSupported: (session: { device?: string } | null | undefined) => boolean = () => true,
) {
  const store = createStore<{
    packs: PackEntry[]
    ignoredMcpFailures: ReadonlySet<string>
    mcpWarningsReady: boolean
    servers: McpServerEntry[]
    sources: DataSourceSummary[]
    enablement: Record<string, DataSourceEnablement>
    catalogs: Record<string, DataSourceCatalog>
    loading: boolean
    failed: boolean
    catalogErrors: { packs?: unknown; servers?: unknown; sources?: unknown; enablement?: unknown }
    skills: ReadonlyMap<string, SkillState>
    showContextUsage: boolean
  }>(() => ({
    packs: [],
    servers: [],
    ignoredMcpFailures: new Set(),
    mcpWarningsReady: false,
    sources: [],
    enablement: {},
    catalogs: {},
    loading: false,
    failed: false,
    catalogErrors: {},
    skills: new Map(),
    showContextUsage: false,
  }))
  let contextRevision = 0
  let contextWrites = Promise.resolve()
  let disposed = false,
    connected = false,
    generation = 0
  let catalogLoad: Promise<void> | undefined,
    refreshAgain = false
  const stops: (() => void)[] = [],
    skillTokens = new Map<string, object>(),
    catalogLoads = new Map<string, Promise<void>>(),
    migrated = new Set<string>()
  const pathLookups = new Set<() => void>()

  const MCP_IGNORED_KEY = 'mcp:ignored-startup-failures'
  const mcpKey = (name: string, pack?: string) => pack === undefined ? name : `${pack}:${name}`
  let mcpLoaded = false, ignoredWrites = Promise.resolve()
  const remindedBeforeHydration = new Set<string>()
  function persistIgnored(next: ReadonlySet<string>) {
    store.setState({ ignoredMcpFailures: next })
    // 先接受的偏好写入按序落盘；应用卸载不丢已接受的最后一次忽略。
    const values = [...next]
    ignoredWrites = ignoredWrites.then(() => persistence.set(MCP_IGNORED_KEY, values)).catch(error => {
      logger.warn('[react:composer] MCP failure preference unavailable', error)
    })
    return ignoredWrites
  }
  function reconcileIgnored() {
    const state = store.getState()
    if (!mcpLoaded || !state.mcpWarningsReady) return
    const failed = new Set(state.servers.filter(server => server.provider === undefined && server.state === 'failed').map(server => mcpKey(server.name, server.pack)))
    const next = new Set([...state.ignoredMcpFailures].filter(key => failed.has(key)))
    if (next.size !== state.ignoredMcpFailures.size) void persistIgnored(next)
  }
  function startupFailures() {
    const state = store.getState()
    return state.mcpWarningsReady ? state.servers.filter(server => server.provider === undefined && server.state === 'failed' && !state.ignoredMcpFailures.has(mcpKey(server.name, server.pack))) : []
  }
  function remindMcpFailure(name: string, pack?: string) {
    const key = mcpKey(name, pack), state = store.getState()
    if (!state.mcpWarningsReady) remindedBeforeHydration.add(key)
    if (state.ignoredMcpFailures.has(key)) { const next = new Set(state.ignoredMcpFailures); next.delete(key); void persistIgnored(next) }
  }

  /** 按会话记着翻历史翻到第几条、翻之前写的是什么：切走对话再回来，还能按 ↓ 找回原稿。 */
  const recalls = new Map<string, { index: number; draft: InputDraft }>()
  /** 正文变了（打字、发走、接回）就不再是翻出来的那条历史。 */
  function update(
    id: string,
    patch: Parameters<ReactWorkspace['updateLocal']>[1],
  ) {
    if (disposed) return false
    if ('draft' in patch && patch.draft !== workspace.drafts.get(id).draft) recalls.delete(id)
    return workspace.updateLocal(id, patch)
  }
  const input = createInputActions({
    read: (id) => (!disposed && workspace.getSession(id) ? workspace.drafts.get(id) : null),
    write: update,
    subscribe: workspace.drafts.store.subscribe,
    skills: (id) => store.getState().skills.get(id)?.items ?? [],
  }, t)
  async function refresh() {
    if (disposed) return
    if (catalogLoad) {
      refreshAgain = true
      await catalogLoad
      // 管理操作等待正在读取的旧列表后，还要等合并后的刷新真正交付，不能提前宣称已同步。
      return catalogLoad
    }
    const current = ++generation
    store.setState({ loading: true, failed: false })
    catalogLoad = (async () => {
      try {
        const [packs, servers, sources, enablement] = await Promise.allSettled([
          services.packs.list(),
          services.mcp.list(),
          services.data.list(),
          services.data.enablement(),
        ])
        if (!disposed && current === generation) {
          // 各目录独立失败：数据源离线时仍能选择已读到的 Skill/能力包和查看 MCP 状态。
          if (sources.status === 'fulfilled') catalogLoads.clear()
          if (servers.status === 'fulfilled') mcpLoaded = true
          store.setState({
            catalogErrors: {
              ...(packs.status === 'rejected' ? { packs: packs.reason } : {}),
              ...(servers.status === 'rejected' ? { servers: servers.reason } : {}),
              ...(sources.status === 'rejected' ? { sources: sources.reason } : {}),
              ...(enablement.status === 'rejected' ? { enablement: enablement.reason } : {}),
            },
            ...(packs.status === 'fulfilled' ? { packs: packs.value } : {}),
            ...(servers.status === 'fulfilled'
              ? { servers: servers.value }
              : {}),
            ...(sources.status === 'fulfilled'
              ? { sources: sources.value, catalogs: {} }
              : {}),
            ...(enablement.status === 'fulfilled'
              ? { enablement: enablement.value }
              : {}),
            failed: [packs, servers, sources, enablement].some(
              (result) => result.status === 'rejected',
            ),
          })
          reconcileIgnored()
          for (const result of [packs, servers, sources, enablement])
            if (result.status === 'rejected')
              logger.warn('[react:composer] catalog unavailable', result.reason)
        }
      } catch (error) {
        if (!disposed && current === generation) {
          store.setState({ failed: true })
          logger.warn('[react:composer] catalog failed', error)
        }
      } finally {
        catalogLoad = undefined
        if (!disposed) {
          store.setState({ loading: false })
          if (refreshAgain) {
            refreshAgain = false
            void refresh()
          }
        }
      }
    })()
    return catalogLoad
  }
  function ensureConnected() {
    if (connected || disposed) return
    connected = true
    stops.push(
      services.packs.onChanged(() => {
        void refresh()
      }),
      services.mcp.onEvent(() => {
        void refresh()
      }),
      services.data.onChanged(() => {
        void refresh()
      }),
    )
    // 忽略记录先水合再显示提示；同名的插件服务器不参与，避免污染用户/能力包的记录。
    void persistence.get<unknown>(MCP_IGNORED_KEY, []).catch(error => {
      logger.warn('[react:composer] MCP failure preference unavailable', error)
      return []
    }).then(value => {
      if (disposed) return
      const saved = Array.isArray(value) ? value.filter((key): key is string => typeof key === 'string' && !remindedBeforeHydration.has(key)) : []
      store.setState({ ignoredMcpFailures: new Set([...saved, ...store.getState().ignoredMcpFailures]), mcpWarningsReady: true })
      reconcileIgnored()
    })
    const revision = contextRevision
    void persistence
      .get('composer:show-context-usage', false)
      .then((showContextUsage) => {
        if (!disposed && revision === contextRevision)
          store.setState({ showContextUsage: showContextUsage === true })
      })
      .catch((error) =>
        logger.warn('[react:composer] context preference unavailable', error),
      )
    void refresh()
  }
  function attachmentNotice(
    result: { directoryCount: number; unavailableCount: number },
    duplicateCount: number,
  ) {
    if (result.directoryCount)
      return t('chat.attachments.directoriesSkipped', {
        count: result.directoryCount,
      })
    if (result.unavailableCount)
      return t('chat.attachments.unavailableSkipped', {
        count: result.unavailableCount,
      })
    return duplicateCount
      ? t('chat.attachments.duplicatesSkipped', { count: duplicateCount })
      : null
  }
  // 旧版远程被控端未放开 `session.importRemoteAttachment` 时拒绝收集附件；本机与新版远控会话均放行。
  async function addPaths(id: string, paths: readonly string[]) {
    const target = workspace.getSession(id)
    if (disposed || !target || !attachmentsSupported(target) || !paths.length) return null
    const result = await services.attachments.inspectPaths(paths)
    const session = workspace.getSession(id)
    if (disposed || !session) return null
    const merged = mergeChatAttachments(
      workspace.drafts.get(session.id).draftAttachments ?? [],
      result.attachments,
    )
    update(id, { draftAttachments: merged.attachments })
    return attachmentNotice(result, merged.duplicateCount)
  }
  function remember({ sessionId, payload }: ComposerSnapshot) {
    return update(sessionId, {
      promptHistory: withPrompt(workspace.drafts.get(sessionId).promptHistory, payload.editorContent),
    })
  }
  /** 可以拿去发送的草稿；本机状态还没读回来时没有。 */
  function readyDraft(id: string) {
    return workspace.store.getState().ready ? input.draft(id) : null
  }
  function capture(id: string, message?: { content: string }): ComposerSnapshot | null {
    const session = workspace.getSession(id),
      state = workspace.store.getState(),
      draft = readyDraft(id)
    if (!session || !draft) return null
    const payload = toPayload(message ? { draft: message.content } : draft)
    if (!payload) return null
    const scope = modelsOn(state, session.device, id)
    const selection = resolveModelSelection(
      scope.models.providers,
      {
        providerName: session.selectedProviderName,
        model: session.selectedModel,
      },
      scope.selection,
    )
    return {
      sessionId: id,
      payload,
      config: {
        ...selection,
        // 由调用方提供独立正文的是代发，只有直接提交当前输入框才是用户手动发送。
        ...(message ? { delegated: true } : {}),
        reasoningEffort: session.reasoningEffort ?? state.defaultEffort,
        permissionMode: modelPermission(scope.models.providers.find(item => item.name === selection.providerName), session.permissionMode),
      },
    }
  }
  return {
    ...input,
    store,
    setShowContextUsage(enabled: boolean) {
      if (disposed) return Promise.resolve()
      contextRevision++
      store.setState({ showContextUsage: enabled })
      // 与输入框共用同一偏好；快速切换按操作顺序落盘，加载中的旧值不能覆盖用户选择。
      const request = contextWrites.then(async () => { if (!disposed) await persistence.set('composer:show-context-usage', enabled) })
      contextWrites = request.catch(() => {})
      return request
    },
    releaseSession(id: string) {
      skillTokens.delete(id); migrated.delete(id); recalls.delete(id)
      if (input.annotation.getState().request?.sessionId === id) input.closeAnnotation()
      if (!disposed) store.setState(state => { const skills = new Map(state.skills); skills.delete(id); return { skills } })
    },
    refresh,
    startupFailures,
    remindMcpFailure,
    ignoreStartupFailures() {
      if (disposed || !store.getState().mcpWarningsReady) return Promise.resolve()
      return persistIgnored(new Set([...store.getState().ignoredMcpFailures, ...startupFailures().map(server => mcpKey(server.name, server.pack))]))
    },
    ensureConnected,
    hasPayload: (id: string) => hasInput(readyDraft(id) ?? {}),
    hasTextContent: (id: string) => hasText(readyDraft(id) ?? {}),
    capture,
    addPaths,
    /** 按钮、快捷键和 App 代发都交给应用拥有的同一发送编排。 */
    requestSubmit(id: string, message?: { content: string }) {
      return submit?.(id, message) ?? false
    },
    activate(id: string) {
      ensureConnected()
      const session = workspace.getSession(id)
      if (!session || migrated.has(id) || disposed) return
      migrated.add(id)
      const paths = new Set(
        parseSkillEditorTokens(workspace.drafts.get(session.id).draft ?? '').map(
          (token) => token.skillPath,
        ),
      )
      const prefix = (workspace.drafts.get(session.id).draftSkills ?? [])
        .filter((skill) => !paths.has(skill.path))
        .map((skill) =>
          serializeSkillEditorToken(
            skill.displayName || skill.name,
            skill.path,
          ),
        )
        .join(' ')
      if (prefix) update(id, { draft: `${prefix} ${workspace.drafts.get(session.id).draft ?? ''}` })
    },
    async loadSkills(id: string, cwd: string) {
      if (disposed) return
      const token = {}
      skillTokens.set(id, token)
      const previous = store.getState().skills.get(id)
      store.setState({
        skills: new Map(store.getState().skills).set(id, {
          cwd,
          items: previous?.cwd === cwd ? previous.items : [],
          loading: true,
          failed: false,
        }),
      })
      try {
        const items = await services.chat.listSkills(cwd)
        if (
          !disposed &&
          skillTokens.get(id) === token &&
          workspace.getSession(id)
        )
          store.setState({
            skills: new Map(store.getState().skills).set(id, {
              cwd,
              items,
              loading: false,
              failed: false,
            }),
          })
      } catch (error) {
        if (!disposed && skillTokens.get(id) === token) {
          store.setState({
            skills: new Map(store.getState().skills).set(id, {
              cwd,
              items: [],
              loading: false,
              failed: true,
            }),
          })
          logger.warn('[react:composer] skills failed', {
            sessionId: id,
            cwd,
            error,
          })
        }
      }
    },
    async ensureDataCatalog(sourceId: string) {
      if (disposed || store.getState().catalogs[sourceId]) return
      const pending = catalogLoads.get(sourceId)
      if (pending) return pending
      const version = generation
      const request = services.data
        .catalog(sourceId)
        .then(({ catalog }) => {
          if (!disposed && version === generation)
            store.setState({
              catalogs: { ...store.getState().catalogs, [sourceId]: catalog },
            })
        })
        .catch((error) => {
          if (!disposed)
            logger.warn('[react:composer] data catalog failed', {
              sourceId,
              error,
            })
        })
        .finally(() => {
          if (catalogLoads.get(sourceId) === request)
            catalogLoads.delete(sourceId)
        })
      catalogLoads.set(sourceId, request)
      return request
    },
    async chooseAttachments(id: string) {
      const paths = await services.attachments.chooseFiles()
      return disposed ? null : addPaths(id, paths)
    },
    async addImage(
      id: string,
      source:
        | { kind: 'path'; path: string }
        | { kind: 'dataUrl'; dataUrl: string },
    ) {
      const path =
        source.kind === 'path'
          ? source.path
          : await services.attachments.saveImageDataUrlToTemp(source.dataUrl)
      return disposed ? null : addPaths(id, [path])
    },
    pathsForFiles(files: FileList | readonly File[] | null): string[] {
      return Array.from(files ?? []).flatMap((file) => {
        try {
          const path = services.pathForFile(file)
          return path ? [path] : []
        } catch {
          return []
        }
      })
    },
    async clipboardAttachments(
      id: string,
      files: FileList | readonly File[] | null,
    ) {
      if (!attachmentsSupported(workspace.getSession(id))) return { handled: false, notice: null }
      const paths = this.pathsForFiles(files)
      if (!paths.length)
        paths.push(...(await services.attachments.readClipboardFiles()))
      return {
        handled: paths.length > 0,
        notice: disposed ? null : await addPaths(id, paths),
      }
    },
    removeAttachment(id: string, attachmentId: string) {
      const session = workspace.getSession(id)
      return (
        session &&
        update(id, {
          draftAttachments: (workspace.drafts.get(session.id).draftAttachments ?? []).filter(
            (item) => item.id !== attachmentId,
          ),
        })
      )
    },
    /**
     * 按 ↑↓ 翻输入历史，返回光标该在的位置；没有可翻的时为 null。
     * 往上第一次翻时记下原稿，往下翻过最近一条就还原它。历史里已经不能用的 Skill 去掉芯片。
     */
    recall(id: string, direction: 'up' | 'down') {
      const draft = input.draft(id),
        history = workspace.drafts.get(id).promptHistory ?? [],
        current = recalls.get(id)
      if (!draft || (direction === 'up' ? !history.length : !current)) return null
      const index = direction === 'up' ? Math.min((current?.index ?? -1) + 1, history.length - 1) : current!.index - 1,
        origin = current?.draft ?? { draft: draft.draft, draftSkills: draft.draftSkills }
      if (index < 0) {
        input.setText(id, origin.draft ?? '', origin.draftSkills)
        recalls.delete(id)
      } else {
        const usable = new Set((store.getState().skills.get(id)?.items ?? []).flatMap((skill) => skill.enabled && skill.path ? [skill.path] : [])),
          gone = new Set(parseSkillEditorTokens(history[index]!).map((token) => token.skillPath).filter((path) => !usable.has(path)))
        input.setText(id, gone.size ? stripSkillEditorTokens(history[index]!, gone) : history[index]!, [])
        recalls.set(id, { index, draft: origin })
      }
      return (workspace.drafts.get(id).draft ?? '').length
    },
    setGoal(id: string, active: boolean) {
      return update(id, { draftGoal: active || undefined })
    },
    /** 发过的正文记进这个会话的输入历史。 */
    remember,
    /** 普通路径在调用运行前清正文；Review 评论等到 turn 接受后按 ID 清理。队列只在交接成功后调用。 */
    clearTransferred(snapshot: ComposerSnapshot, queued: boolean) {
      const { sessionId, payload } = snapshot,
        draft = input.draft(sessionId)
      if (!draft) return false
      update(sessionId, {
        ...withoutSent(draft, payload),
        ...(queued ? withoutComments(draft, payload.reviewComments.map((item) => item.id)) : {}),
      })
      return remember(snapshot)
    },
    /** 没发成的、从队列撤回的内容接回输入框，不覆盖用户这期间新写的；会话不在了时返回 false。 */
    putBack(id: string, payload: QueuedMessagePayload) {
      const draft = input.draft(id)
      return !!draft && update(id, withReturned(draft, payload))
    },
    acceptGoal(snapshot: ComposerSnapshot) {
      const { sessionId, payload } = snapshot,
        draft = input.draft(sessionId)
      if (!draft) return false
      update(sessionId, {
        draftGoal: undefined,
        ...(draft.draft === payload.editorContent ? { draft: '', draftSkills: [] } : {}),
      })
      return remember(snapshot)
    },
    createPathLookup() {
      let current: { token: string; searching: boolean } | null = null
      function cancel() {
        const previous = current
        current = null
        pathLookups.delete(cancel)
        if (previous?.searching)
          void services.files
            .cancelSearch(previous.token)
            .catch((error) =>
              logger.warn('[react:composer] search cancel failed', error),
            )
      }
      return {
        cancel,
        async search(
          cwd: string,
          query: string,
        ): Promise<WorkspaceMention[] | null> {
          cancel()
          const lookup = {
            token: `mention-${crypto.randomUUID()}`,
            searching: false,
          }
          current = lookup
          pathLookups.add(cancel)
          const request = workspaceMentionQuery(query)
          if (disposed || !cwd || request.kind === 'invalid') return []
          try {
            let entries: WorkspaceMention[]
            if (request.kind === 'directory') {
              entries = (
                await services.files.listDir(cwd, request.path || undefined)
              )
                .filter((entry) => entry.name !== '.git')
                .map((entry) => ({
                  path: request.path
                    ? `${request.path}/${entry.name}`
                    : entry.name,
                  fullPath: entry.path,
                  isDir: entry.isDir,
                }))
                .sort(
                  (a, b) =>
                    Number(b.isDir) - Number(a.isDir) ||
                    a.path.localeCompare(b.path, undefined, {
                      sensitivity: 'base',
                    }),
                )
            } else {
              lookup.searching = true
              entries = await services.files.search(
                cwd,
                request.query,
                lookup.token,
              )
            }
            return disposed || current !== lookup
              ? null
              : entries.slice(0, WORKSPACE_MENTION_LIMIT)
          } finally {
            lookup.searching = false
            if (current === lookup) pathLookups.delete(cancel)
          }
        },
      }
    },
    /** 刷新模型目录；`device` 是会话所在的远程设备（本机为 undefined）。 */
    refreshModels(manual = false, device?: string) {
      return disposed
        ? Promise.resolve()
        : services.provider.refreshManagedModels(manual, device)
    },
    async reloadMcp() {
      if (!disposed) {
        await services.mcp.reload()
        await refresh()
      }
    },
    dispose() {
      if (disposed) return
      disposed = true
      generation++
      pathLookups.forEach((cancel) => cancel())
      stops
        .splice(0)
        .reverse()
        .forEach((stop) => stop())
      skillTokens.clear()
      catalogLoads.clear()
    },
  }
}
export type ReactComposer = ReturnType<typeof createComposer>
