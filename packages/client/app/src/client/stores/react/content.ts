import { createStore } from 'zustand/vanilla'
import type { fileViewerService, FileViewSnapshot } from '@/services/file-viewer.service'
import type { resolveExternalResourceTarget, openExternalResource, revealInFolder, ExternalResourceResolutionErrorCode, ExternalResourceTarget } from '@/services/external-link.service'
import type { turnChangesService, TurnFileContents } from '@/services/turn-changes.service'
import type { listWebOpenTargets, openWebResourceWith, resolveBuiltInBrowserUrl } from '@/services/web-open.service'
import type { listDocumentOpenTargets, openDocumentWith } from '@/services/document-open.service'
import type { AttachmentService, ChatService, ReportService, TableExportService } from '@/services'
import { tableFileName, tableToCsv, tableToHtml, tableToMarkdown, tableToXlsx, type TableData, type TableFileFormat } from '@/lib/table-export'
import { generatedArtifactCandidates, generatedWebsiteTitle, type GeneratedArtifactCandidate } from '@/lib/generated-artifacts'
import type { ChatAttachment, PresentedFile, TurnChangeSummary } from '@/types'
import { isImageFilePath, resolveFileReference } from '@/lib/local-file-reference'
import type { scheduleService, ScheduleCatalogEntry } from '@/services/schedule.service'
import { logger } from '@/lib/logger'
import type { ChatLinkBrowser } from './browser-settings'

/** 复用已有公开服务签名；不在状态层镜像 IPC/宿主协议。 */
export interface ContentServices {
  files: Pick<typeof fileViewerService, 'read' | 'stat'>
  links: { resolve: typeof resolveExternalResourceTarget; open: typeof openExternalResource; reveal: typeof revealInFolder }
  changes: Pick<typeof turnChangesService, 'contents'>
  web: { targets: typeof listWebOpenTargets; open: typeof openWebResourceWith; resolve?: typeof resolveBuiltInBrowserUrl }
  documents: { targets: typeof listDocumentOpenTargets; open: typeof openDocumentWith }
  chat: Pick<ChatService, 'readImageAttachment' | 'fileAttachmentPath'>
  schedules: Pick<typeof scheduleService, 'catalog' | 'onChanged'>
  attachments: Pick<AttachmentService, 'downloadImageDataUrl' | 'copyImage'>
  report: ReportService
  tables: TableExportService
}
export type ContentPending = 'file' | 'diff' | 'link'
/** 链接解析失败的提示经应用的通知端口弹成顶部错误提示，不进内容弹窗。 */
export interface ContentNotices {
  notice(type: 'error', message: string): void
  t(key: string): string
  /** 会话在远程设备上（lib/session-location.ts）：它的文件路径是那台设备上的，这里不打开、不预览。 */
  remote?(sessionId: string): boolean
}
const RESOLUTION_ERRORS: readonly ExternalResourceResolutionErrorCode[] = ['invalidLink', 'unsupportedProtocol', 'missingBaseDirectory', 'pathResolutionFailed']
/** 数据 URL 可能较大，图片缓存只保留最近触及的这些条。 */
const MAX_CACHED_IMAGES = 32
export type ContentPreview =
  | { kind: 'file'; path: string; snapshot: FileViewSnapshot; sessionId?: string }
  | { kind: 'diff'; summary: TurnChangeSummary; index: number; contents: TurnFileContents | null }

