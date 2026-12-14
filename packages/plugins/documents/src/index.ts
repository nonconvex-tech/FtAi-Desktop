/**
 * Office 文档（remote 命名空间 `ftaiDocuments`），两件事都用随包的 officecli：
 * - **右栏预览**：pptx 的张数、画布尺寸与逐张 HTML，取代旧版 app-server 的 `document/previewInfo`、`document/previewRender`
 *   中 pptx 的部分。PDF 由界面用 pdf.js 显示，不经这里。不限制路径范围：调用方是本机的界面，旧版同样能预览任意路径。
 * - **模型的 documents 工具**（tools.ts）：读写 Office 与 PDF。工具随内置能力包 `documents@builtin` 的开关挂上或撤下
 *   （同旧版：能力包里有它的 Skill，关掉时工具与 Skill 一起不可用）。
 *
 * 不用 0.12 的 `office-to-pdf` 与 `skill-office`（依赖每个平台约 150MB 的 libreoffice-kit，组合包已停用）。
 * officecli 的路径由主进程解析后经环境变量交给 Rust 宿主，宿主写进本插件的配置（apps/rust-host/crates/host 的随应用分发清单）；
 * 找不到时预览报 `ftai-documents/engine-unavailable`（界面按不支持预览显示），工具报 `office_engine_failed`。
 * @module
 */
import { statSync } from 'node:fs'
import type { Context } from 'cordis'
import { deferredToolIndex, Remote, RemoteError, SECTION_ORDERS, TypertRemoteService } from '@ftai/plugin-sdk/host'
import type {} from '@ftai/plugin-sdk-internal/host'
import { DocumentError } from './formats.ts'
import { OfficeEngine } from './office.ts'
import { renderSlides, slideDeck } from './slides.ts'
import { DOCUMENT_TOOLS, documentTools } from './tools.ts'
import type { RenderedSlide, SlideDeck } from './types.ts'

export type * from './types.ts'

/** 带着 documents Skill 的内置能力包。 */
const DOCUMENTS_PACK = 'documents@builtin'

/**
 * documents_read 常驻：核心读文件的说明按它分流用户给的 Office 与 PDF 文件，模型要主动想到用它。其余只在用户要建、改、转
 * 文档时才用得上，始终延迟（首步不带它们的定义），名字由索引段按这个 agent 看得到的列出。
 */
const DEFERRED_TOOLS = [
  DOCUMENT_TOOLS.create,
  DOCUMENT_TOOLS.update,
  DOCUMENT_TOOLS.batch,
  DOCUMENT_TOOLS.convert,
  DOCUMENT_TOOLS.inspect,
  DOCUMENT_TOOLS.validate,
  DOCUMENT_TOOLS.help,
]

export interface Config {
  /** officecli 的绝对路径；没有时 pptx 不能预览，工具里 Office 的操作失败。 */
  readonly officecli?: string | null
}

export class FtaiDocuments extends TypertRemoteService {
  private readonly officecli: string | undefined

  constructor(ctx: Context, config: Config = {}) {
    super(ctx, 'ftaiDocuments')
    this.officecli = config.officecli ?? undefined
    ctx.inject(['tools', 'fs', 'llm', 'attachments', 'ftaiPacks', 'systemPrompt'], (scope) => {
      const tools = documentTools({
        ctx: scope,
        engine: () => {
          const path = this.enginePath()
          if (path === undefined) throw new DocumentError('office_engine_failed', { message: 'the office engine is unavailable' })
          return new OfficeEngine(path)
        },
      })
      let unregister: (() => void)[] | undefined
      let disposed = false
      // 开关是宿主上的异步查询：变化接连到来时只采用最后一次发出的查询，先发出、晚答复的不能盖过它
      let latest = 0
      const sync = async (): Promise<void> => {
        const query = ++latest
        let enabled: boolean
        try {
          enabled = await scope.ftaiPacks.isEnabled(DOCUMENTS_PACK)
        } catch (error) {
          scope.logger.warn(`documents: could not read whether the documents pack is enabled: ${error instanceof Error ? error.message : String(error)}`)
          return
        }
        if (disposed || query !== latest) return
        if (enabled && unregister === undefined) {
          unregister = [
            ...tools.map(tool => scope.tools.register(tool.name === DOCUMENT_TOOLS.read ? tool : { ...tool, deferLoading: true })),
            scope.systemPrompt.section({
              name: 'ftai:documents',
              order: SECTION_ORDERS.TOOL_EDIT + 5,
              text: ({ agent }) => deferredToolIndex(scope.tools, agent, DEFERRED_TOOLS, 'create, edit, convert, or check Office documents and PDFs'),
            }),
          ]
        }
        if (!enabled && unregister !== undefined) {
          for (const dispose of unregister) dispose()
          unregister = undefined
        }
      }
      scope.on('ftai-packs/changed', () => { void sync() })
      void sync()
      scope.effect(() => () => {
        disposed = true
        for (const dispose of unregister ?? []) dispose()
        unregister = undefined
      }, 'documents: tools')
    })
  }

  /** 每次用时确认 officecli 在：开发时它可能是插件加载之后才准备好的。 */
  private enginePath(): string | undefined {
    const path = this.officecli
    return path !== undefined && path !== '' && statSync(path, { throwIfNoEntry: false })?.isFile() === true ? path : undefined
  }

  /** @throws RemoteError `ftai-documents/engine-unavailable`。 */
  private engine(): string {
    const path = this.enginePath()
    if (path !== undefined) return path
    throw new RemoteError('ftai-documents/engine-unavailable', `officecli is not available: "${this.officecli ?? ''}"`, { path: this.officecli ?? '' })
  }

  /**
   * pptx 的张数与画布尺寸。
   * @param path - 绝对路径。
   * @param signal - 界面换了文件时中止。
   */
  @Remote
  slideDeck(path: string, signal: AbortSignal): Promise<SlideDeck> {
    return slideDeck(this.engine(), path, signal)
  }

  /**
   * 把指定的几张幻灯片导出成 HTML。
   * @param path - 绝对路径。
   * @param pages - 1 起的页码，最多 8 张。
   * @param signal - 界面换了文件或缩放时中止，在跑的 officecli 随之结束。
   */
  @Remote
  renderSlides(path: string, pages: number[], signal: AbortSignal): Promise<RenderedSlide[]> {
    return renderSlides(this.engine(), path, pages, signal)
  }
}

export default FtaiDocuments
