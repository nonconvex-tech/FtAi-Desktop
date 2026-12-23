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
import type {
  ChatReference,
  ChatSkill,
  SessionDraft,
  Skill,
  PermissionMode,
  ChatReasoningEffort,
} from '@/types'
import type { QueuedMessagePayload } from '@/lib/message-queue'
import { mergeChatAttachments } from '@/lib/chat-attachment'
import {
  parseSkillEditorTokens,
  serializeSkillEditorToken,
  stripSkillEditorTokens,
} from '@/lib/markdown-links'
import { inlineSkillGestures } from '@/lib/skill-gestures'
import { cloneChatReferences, withReferenceComment } from '@/lib/chat-reference'
import {
  createReviewComment,
  reviewCommentsConflict,
  type ReviewCommentDraft,
} from '@/lib/review-comment'
import { modelPermission, resolveModelSelection } from '@/lib/model-selection'
import { skillDisplayName } from '@/lib/skill-presentation'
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

function isWhitespaceCode(code: number): boolean {
  if (code === 0x20 || (code >= 0x09 && code <= 0x0d)) return true
  if (code < 0x80) return false
  return (
    code === 0x00a0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  )
}

function hasNonWhitespace(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    if (!isWhitespaceCode(text.charCodeAt(index))) return true
  }
  return false
}

/** 轻量判断草稿是否存在去掉 Skill chip 后的非空白正文；常见纯文本路径零正则、零拷贝。 */
export function draftHasTextContent(draft: SessionDraft): boolean {
  const editorContent = draft.draft ?? ''
  if (!editorContent) return false
  if (!editorContent.includes('](skill://')) return hasNonWhitespace(editorContent)
  return stripSkillEditorTokens(editorContent).length > 0
}

