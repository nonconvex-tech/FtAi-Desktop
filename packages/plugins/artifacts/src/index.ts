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
import { Remote, RemoteError, SECTION_ORDERS, TypertRemoteService } from '@ftai/plugin-sdk/host'
import { ArtifactTypeRegistry } from './core/registry.ts'
import { ArtifactError } from './core/security.ts'
import { ArtifactStore } from './core/store.ts'
import { ARTIFACT_SYSTEM_PROMPT, createArtifactTools } from './core/tools.ts'
import { buildStandaloneSlidesHtml } from './types/slides/html-export.ts'
import { slidesTypeDefinition } from './types/slides/index.ts'
import { parseDeckJson, resolveOrderedSlides } from './types/slides/schema.ts'
import type {
  ArtifactEvent,
  ArtifactHtmlExport,
  ArtifactMeta,
  ArtifactSummary,
  SlidesSnapshot,
} from './types.ts'

export type * from './types.ts'

declare module '@ftai/plugin-sdk/host' {
  interface RemoteErrorDetailsMap {
    'ftai-artifacts/not-found': { readonly id?: string }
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
    if (error.code === 'artifact_not_found') {
      return new RemoteError('ftai-artifacts/not-found', error.message, {
        ...(typeof error.details.id === 'string' ? { id: error.details.id } : {}),
      })
    }
    if (error.code === 'invalid_artifact_id' || error.code === 'invalid_title' || error.code === 'invalid_path') {
      return new RemoteError('ftai-artifacts/invalid-argument', error.message, { code: error.code })
    }
    return new RemoteError('ftai-artifacts/failed', error.message, { code: error.code })
  }
  return new RemoteError('ftai-artifacts/failed', error instanceof Error ? error.message : String(error), {})
}

export class FtaiArtifacts extends TypertRemoteService {
  readonly registry: ArtifactTypeRegistry
  readonly store: ArtifactStore

  constructor(ctx: Context, config: Config = {}) {
    super(ctx, 'ftaiArtifacts')
    this.registry = new ArtifactTypeRegistry()
    this.registry.register(slidesTypeDefinition)

    const artifactsDir = config.artifactsDir?.trim() || defaultArtifactsDir()
    this.store = new ArtifactStore(artifactsDir, this.registry)

    ctx.inject(['tools', 'fs'], (scope) => {
      const tools = createArtifactTools({
        ctx: scope,
        store: this.store,
        registry: this.registry,
      })
      const disposers = tools.map((tool) => scope.tools.register(tool))
      scope.effect(() => () => {
        for (const dispose of disposers) dispose()
      }, 'artifacts: tools')
    })

    ctx.inject(['systemPrompt'], (scope) => {
      const dispose = scope.systemPrompt.section({
        name: 'ftai:artifacts',
        order: SECTION_ORDERS.TOOL_VISUALIZE + 2,
        text: ARTIFACT_SYSTEM_PROMPT,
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
