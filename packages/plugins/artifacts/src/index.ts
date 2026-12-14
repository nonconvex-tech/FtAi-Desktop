/**
 * 文档产物框架插件（remote 命名空间 `ftaiArtifacts`）：
 * - 在宿主侧托管 `$FTAI_HOST_HOME/artifacts/<uuid>/` 目录、原子写、OCC 乐观锁与资产库；
 * - 注册通用模型工具 `artifact_*` 与极短系统提示词段，首个落地类型为 Slides；
 * - 通过 `ftaiArtifacts` Remote 服务向界面一半提供快照读取、重命名、离线 HTML 导出与实时事件流。
 * @module
 */
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Context } from 'cordis'
import { deferredToolIndex, Remote, RemoteError, SECTION_ORDERS, TypertRemoteService } from '@ftai/plugin-sdk/host'
import { ArtifactCommentStore } from './core/comments.ts'
import { ArtifactTypeRegistry } from './core/registry.ts'
import { ArtifactError } from './core/security.ts'
import { ArtifactStore } from './core/store.ts'
import { ARTIFACT_SYSTEM_PROMPT, ARTIFACT_TOOLS, createArtifactTools } from './core/tools.ts'
import { buildDocumentDocx } from './types/document/docx-export.ts'
import { documentTypeDefinition } from './types/document/index.ts'
import { buildCombinedDocumentMarkdown } from './types/document/markdown-export.ts'
import { parseDocJson, resolveOrderedSections, SECTION_ID_PATTERN } from './types/document/schema.ts'
import { patchDocumentBlockMarkdown } from './types/document/text-patch.ts'
import { buildStandaloneSlidesHtml } from './types/slides/html-export.ts'
import { slidesTypeDefinition } from './types/slides/index.ts'
import { parseDeckJson, resolveOrderedSlides, SLIDE_ID_PATTERN } from './types/slides/schema.ts'
import { patchSlideSpeakerNotesHtml, patchSlideStaticTextHtml } from './types/slides/text-patch.ts'
import type {
  ArtifactCommentStatus,
  ArtifactCommentThread,
  ArtifactDocumentPatchResult,
  ArtifactDocxExport,
  ArtifactEvent,
  ArtifactHtmlExport,
  ArtifactMarkdownExport,
  ArtifactMeta,
  ArtifactSummary,
  ArtifactTextPatchResult,
  CreateArtifactCommentInput,
  DocumentSnapshot,
  DocumentVisualSnapshot,
  SlidesSnapshot,
} from './types.ts'

export type * from './types.ts'

declare module '@ftai/plugin-sdk/host' {
  interface RemoteErrorDetailsMap {
    'ftai-artifacts/not-found': { readonly id?: string }
    'ftai-artifacts/conflict': { readonly code?: string; readonly currentVersion?: number }
    'ftai-artifacts/invalid-argument': { readonly code?: string }
    'ftai-artifacts/failed': { readonly code?: string }
  }
}

export interface Config {
  /** 托管产物根目录（默认 `$FTAI_HOST_HOME/artifacts`）。 */
  readonly artifactsDir?: string | null
}

function defaultArtifactsDir(): string {
  const hostHome = process.env.FTAI_HOST_HOME?.trim() || join(homedir(), '.ftai', 'harness')
  return join(hostHome, 'artifacts')
}

function toRemoteError(error: unknown): RemoteError {
  if (error instanceof RemoteError) return error
  if (error instanceof ArtifactError) {
    if (error.code === 'artifact_not_found' || error.code === 'comment_not_found') {
      return new RemoteError('ftai-artifacts/not-found', error.message, {
        ...(typeof error.details.id === 'string' ? { id: error.details.id } : {}),
      })
    }
    if (error.code === 'version_conflict' || error.code === 'text_node_mismatch') {
      return new RemoteError('ftai-artifacts/conflict', error.message, {
        code: error.code,
        ...(typeof error.details.current_version === 'number'
          ? { currentVersion: error.details.current_version }
          : {}),
      })
    }
    if (
      error.code === 'invalid_artifact_id'
      || error.code === 'invalid_title'
      || error.code === 'invalid_path'
      || error.code === 'invalid_comment_body'
      || error.code === 'invalid_comment_anchor'
      || error.code === 'invalid_text_path'
      || error.code === 'text_node_not_editable'
      || error.code === 'text_node_not_leaf'
    ) {
      return new RemoteError('ftai-artifacts/invalid-argument', error.message, { code: error.code })
    }
    return new RemoteError('ftai-artifacts/failed', error.message, { code: error.code })
  }
  return new RemoteError('ftai-artifacts/failed', error instanceof Error ? error.message : String(error), {})
}