/** 轻量判断草稿是否存在可提交内容（正文、附件、引用、审阅评论或 Skill）；零深拷贝，纯文本零正则。 */
export function draftHasPayload(draft: SessionDraft): boolean {
  if (
    (draft.draftAttachments && draft.draftAttachments.length > 0) ||
    (draft.draftReferences && draft.draftReferences.length > 0) ||
    (draft.draftReviewComments && draft.draftReviewComments.length > 0)
  )
    return true
  const editorContent = draft.draft ?? ''
  if (!editorContent) return false
  if (!editorContent.includes('](skill://')) return hasNonWhitespace(editorContent)
  const skills = draft.draftSkills ?? []
  if (
    skills.length > 0 &&
    parseSkillEditorTokens(editorContent).some((token) =>
      skills.some((candidate) => candidate.path === token.skillPath),
    )
  )
    return true
  return stripSkillEditorTokens(editorContent).length > 0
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
    annotationRequest: {
      sessionId: string
      referenceId: string
      quick: boolean
      token: number
    } | null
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
    annotationRequest: null,
  }))
  let contextRevision = 0
  let contextWrites = Promise.resolve()
  let disposed = false,
    connected = false,
    generation = 0,
    annotationToken = 0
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

  function update(
    id: string,
    patch: Parameters<ReactWorkspace['updateLocal']>[1],
  ) {
    return !disposed && workspace.updateLocal(id, patch)
  }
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
  function toSkill(skill: Skill): ChatSkill {
    return {
      id: skill.path!,
      name: skill.configName || skill.name,
      displayName: skillDisplayName(skill, t),
      path: skill.path!,
      scope: skill.scope,
      pluginId: skill.pluginId,
    }
  }
  function setText(
    id: string,
    value: string,
    skills = workspace.drafts.get(id).draftSkills ?? [],
  ) {
    const tokens = parseSkillEditorTokens(value)
    const paths = new Set(tokens.map((token) => token.skillPath))
    const kept = skills.filter((skill) => paths.has(skill.path))
    const known = new Set(kept.map((skill) => skill.path))
    // 粘贴或拖拽带入的 skill:// token：从当前会话已启用的 Skill 目录补齐结构化项，发送时可正常触发。
    const available = store.getState().skills.get(id)?.items ?? []
    for (const token of tokens) {
      if (known.has(token.skillPath)) continue
      const matched = available.find((item) => item.enabled && item.path === token.skillPath)
      if (matched) {
        kept.push(toSkill(matched))
        known.add(token.skillPath)
      }
    }
    return update(id, {
      draft: value,
      draftSkills: kept,
    })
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
  function hasPayload(id: string): boolean {
    const session = workspace.getSession(id),
      state = workspace.store.getState()
    if (disposed || !state.ready || !session) return false
    return draftHasPayload(workspace.drafts.get(id))
  }
  function hasTextContent(id: string): boolean {
    const session = workspace.getSession(id),
      state = workspace.store.getState()
    if (disposed || !state.ready || !session) return false
    return draftHasTextContent(workspace.drafts.get(id))
  }
  function capture(id: string, message?: { content: string }): ComposerSnapshot | null {
    const session = workspace.getSession(id),
      state = workspace.store.getState()
    if (disposed || !state.ready || !session) return null
    const draft = workspace.drafts.get(id)
    const editorContent = message?.content ?? draft.draft ?? '',
      skills = message ? [] : draft.draftSkills ?? []
    const payload: QueuedMessagePayload = {
      editorContent,
      // 按原位把行内 Skill chip 替换成 `/<name>` 手势，发给宿主和展示在气泡里保持同一位置。
      content: inlineSkillGestures(editorContent, skills),
      attachments: message ? [] : structuredClone(draft.draftAttachments ?? []),
      references: message ? [] : cloneChatReferences(draft.draftReferences ?? []),
      reviewComments: message ? [] : structuredClone(draft.draftReviewComments ?? []),
      // 每次 token 出现均对应一次注入，按正文顺序保留重复 Skill。
      skills: parseSkillEditorTokens(editorContent).flatMap((token) => {
        const skill = skills.find(
          (candidate) => candidate.path === token.skillPath,
        )
        return skill ? [{ ...skill }] : []
      }),
    }
    if (
      !payload.content.trim() &&
      !payload.attachments.length &&
      !payload.references.length &&
      !payload.reviewComments.length &&
      !payload.skills.length
    )
      return null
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
      skillTokens.delete(id); migrated.delete(id)
      if (!disposed) store.setState(state => { const skills = new Map(state.skills); skills.delete(id); return { skills, ...(state.annotationRequest?.sessionId === id ? { annotationRequest: null } : {}) } })
    },
    refresh,
    startupFailures,
    remindMcpFailure,
    ignoreStartupFailures() {
      if (disposed || !store.getState().mcpWarningsReady) return Promise.resolve()
      return persistIgnored(new Set([...store.getState().ignoredMcpFailures, ...startupFailures().map(server => mcpKey(server.name, server.pack))]))
    },
    ensureConnected,
    setText,
    hasPayload,
    hasTextContent,
    capture,
    addPaths,
    toSkill,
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
    addReference(id: string, reference: ChatReference) {
      const session = workspace.getSession(id)
      return (
        session &&
        update(id, {
          draftReferences: [...(workspace.drafts.get(session.id).draftReferences ?? []), reference],
        })
      )
    },
    removeReferences(id: string, referenceIds: readonly string[]) {
      const session = workspace.getSession(id)
      return (
        session &&
        update(id, {
          draftReferences: (workspace.drafts.get(session.id).draftReferences ?? []).filter(
            (item) => !referenceIds.includes(item.id),
          ),
        })
      )
    },
    commentReference(id: string, referenceId: string, value: string) {
      const session = workspace.getSession(id)
      return (
        session &&
        update(id, {
          draftReferences: (workspace.drafts.get(session.id).draftReferences ?? []).map((item) =>
            item.id === referenceId ? withReferenceComment(item, value) : item,
          ),
        })
      )
    },
    editAnnotation(sessionId: string, referenceId: string, quick = false) {
      if (
        !disposed &&
        !!workspace.getSession(sessionId) &&
        workspace.drafts.get(sessionId).draftReferences?.some((item) => item.id === referenceId)
      )
        store.setState({
          annotationRequest: {
            sessionId,
            referenceId,
            quick,
            token: ++annotationToken,
          },
        })
    },
    expandAnnotation() {
      const request = store.getState().annotationRequest
      if (!disposed && request?.quick)
        store.setState({ annotationRequest: { ...request, quick: false } })
    },
    closeAnnotation() {
      if (!disposed) store.setState({ annotationRequest: null })
    },
    addReviewComment(id: string, draft: ReviewCommentDraft) {
      const session = workspace.getSession(id),
        comment = createReviewComment(draft)
      if (
        !session ||
        !comment ||
        (workspace.drafts.get(session.id).draftReviewComments ?? []).some((item) =>
          reviewCommentsConflict(item, comment),
        )
      )
        return null
      return update(id, {
        draftReviewComments: [...(workspace.drafts.get(session.id).draftReviewComments ?? []), comment],
      })
        ? comment
        : null
    },
    editReviewComment(id: string, commentId: string, value: string) {
      const session = workspace.getSession(id)
      return (
        session &&
        value.trim() &&
        update(id, {
          draftReviewComments: (workspace.drafts.get(session.id).draftReviewComments ?? []).map(
            (item) =>
              item.id === commentId ? { ...item, comment: value } : item,
          ),
        })
      )
    },
    removeReviewComment(id: string, commentId: string) {
      const session = workspace.getSession(id)
      return (
        session &&
        update(id, {
          draftReviewComments: (workspace.drafts.get(session.id).draftReviewComments ?? []).filter(
            (item) => item.id !== commentId,
          ),
        })
      )
    },
    addSkill(id: string, source: Skill, start: number, end: number) {
      const session = workspace.getSession(id)
      if (!session || !source.enabled || !source.path) return null
      const skill = toSkill(source),
        replacement = `${serializeSkillEditorToken(skill.displayName, skill.path)} `,
        text = workspace.drafts.get(session.id).draft ?? ''
      setText(id, text.slice(0, start) + replacement + text.slice(end), [
        ...(workspace.drafts.get(session.id).draftSkills ?? []),
        skill,
      ])
      return start + replacement.length
    },
    restoreHistory(id: string, entry: string, available: readonly Skill[]) {
      const skills: ChatSkill[] = [],
        missing = new Set<string>()
      for (const token of parseSkillEditorTokens(entry)) {
        if (skills.some((skill) => skill.path === token.skillPath)) continue
        const source = available.find(
          (skill) => skill.path === token.skillPath && skill.enabled,
        )
        if (source) skills.push(toSkill(source))
        else missing.add(token.skillPath)
      }
      const value = missing.size
        ? stripSkillEditorTokens(entry, missing)
        : entry
      setText(id, value, skills)
      return value.length
    },
    setGoal(id: string, active: boolean) {
      return update(id, { draftGoal: active || undefined })
    },
    /** 普通路径在调用运行前清正文；Review 评论等到 turn 接受后按 ID 清理。队列只在交接成功后调用。 */
    clearTransferred(snapshot: ComposerSnapshot, queued: boolean) {
      const session = workspace.getSession(snapshot.sessionId)
      if (!session) return false
      const removed = new Set(
        snapshot.payload.reviewComments.map((item) => item.id),
      )
      const history = snapshot.payload.editorContent.trim()
      const remaining = <T>(current: T[], transferred: T[]) => current.filter(item => !transferred.some(previous => JSON.stringify(previous) === JSON.stringify(item)))
      return update(snapshot.sessionId, {
        // 异步交接期间允许继续编辑/切会话，只清理仍与提交快照相同的字段。
        ...(workspace.drafts.get(session.id).draft === snapshot.payload.editorContent ? { draft: '' } : {}),
        draftAttachments: remaining(workspace.drafts.get(session.id).draftAttachments ?? [], snapshot.payload.attachments),
        draftReferences: remaining(workspace.drafts.get(session.id).draftReferences ?? [], snapshot.payload.references),
        ...(workspace.drafts.get(session.id).draft === snapshot.payload.editorContent ? { draftSkills: [] } : {}),
        ...(queued
          ? {
              draftReviewComments: (workspace.drafts.get(session.id).draftReviewComments ?? []).filter(
                (item) => !removed.has(item.id),
              ),
            }
          : {}),
        ...(history
          ? {
              promptHistory: [history, ...(workspace.drafts.get(session.id).promptHistory ?? [])].slice(
                0,
                50,
              ),
            }
          : {}),
      })
    },
    /**
     * 发出去的内容没写进宿主的对话（远程会话的设备没连上、被插件拦下）：放回输入框，由用户决定何时再发。用户这期间已经接着
     * 写了就不覆盖，免得丢掉新写的内容；返回有没有放回去。
     */
    returnTransferred(snapshot: ComposerSnapshot) {
      const session = workspace.getSession(snapshot.sessionId)
      if (!session || (workspace.drafts.get(session.id).draft ?? '') !== '') return false
      // 首发的评论到宿主收下才清，这时还在草稿里；排队与插话的已经清掉，要放回来
      const comments = workspace.drafts.get(session.id).draftReviewComments ?? []
      return update(snapshot.sessionId, {
        draftReviewComments: [...comments, ...structuredClone(snapshot.payload.reviewComments.filter((item) => !comments.some((other) => other.id === item.id)))],
        draft: snapshot.payload.editorContent,
        draftSkills: snapshot.payload.skills.map((skill) => ({ ...skill })),
        draftAttachments: [...(workspace.drafts.get(session.id).draftAttachments ?? []), ...structuredClone(snapshot.payload.attachments)],
        draftReferences: [...(workspace.drafts.get(session.id).draftReferences ?? []), ...cloneChatReferences(snapshot.payload.references)],
      })
    },
    acceptGoal(snapshot: ComposerSnapshot) {
      const session = workspace.getSession(snapshot.sessionId)
      if (!session) return false
      return update(snapshot.sessionId, {
        draftGoal: undefined,
        ...(workspace.drafts.get(session.id).draft === snapshot.payload.editorContent
          ? { draft: '', draftSkills: [] }
          : {}),
        promptHistory: [
          snapshot.payload.content.trim(),
          ...(workspace.drafts.get(session.id).promptHistory ?? []),
        ].slice(0, 50),
      })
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
