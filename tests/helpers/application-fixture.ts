import type { vi } from 'vitest'
import type { AccountSnapshot } from '@/services/auth.service'
import type { ModelCatalogView } from '@/services/provider.service'
import type { ProjectCatalog } from '@/services/project.service'
import type { HostSession, SessionCatalog } from '@/services/session.service'
import type { GoalService } from '@/services/goal.service'
import type { SubAgentService } from '@/services/sub-agent.service'
import type { ChatInteractionRequest, ChatService } from '@/services/chat.service'
import type { ContentServices } from '@/stores/react/content'
import type { Message } from '@/types'
import type { BrowserCallFrame } from '@/services/browser-tool-bridge.service'
import type { ApplicationServices } from '@/stores/react/application'

export function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

export function hostSession(id: string, patch: Partial<HostSession> = {}): HostSession {
  return { id, title: id, cwd: undefined, projectId: null, updatedAt: 1, archived: false, pinned: false,
    model: null, permissionMode: null, webSearchEnabled: true, dataSourceSelections: [], contextUsage: null, app: null, ...patch }
}

export function createChannel<Args extends unknown[]>(spy: typeof vi.fn, name: string, trace: string[], initial?: Args) {
  const handlers = new Set<(...args: Args) => void>()
  const stale: ((...args: Args) => void)[] = []
  const stops: ReturnType<typeof vi.fn>[] = []
  return {
    handlers, stale, stops,
    subscribe: spy((handler: (...args: Args) => void) => {
      trace.push('+' + name)
      handlers.add(handler)
      stale.push(handler)
      if (initial) handler(...initial)
      const stop = spy(() => { trace.push('-' + name); handlers.delete(handler) })
      stops.push(stop)
      return stop
    }),
    emit: (...args: Args) => { for (const handler of handlers) handler(...args) },
  }
}