/** 文件/图片读取与外链确认属于应用实例，视图只订阅结果；关闭或换目标后迟到结果不能复活弹窗。 */
export function createContent(services: ContentServices, notices: ContentNotices) {
  // pending 标明正在读的是文件、对比还是链接，对话框据此决定是否打开与读取中的文案；读完或关闭即清空。
  const store = createStore<{ target: ExternalResourceTarget | null; preview: ContentPreview | null; pending: ContentPending | null; error: string | null; opening: boolean; schedules: readonly ScheduleCatalogEntry[] }>(() => ({ target: null, preview: null, pending: null, error: null, opening: false, schedules: [] }))
  let disposed = false, request = 0, fileSessionId: string | undefined
  let workspace: { file(path: string, sessionId?: string, line?: number): boolean; review(summary: TurnChangeSummary, index: number): boolean; browser(url: string, ownerId?: string): boolean } | undefined
  let stopSchedules: (() => void) | undefined, schedulesRequest: Promise<void> | undefined, schedulesDirty = false, schedulesLoaded = false
  function readSchedules() {
    schedulesDirty = true
    if (schedulesRequest || disposed) return schedulesRequest ?? Promise.resolve()
    schedulesRequest = (async () => {
      do { schedulesDirty = false; const value = await services.schedules.catalog(); if (!disposed) { schedulesLoaded = true; store.setState({ schedules: value }) } } while (schedulesDirty && !disposed)
    })().catch(error => { if (!disposed) logger.warn('[react:content] schedule records unavailable', error) }).finally(() => { schedulesRequest = undefined })
    return schedulesRequest
  }
  const downloads = new Map<string, ReturnType<AttachmentService['downloadImageDataUrl']>>()
  const openingArtifacts = new Map<string, Promise<void>>()
  const artifacts = new Map<string, Promise<(GeneratedArtifactCandidate & { title: string })[]>>()
  const images = new Map<string, Promise<string | undefined>>()
  function close() { request++; if (!disposed) store.setState({ target: null, preview: null, pending: null, error: null, opening: false }) }
  const openUnavailable = () => Object.assign(new Error('openUnavailable'), { code: 'openUnavailable' })
  /** 存在的普通文件；宿主快照里 isFile 与 isDirectory 互斥，只认前者。 */
  const isRegularFile = (stat: { exists: boolean, isFile: boolean }) => stat.exists && stat.isFile
  function code(error: unknown, fallback: string) { return error && typeof error === 'object' && 'code' in error ? String(error.code) : fallback }
  function image(key: string, read: () => Promise<string | undefined>, immutable = true) {
    if (disposed) return Promise.resolve(undefined)
    let result = images.get(key)
    if (result) {
      // 命中时移到末尾，淘汰的才是最久未触及的图片。
      images.delete(key)
      images.set(key, result)
    } else {
      result = read().catch(error => { logger.warn('[react:content] image unavailable', { key, error }); return undefined }).then(value => {
        if (!value) images.delete(key)
        return disposed ? undefined : value
      })
      images.set(key, result)
      if (!immutable) void result.finally(() => { if (images.get(key) === result) images.delete(key) })
      // 宿主附件按 id 不变，本机文件只合并在途读取，不能把旧图缓存到后续轮次。
      // 数据 URL 可能较大，只保留最近触及的图片；已挂载图片仍持有自己的结果。
      if (images.size > MAX_CACHED_IMAGES) images.delete(images.keys().next().value!)
    }
    return result
  }
  /** 远程设备上的会话里的本机文件操作：提示一次并拦下。 */
  function remoteFile(sessionId: string | undefined) {
    if (sessionId === undefined || !notices.remote?.(sessionId)) return false
    notices.notice('error', notices.t('externalResource.errors.remoteFile'))
    return true
  }
  async function previewFile(path: string, sessionId?: string) {
    if (disposed || remoteFile(sessionId)) return
    if (workspace?.file(path, sessionId)) { close(); return }
    const resolution = resolveFileReference(path)
    if (resolution.kind !== 'local') { close(); store.setState({ error: 'invalidPath' }); return }
    const version = ++request
    fileSessionId = sessionId
    store.setState({ preview: null, target: null, pending: 'file', error: null })
    try {
      const snapshot = await services.files.read(path)
      if (!disposed && request === version) store.setState({ preview: { kind: 'file', path, snapshot, sessionId: fileSessionId }, pending: null })
    } catch (error) {
      if (!disposed && request === version) store.setState({ pending: null, error: code(error, 'openFailed') })
    }
  }
  return {
    store, close, previewFile,
    async openExternalPath(path: string) { if (!disposed) { try { await services.links.open({ kind: 'path', value: path }) } catch (error) { logger.warn('[react:content] external file open failed', { path, error }); throw error } } },
    attachWorkspace(port: NonNullable<typeof workspace>) { workspace = port; return () => { if (workspace === port) workspace = undefined } },
    releaseSession(id: string) {
      const preview = store.getState().preview
      if (fileSessionId === id || (preview?.kind === 'diff' && preview.summary.sessionId === id)) close()
    },
    moveSession(oldId: string, newId: string) {
      if (disposed) return
      if (fileSessionId === oldId) fileSessionId = newId
      const preview = store.getState().preview
      // 文件预览归属随会话走；差异里的历史 turn/来源身份保持原样。
      if (preview?.kind === 'file' && preview.sessionId === oldId) store.setState({ preview: { ...preview, sessionId: newId } })
    },
    ensureSchedules() { if (disposed) return Promise.resolve(); if (!stopSchedules) stopSchedules = services.schedules.onChanged(() => { void readSchedules() }); return schedulesRequest ?? (schedulesLoaded ? Promise.resolve() : readSchedules()) },
    copy(text: string) { return disposed ? Promise.resolve() : services.report.copyMarkdown(text) },
    exportReport(title: string, text: string) { return disposed ? Promise.resolve() : services.report.exportMarkdown(title, text) },
    /** 表格复制：剪贴板里同时放 HTML 表格与 Markdown 文本。 */
    copyTable(table: TableData) { return disposed ? Promise.resolve() : services.tables.copy(tableToHtml(table), tableToMarkdown(table)) },
    /** 表格导出：生成 CSV 或 Excel 后弹另存为；titles 是按顺序的候选标题，取第一个可用的作文件名。 */
    async exportTable(table: TableData, format: TableFileFormat, titles: readonly string[]) {
      if (disposed) return
      const contents = format === 'csv' ? tableToCsv(table) : await tableToXlsx(table)
      if (!disposed) await services.tables.save(tableFileName(titles, format), format, contents)
    },
    copyImage(url: string) {
      if (disposed) return Promise.reject(new Error('content_disposed'))
      return services.attachments.copyImage(url)
    },
    downloadImage(url: string, name: string) {
      if (disposed) return Promise.reject(new Error('content_disposed'))
      const key = JSON.stringify([url, name]), existing = downloads.get(key)
      if (existing) return existing
      const request = Promise.resolve().then(() => { if (disposed) throw new Error('content_disposed'); return services.attachments.downloadImageDataUrl(url, name) })
      downloads.set(key, request)
      void request.finally(() => { if (downloads.get(key) === request) downloads.delete(key) }).catch(() => {})
      return request
    },
    artifacts(summary: TurnChangeSummary | undefined, presented: readonly PresentedFile[]) {
      if (disposed) return Promise.resolve([])
      const key = JSON.stringify([summary?.sessionId, summary?.seq, presented])
      const existing = artifacts.get(key)
      if (existing) return existing
      const request = (async () => {
      const candidates = generatedArtifactCandidates(summary, presented, (cwd, path) => { const resolved = resolveFileReference(path, cwd); return resolved.kind === 'local' ? resolved.path : path }).filter(candidate => resolveFileReference(candidate.path).kind === 'local')
      const result = await Promise.all(candidates.map(async candidate => {
        const stat = await services.files.stat(candidate.path)
        if (disposed || !isRegularFile(stat)) return null
        const snapshot = candidate.kind === 'website' ? await services.files.read(candidate.path) : null
        if (snapshot && !isRegularFile(snapshot)) return null
        return { ...candidate, title: snapshot ? generatedWebsiteTitle(snapshot.text, candidate.fallbackTitle) : candidate.fallbackTitle }
      }))
      return disposed ? [] : result.filter((candidate): candidate is NonNullable<typeof candidate> => candidate !== null)
      })()
      artifacts.set(key, request)
      void request.finally(() => { if (artifacts.get(key) === request) artifacts.delete(key) }).catch(() => {})
      if (artifacts.size > 24) artifacts.delete(artifacts.keys().next().value!)
      return request
    },
    targets(artifact: GeneratedArtifactCandidate) { if (disposed) return Promise.resolve([]); return artifact.kind === 'website' ? services.web.targets({ kind: 'path', value: artifact.path }) : services.documents.targets(artifact.path) },
    openArtifact(artifact: GeneratedArtifactCandidate, target: Awaited<ReturnType<typeof listDocumentOpenTargets>>[number], ownerId?: string) {
      if (disposed) return Promise.reject(new Error('content_disposed'))
      if (remoteFile(ownerId)) return Promise.reject(new Error('remote_file'))
      const pending = openingArtifacts.get(artifact.path)
      if (pending) return pending
      if (target.kind === 'builtInPreview') {
        const port = workspace
        if (artifact.kind !== 'website') return port?.file(artifact.path, ownerId) ? Promise.resolve() : Promise.reject(openUnavailable())
        return services.web.resolve ? services.web.resolve({ kind: 'path', value: artifact.path }).then(url => {
          if (disposed || workspace !== port || !port?.browser(url, ownerId)) throw openUnavailable()
        }) : Promise.reject(openUnavailable())
      }
      const request = Promise.resolve().then(() => { if (disposed) throw new Error('content_disposed'); return artifact.kind === 'website' ? services.web.open({ kind: 'path', value: artifact.path }, target) : services.documents.open(artifact.path, target) })
      openingArtifacts.set(artifact.path, request)
      void request.finally(() => { if (openingArtifacts.get(artifact.path) === request) openingArtifacts.delete(artifact.path) }).catch(() => {})
      return request
    },
    inspectFile(path: string) {
      const target = resolveFileReference(path)
      return disposed || target.kind !== 'local' ? Promise.reject(new Error('invalidPath')) : services.files.stat(target.path)
    },
    readImageFile(path: string) {
      const target = resolveFileReference(path)
      return disposed || target.kind !== 'local' || !isImageFilePath(target.path) ? Promise.reject(new Error('invalidPath')) : services.files.read(target.path)
    },
    async revealFile(path: string) { if (disposed) return false; return services.links.reveal(path) },
    readImage(path: string) {
      const resolution = resolveFileReference(path)
      if (resolution.kind !== 'local' || !isImageFilePath(resolution.path)) return Promise.resolve(undefined)
      return image(path, async () => {
        const stat = await services.files.stat(path)
        if (disposed || !isRegularFile(stat)) return undefined
        const snapshot = await services.files.read(path)
        return isRegularFile(snapshot) && !snapshot.tooLarge && snapshot.base64 && snapshot.mimeType?.startsWith('image/')
          ? `data:${snapshot.mimeType};base64,${snapshot.base64}` : undefined
      }, false)
    },
    readAttachment(sessionId: string, attachmentId: string) {
      return image(JSON.stringify([sessionId, attachmentId]), async () => {
        const value = await services.chat.readImageAttachment(sessionId, attachmentId)
        return value.startsWith('data:image/') ? value : undefined
      })
    },
    async requestLink(href: string, cwd?: string, ownerId?: string, sourceActive?: () => boolean, browser?: ChatLinkBrowser) {
      // 远程设备上的会话里只开网页链接：文件链接指向那台设备上的路径
      if (disposed || (!/^https?:/i.test(href) && remoteFile(ownerId))) return
      const version = ++request
      store.setState({ target: null, preview: null, error: null, pending: 'link' })
      try {
        const target = await services.links.resolve(href, cwd)
        if (disposed || request !== version) return
        if (sourceActive && !sourceActive()) { close(); return }
        if (target.kind === 'path' && workspace?.file(target.value, ownerId, target.line)) { close(); return }
        // 只把解析器确认的会话网页交给所选浏览器，不能把原始 href 或本机文件直接传给系统。
        if (target.kind === 'url' && ownerId) {
          if (browser === 'system') {
            try { await services.links.open(target) }
            catch {
              if (!disposed && request === version) notices.notice('error', notices.t('webOpen.errors.openFailed'))
            }
            if (!disposed && request === version) close()
            return
          }
          if (workspace?.browser(target.value, ownerId)) { close(); return }
        }
        // 归档等原因使内置浏览器不可用时，仍须确认才能改用系统浏览器；无来源的链接同样保留确认。
        if (!disposed && request === version) store.setState({ target, pending: null })
      } catch (error) {
        if (disposed || request !== version) return
        // 解析失败只弹顶部错误提示，不打开内容弹窗；宿主给出未知码时按无效链接处理。
        const raw = code(error, 'invalidLink'), reason = RESOLUTION_ERRORS.find(candidate => candidate === raw) ?? 'invalidLink'
        close()
        notices.notice('error', notices.t('externalResource.errors.'+reason))
      }
    },
    async confirmLink() {
      const { target, opening } = store.getState()
      if (disposed || !target || opening) return
      const version = request
      store.setState({ opening: true })
      try { await services.links.open(target); if (!disposed && request === version) close() }
      catch (error) { if (!disposed && request === version) store.setState({ opening: false, error: code(error, 'openFailed') }) }
    },
    async previewDiff(summary: TurnChangeSummary, index: number) {
      if (disposed) return
      if (workspace?.review(summary, index)) { close(); return }
      const version = ++request
      store.setState({ preview: null, target: null, pending: 'diff', error: null })
      try {
        const contents = await services.changes.contents(summary, index)
        if (!disposed && request === version) store.setState({ preview: { kind: 'diff', summary, index, contents }, pending: null })
      } catch (error) {
        // 读不到对比内容时显示「改动内容已不可用」，不是打开失败。
        logger.warn('[react:content] turn diff unavailable', { sessionId: summary.sessionId, index, error })
        if (!disposed && request === version) store.setState({ preview: { kind: 'diff', summary, index, contents: null }, pending: null })
      }
    },
    /** 只读取本轮改动某个文件的两侧内容，不改动预览与读取状态；悬停预览用它自己管理加载与失败。 */
    turnFileContents(summary: TurnChangeSummary, index: number) {
      return disposed ? Promise.reject(new Error('content_disposed')) : services.changes.contents(summary, index)
    },
    async revealAttachment(attachment: Pick<ChatAttachment, 'hostAttachment' | 'name' | 'path'>): Promise<boolean> {
      if (disposed) return false
      try {
        const path = attachment.hostAttachment ? await services.chat.fileAttachmentPath(attachment.hostAttachment.attachmentId, attachment.name) : attachment.path
        return !disposed && await services.links.reveal(path)
      } catch (error) { if (!disposed) logger.warn('[react:content] reveal attachment failed', { name: attachment.name, error }); return false }
    },
    dispose() { if (disposed) return; close(); disposed = true; stopSchedules?.(); stopSchedules = undefined; images.clear(); artifacts.clear(); downloads.clear(); openingArtifacts.clear() },
  }
}
export type ReactContent = ReturnType<typeof createContent>