export class FtaiArtifacts extends TypertRemoteService {
  readonly registry: ArtifactTypeRegistry
  readonly store: ArtifactStore
  readonly comments: ArtifactCommentStore

  constructor(ctx: Context, config: Config = {}) {
    super(ctx, 'ftaiArtifacts')
    this.registry = new ArtifactTypeRegistry()
    this.registry.register(slidesTypeDefinition)
    this.registry.register(documentTypeDefinition)

    const artifactsDir = config.artifactsDir?.trim() || defaultArtifactsDir()
    this.store = new ArtifactStore(artifactsDir, this.registry)
    this.comments = new ArtifactCommentStore(this.store)

    ctx.inject(['tools', 'fs'], (scope) => {
      const tools = createArtifactTools({
        ctx: scope,
        store: this.store,
        comments: this.comments,
        registry: this.registry,
      })
      // 只在用户要做幻灯片、文档或处理批注时才用得上：始终延迟，首步不带它们的定义，名字由提示词段末尾的索引列出
      const disposers = tools.map((tool) => scope.tools.register({ ...tool, deferLoading: true }))
      scope.effect(() => () => {
        for (const dispose of disposers) dispose()
      }, 'artifacts: tools')
    })

    ctx.inject(['systemPrompt', 'tools'], (scope) => {
      // 用法说明后接索引，只列这个 agent 看得到的产物工具；一个都看不到时整段不给
      const dispose = scope.systemPrompt.section({
        name: 'ftai:artifacts',
        order: SECTION_ORDERS.TOOL_VISUALIZE + 2,
        text: async ({ agent }) => {
          const index = await deferredToolIndex(scope.tools, agent, Object.values(ARTIFACT_TOOLS), 'create or revise artifacts')
          return index === '' ? '' : `${ARTIFACT_SYSTEM_PROMPT}\n- ${index}`
        },
      })
      scope.effect(() => dispose, 'artifacts: system-prompt')
    })
  }

  @Remote
  async getMeta(artifactId: string): Promise<ArtifactMeta> {
    try {
      return this.store.getMeta(artifactId)
    } catch (error) {
      throw toRemoteError(error)
    }
  }

  @Remote
  async listBySession(sessionId: string): Promise<ArtifactSummary[]> {
    try {
      return this.store.listBySession(sessionId)
    } catch (error) {
      throw toRemoteError(error)
    }
  }

  @Remote
  async renameArtifact(artifactId: string, title: string): Promise<ArtifactMeta> {
    try {
      return await this.store.rename(artifactId, title)
    } catch (error) {
      throw toRemoteError(error)
    }
  }

  @Remote
  async readSlidesSnapshot(artifactId: string): Promise<SlidesSnapshot> {
    try {
      const { meta, files: fileEntries } = this.store.listFiles(artifactId)
      const { files } = this.store.readAllProjectFiles(artifactId)
      const updatedAtByPath = new Map(fileEntries.map((entry) => [entry.path, entry.updatedAt]))
      const deckRaw = files.get('project/deck.json')
      const parsed = deckRaw ? parseDeckJson(deckRaw) : null
      const deck = parsed?.ok ? parsed.deck : null
      const slides = resolveOrderedSlides(deck, files, updatedAtByPath)
      return {
        meta,
        deck,
        slides,
        hasDeckCss: files.has('project/deck.css'),
      }
    } catch (error) {
      throw toRemoteError(error)
    }
  }

  @Remote
  async exportStandaloneHtml(artifactId: string): Promise<ArtifactHtmlExport> {
    try {
      return buildStandaloneSlidesHtml(this.store, artifactId)
    } catch (error) {
      throw toRemoteError(error)
    }
  }

  @Remote
  async readDocumentSnapshot(artifactId: string): Promise<DocumentSnapshot> {
    try {
      const { meta, files: fileEntries } = this.store.listFiles(artifactId)
      const { files } = this.store.readAllProjectFiles(artifactId)
      const updatedAtByPath = new Map(fileEntries.map((entry) => [entry.path, entry.updatedAt]))
      const docRaw = files.get('project/doc.json')
      const parsed = docRaw ? parseDocJson(docRaw) : null
      const doc = parsed?.ok ? parsed.doc : null
      const sections = resolveOrderedSections(doc, files, updatedAtByPath)
      const totalWordCount = sections.reduce((sum, section) => sum + section.wordCount, 0)
      return {
        meta,
        doc,
        sections,
        totalWordCount,
        hasDocCss: files.has('project/doc.css'),
      }
    } catch (error) {
      throw toRemoteError(error)
    }
  }