export function createApplicationFixture(spy: typeof vi.fn) {
  const trace: string[] = []
  const events = {
    interaction: createChannel<[ChatInteractionRequest]>(spy, 'interaction', trace),
    resolved: createChannel<[string]>(spy, 'resolved', trace),
    running: createChannel<[string]>(spy, 'running', trace),
    call: createChannel<[BrowserCallFrame]>(spy, 'call', trace),
    cancel: createChannel<[string]>(spy, 'cancel', trace),
    turnEnd: createChannel<[string, number, boolean]>(spy, 'turnEnd', trace),
    reset: createChannel<[]>(spy, 'reset', trace),
    theme: createChannel<[unknown]>(spy, 'theme', trace),
    notificationClick: createChannel<[{ sessionId?: string }]>(spy, 'notificationClick', trace),
    settings: createChannel<[]>(spy, 'settings', trace),
    newChat: createChannel<[]>(spy, 'newChat', trace),
    traySession: createChannel<[string]>(spy, 'traySession', trace),
    traySectionItem: createChannel<[{ sectionId: string; itemId: string }]>(spy, 'traySectionItem', trace),
    closeTab: createChannel<[]>(spy, 'closeTab', trace),
    folder: createChannel<[]>(spy, 'folder', trace),
    command: createChannel<[string]>(spy, 'command', trace),
    zoomIn: createChannel<[]>(spy, 'zoomIn', trace),
    zoomOut: createChannel<[]>(spy, 'zoomOut', trace),
    zoomReset: createChannel<[]>(spy, 'zoomReset', trace),
    models: createChannel<[ModelCatalogView]>(spy, 'models', trace, [{ providers: [], defaultSelection: { providerName: '', model: '' } }]),
    account: createChannel<[AccountSnapshot]>(spy, 'account', trace, [{ user: null, internal: false, signIn: null, modelsFailure: null }]),
    projects: createChannel<[ProjectCatalog]>(spy, 'projects', trace, [{ ready: true, projects: [] }]),
    sessions: createChannel<[SessionCatalog]>(spy, 'sessions', trace, [{ ready: true, sessions: [], sideChats: [] }]),
  }
  const services = {
    sessionOperations: {
      schedules: { catalog: spy<ApplicationServices['sessionOperations']['schedules']['catalog']>(async () => []), transfer: spy<ApplicationServices['sessionOperations']['schedules']['transfer']>(async () => {}) },
      worktree: { snapshotState: spy<ApplicationServices['sessionOperations']['worktree']['snapshotState']>(), snapshot: spy<ApplicationServices['sessionOperations']['worktree']['snapshot']>(), remove: spy<ApplicationServices['sessionOperations']['worktree']['remove']>(async () => {}) },
      releaseChromeGroup: spy(),
    },
    goal: { get: spy<GoalService['get']>(async () => null), watch: spy<GoalService['watch']>(() => () => {}), onChanged: spy<GoalService['onChanged']>(() => () => {}), create: spy<GoalService['create']>(async () => {}), edit: spy<GoalService['edit']>(async () => {}), pause: spy<GoalService['pause']>(async () => {}), resume: spy<GoalService['resume']>(async () => {}), clear: spy<GoalService['clear']>(async () => {}) },
    subAgent: { watchWork: spy<SubAgentService['watchWork']>(() => () => {}), manageWork: spy<SubAgentService['manageWork']>(), watchStatus: spy<SubAgentService['watchStatus']>(() => () => {}), watchSession: spy<SubAgentService['watchSession']>(() => () => {}) },
    sending: { worktree: {
      create: spy(), retryCopy: spy(), conversationCwdState: spy(), snapshotState: spy(), ensureConversationCwd: spy(), restore: spy(),
    } },
    browserRuntime: {
      execution: { run: spy(async () => ({ kind: 'tabs' as const, tabs: [] })), invoke: spy(async () => ({ ok: false as const, error: { code: 'ipc_unavailable', message: 'ipc_unavailable' } })) },
      guest: { getGuestConfig: spy(async () => ({ partition: 'persist:ftai-browser-react-test' })), setContextMenuLabels: spy(async () => true), setDialogLabels: spy(async () => true), onGuestEvent: spy(() => () => {}), clearNavigationHistory: spy(async () => {}) },
      agent: { detach: spy(async () => null) },
      chrome: { status: spy(async () => ({ ok: false as const, error: { code: 'unavailable', message: 'unavailable' } })), groupList: spy(async () => ({ ok: true as const, data: { tabs: [] } })), openTab: spy(async () => ({ ok: false as const, error: { code: 'unavailable', message: 'unavailable' } })), readTab: spy(async () => ({ ok: false as const, error: { code: 'unavailable', message: 'unavailable' } })), closeTab: spy(async () => ({ ok: false as const, error: { code: 'unavailable', message: 'unavailable' } })), act: spy(async () => ({ ok: true as const, data: null })), turnEnd: spy(async () => ({ ok: true as const, data: null })), onControlCancelled: spy(() => () => {}) },
      permission: spy(async () => ({ result: 'allowed' as const })), chromeEnabled: true,
    },
    mcpApps: { mcp: { readAppResource: spy(async () => ({ uri: 'ui://view', html: '', csp: { connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] } })), callAppTool: spy(async () => ({ content: [] })) }, download: spy(async () => false) },
    composer: {
      attachments: { chooseFiles: spy(async () => []), inspectPaths: spy(async () => ({ attachments: [], directoryCount: 0, unavailableCount: 0 })), readClipboardFiles: spy(async () => []), saveImageDataUrlToTemp: spy(async () => '/tmp/image.png') },
      pathForFile: spy(() => ''), chat: { listSkills: spy(async () => []) },
      packs: { list: spy(async () => []), onChanged: spy(() => () => {}) },
      mcp: { list: spy(async () => []), onEvent: spy(() => () => {}), reload: spy(async () => {}) },
      files: { listDir: spy(async () => []), search: spy(async () => []), cancelSearch: spy(async () => {}) },
      data: { list: spy(async () => []), enablement: spy(async () => ({})), catalog: spy(async () => ({ catalog: { roots: [] } })), onChanged: spy(() => () => {}) },
      provider: { refreshManagedModels: spy(async () => {}) },
    } satisfies ApplicationServices['composer'],
    stockCards: { quote: spy<ApplicationServices['stockCards']['quote']>(async () => null), series: spy<ApplicationServices['stockCards']['series']>(async () => null), chat: { saveStockCardSnapshot: spy<ApplicationServices['stockCards']['chat']['saveStockCardSnapshot']>(async () => {}) } },
    content: {
      files: { stat: spy<ContentServices['files']['stat']>(async () => ({ exists: false, isDirectory: false, isFile: false, sizeBytes: 0 })), read: spy<ContentServices['files']['read']>(async () => ({ exists: false, isDirectory: false, isFile: false, text: null, base64: null, mimeType: null, tooLarge: false, sizeBytes: 0 })) },
      links: { resolve: spy<ContentServices['links']['resolve']>(async (value: string) => ({ kind: 'url' as const, value })), open: spy<ContentServices['links']['open']>(async () => {}), reveal: spy<ContentServices['links']['reveal']>(async () => true) },
      changes: { contents: spy<ContentServices['changes']['contents']>(async () => null) },
      web: { targets: spy(async () => []), open: spy(async () => {}) },
      documents: { targets: spy(async () => []), open: spy(async () => {}) },
      chat: { readImageAttachment: spy(async () => ''), fileAttachmentPath: spy(async () => '') },
      schedules: { catalog: spy<ContentServices['schedules']['catalog']>(async () => []), onChanged: spy<ContentServices['schedules']['onChanged']>(() => () => {}) },
      attachments: { downloadImageDataUrl: spy(async () => ({ fileName: 'image.png', path: '/tmp/image.png' })), copyImage: spy(async () => {}) },
      report: { exportMarkdown: spy(async () => {}), exportHtml: spy(async () => {}), copyMarkdown: spy(async () => {}) },
      tables: { save: spy<ContentServices['tables']['save']>(async () => {}), copy: spy<ContentServices['tables']['copy']>(async () => {}) },
    },
    foundation: {
      persistence: {
        get: spy(async <T>(_key: string, fallback: T): Promise<T> => fallback),
        set: spy(async () => {}), remove: spy(async () => {}), keys: spy(async () => []),
      },
      appearance: {
        readTheme: spy(() => 'auto'), writeTheme: spy(), onThemeChanged: events.theme.subscribe,
        syncNativeTheme: spy(async () => {}), setZoom: spy(),
      },
      menu: {
        sync: spy(async () => {}), syncTray: spy(async () => {}), syncSettingsAccelerator: spy(async () => {}),
        onOpenSettings: events.settings.subscribe, onNewChat: events.newChat.subscribe, onOpenFolder: events.folder.subscribe,
        onTraySessionOpen: events.traySession.subscribe, onTraySectionItem: events.traySectionItem.subscribe, onCloseTabOrWindow: events.closeTab.subscribe,
        onRunCommand: events.command.subscribe, onZoomIn: events.zoomIn.subscribe, onZoomOut: events.zoomOut.subscribe, onZoomReset: events.zoomReset.subscribe,
      },
      notifications: {
        isSupported: spy(async () => false), isWindowFocused: spy(() => false), show: spy(async () => false),
        notifyTurnCompleted: spy(async () => false), notifyApprovalRequired: spy(async () => false), notifyAutomationCompleted: spy(async () => false),
        onClicked: events.notificationClick.subscribe,
      },
    },
    chat: {
      forkSession: spy<ChatService['forkSession']>(), forkSideChat: spy<ChatService['forkSideChat']>(), fileAttachmentPath: spy<ChatService['fileAttachmentPath']>(async () => '/tmp/retained-file.txt'),
      canRetryFailedInput: spy<ChatService['canRetryFailedInput']>(async () => false), transferWork: spy<ChatService['transferWork']>(async () => 0),
      onInteractionRequest: events.interaction.subscribe,
      onInteractionResolved: events.resolved.subscribe,
      respondApproval: spy(async () => {}),
      answerQuestion: spy(async () => {}),
      onSessionRunning: events.running.subscribe,
      hasUnseenRun: spy<ChatService['hasUnseenRun']>(() => false),
      loadHistory: spy<ChatService['loadHistory']>(async (): Promise<Message[]> => []),
      streamCompact: spy<ChatService['streamCompact']>(async function* () {}),
      watchTodos: spy<ChatService['watchTodos']>(() => () => {}),
      streamMessage: spy<ChatService['streamMessage']>(async function* () {}),
      submitFollowUp: spy<ChatService['submitFollowUp']>(async () => {}),
      updateQueuedPrompt: spy<ChatService['updateQueuedPrompt']>(async () => true),
      followSession: spy<ChatService['followSession']>(async function* () {}),
      watchQueue: spy<ChatService['watchQueue']>(() => () => {}),
      watchTurnOutputs: spy<ChatService['watchTurnOutputs']>(() => () => {}),
    },
    browser: {
      onCall: events.call.subscribe, onCancel: events.cancel.subscribe,
      onTurnEnd: events.turnEnd.subscribe, onReset: events.reset.subscribe,
      complete: spy(async () => {}),
    },
    provider: {
      onCatalogChanged: events.models.subscribe,
      onDeviceCatalogs: () => () => {},
      listCustomProviders: spy(async () => { trace.push('custom'); return [] }),
    },
    auth: { onAccountChanged: events.account.subscribe },
    project: { onCatalogChanged: events.projects.subscribe },
    session: { create: spy(async () => {}), onCatalogChanged: events.sessions.subscribe, selectModel: spy(async () => {}), setPermissionMode: spy(async () => {}), setWebSearchEnabled: spy(async () => {}), setDataSourceSelections: spy(async () => {}), rename: spy(async (_id: string, _title: string) => {}), pin: spy(async (_id: string) => {}), unpin: spy(async (_id: string) => {}), archive: spy(async (_id: string) => {}), unarchive: spy(async (_id: string) => {}), delete: spy(async (_id: string) => {}), markRead: spy(async (_id: string) => {}), markUnread: spy(async (_id: string) => {}) },
  } satisfies ApplicationServices
  return { services, events, trace }
}

export const approval = (id: string, sessionId = 's1'): ChatInteractionRequest => ({
  type: 'approval', id, sessionId, kind: 'commandExecution', toolName: 'exec', command: 'pwd',
})
export const question = (id: string, sessionId = 's1'): ChatInteractionRequest => ({
  type: 'question', id, sessionId, questions: [],
})
export const browserCall = (callId: string, sessionId = 's1', turn = 1): BrowserCallFrame => ({
  type: 'call', callId, sessionId, turn, tool: 'browser_tabs', arguments: {},
})