  /** 文档块级双击就地编辑回写：按 `markdown-it` 行范围精准替换目标块并走 OCC 版本校验。 */
  @Remote
  async patchDocumentBlock(
    artifactId: string,
    baseVersion: number,
    sectionId: string,
    startLine: number,
    endLine: number,
    newMarkdown: string,
    expectedSlice?: string,
  ): Promise<ArtifactDocumentPatchResult> {
    try {
      if (!SECTION_ID_PATTERN.test(sectionId)) {
        throw new ArtifactError('invalid_path', `Invalid sectionId: "${sectionId}"`)
      }
      const sectionPath = sectionId === 'document' && !this.store.readFiles(artifactId, ['project/sections/document.md']).files['project/sections/document.md']
        ? 'project/document.md'
        : `project/sections/${sectionId}.md`
      const { meta, files } = this.store.readFiles(artifactId, [sectionPath])
      if (meta.version !== baseVersion) {
        throw new ArtifactError('version_conflict', 'Document was updated before your edit could be saved', {
          current_version: meta.version,
        })
      }
      const currentMd = files[sectionPath]
      if (currentMd === undefined) {
        throw new ArtifactError('artifact_not_found', `Section not found: "${sectionId}"`, { id: artifactId })
      }
      const nextMd = patchDocumentBlockMarkdown(currentMd, startLine, endLine, newMarkdown, expectedSlice)
      const result = await this.store.writePatch({
        id: artifactId,
        baseVersion,
        files: { [sectionPath]: nextMd },
      })
      return { meta: result.meta, sectionId }
    } catch (error) {
      throw toRemoteError(error)
    }
  }

  /** 文档源码模式整章保存：直接写回 `project/sections/<id>.md` 并递增版本号。 */
  @Remote
  async writeDocumentSection(
    artifactId: string,
    baseVersion: number,
    sectionId: string,
    markdown: string,
  ): Promise<ArtifactDocumentPatchResult> {
    try {
      if (!SECTION_ID_PATTERN.test(sectionId)) {
        throw new ArtifactError('invalid_path', `Invalid sectionId: "${sectionId}"`)
      }
      const fallbackCheck = sectionId === 'document'
        ? this.store.readFiles(artifactId, ['project/sections/document.md', 'project/document.md']).files
        : null
      const sectionPath =
        fallbackCheck && !fallbackCheck['project/sections/document.md'] && fallbackCheck['project/document.md'] !== undefined
          ? 'project/document.md'
          : `project/sections/${sectionId}.md`
      const result = await this.store.writePatch({
        id: artifactId,
        baseVersion,
        files: { [sectionPath]: markdown },
      })
      return { meta: result.meta, sectionId }
    } catch (error) {
      throw toRemoteError(error)
    }
  }

  @Remote
  async exportDocumentMarkdown(artifactId: string): Promise<ArtifactMarkdownExport> {
    try {
      return buildCombinedDocumentMarkdown(this.store, artifactId)
    } catch (error) {
      throw toRemoteError(error)
    }
  }

  @Remote
  async exportDocumentDocx(
    artifactId: string,
    visualSnapshots?: Record<string, DocumentVisualSnapshot>,
  ): Promise<ArtifactDocxExport> {
    try {
      return await buildDocumentDocx(this.store, artifactId, visualSnapshots ?? {})
    } catch (error) {
      throw toRemoteError(error)
    }
  }

  /** 双击静态文本就地编辑回写：按同构元素路径精准替换文本，经 OCC `baseVersion` 防并发覆盖。 */
  @Remote
  async patchSlideText(
    artifactId: string,
    baseVersion: number,
    slideId: string,
    textPath: string,
    newText: string,
    expectedText?: string,
  ): Promise<ArtifactTextPatchResult> {
    try {
      if (!SLIDE_ID_PATTERN.test(slideId)) {
        throw new ArtifactError('invalid_path', `Invalid slideId: "${slideId}"`)
      }
      const slidePath = `project/slides/${slideId}.html`
      const { meta, files } = this.store.readFiles(artifactId, [slidePath])
      if (meta.version !== baseVersion) {
        throw new ArtifactError('version_conflict', 'Slide was updated before your edit could be saved', {
          current_version: meta.version,
        })
      }
      const currentHtml = files[slidePath]
      if (currentHtml === undefined) {
        throw new ArtifactError('artifact_not_found', `Slide not found: "${slideId}"`, { id: artifactId })
      }
      const nextHtml = patchSlideStaticTextHtml(currentHtml, textPath, newText, expectedText)
      const result = await this.store.writePatch({
        id: artifactId,
        baseVersion,
        files: { [slidePath]: nextHtml },
      })
      return { meta: result.meta, slideId }
    } catch (error) {
      throw toRemoteError(error)
    }
  }

  /** 底部演讲者备注栏就地编辑回写：更新 `<aside>` 并递增版本号。 */
  @Remote
  async patchSlideNotes(
    artifactId: string,
    baseVersion: number,
    slideId: string,
    notes: string,
  ): Promise<ArtifactTextPatchResult> {
    try {
      if (!SLIDE_ID_PATTERN.test(slideId)) {
        throw new ArtifactError('invalid_path', `Invalid slideId: "${slideId}"`)
      }
      const slidePath = `project/slides/${slideId}.html`
      const { meta, files } = this.store.readFiles(artifactId, [slidePath])
      if (meta.version !== baseVersion) {
        throw new ArtifactError('version_conflict', 'Slide was updated before your notes could be saved', {
          current_version: meta.version,
        })
      }
      const currentHtml = files[slidePath]
      if (currentHtml === undefined) {
        throw new ArtifactError('artifact_not_found', `Slide not found: "${slideId}"`, { id: artifactId })
      }
      const nextHtml = patchSlideSpeakerNotesHtml(currentHtml, notes)
      const result = await this.store.writePatch({
        id: artifactId,
        baseVersion,
        files: { [slidePath]: nextHtml },
      })
      return { meta: result.meta, slideId }
    } catch (error) {
      throw toRemoteError(error)
    }
  }

  @Remote
  async listComments(
    artifactId: string,
    status?: ArtifactCommentStatus | 'all',
  ): Promise<ArtifactCommentThread[]> {
    try {
      return this.comments.list(artifactId, { status: status ?? 'all', includeDrafts: true })
    } catch (error) {
      throw toRemoteError(error)
    }
  }

  @Remote
  async createComment(artifactId: string, input: CreateArtifactCommentInput): Promise<ArtifactCommentThread> {
    try {
      return await this.comments.create(artifactId, input)
    } catch (error) {
      throw toRemoteError(error)
    }
  }

  @Remote
  async updateCommentDraft(artifactId: string, commentId: string, body: string): Promise<ArtifactCommentThread> {
    try {
      return await this.comments.updateDraft(artifactId, commentId, body)
    } catch (error) {
      throw toRemoteError(error)
    }
  }

  @Remote
  async submitComments(artifactId: string, commentIds?: string[]): Promise<ArtifactCommentThread[]> {
    try {
      return await this.comments.submitDrafts(artifactId, commentIds)
    } catch (error) {
      throw toRemoteError(error)
    }
  }

  @Remote
  async replyComment(
    artifactId: string,
    commentId: string,
    body: string,
    reopen?: boolean,
  ): Promise<ArtifactCommentThread> {
    try {
      const { thread } = await this.comments.addReply(artifactId, commentId, {
        author: 'user',
        body,
        ...(reopen !== undefined ? { reopen } : {}),
      })
      return thread
    } catch (error) {
      throw toRemoteError(error)
    }
  }

  @Remote
  async setCommentStatus(
    artifactId: string,
    commentId: string,
    status: 'open' | 'resolved',
  ): Promise<ArtifactCommentThread> {
    try {
      return await this.comments.setStatus(artifactId, commentId, status)
    } catch (error) {
      throw toRemoteError(error)
    }
  }

  @Remote
  async deleteComment(artifactId: string, commentId: string): Promise<boolean> {
    try {
      return await this.comments.delete(artifactId, commentId)
    } catch (error) {
      throw toRemoteError(error)
    }
  }

  @Remote({ mode: 'stream' })
  async *watchEvents(signal: AbortSignal): AsyncIterable<ArtifactEvent> {
    const queue: ArtifactEvent[] = []
    let notify: (() => void) | undefined

    const unsubscribe = this.store.subscribe((event) => {
      queue.push(event)
      notify?.()
      notify = undefined
    })

    const onAbort = () => {
      notify?.()
      notify = undefined
    }
    signal.addEventListener('abort', onAbort, { once: true })

    try {
      while (!signal.aborted) {
        if (queue.length === 0) {
          await new Promise<void>((resolve) => {
            notify = resolve
          })
        }
        while (queue.length > 0 && !signal.aborted) {
          yield queue.shift()!
        }
      }
    } finally {
      signal.removeEventListener('abort', onAbort)
      unsubscribe()
    }
  }
}

export default FtaiArtifacts
