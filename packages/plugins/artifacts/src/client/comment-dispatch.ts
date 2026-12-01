import type {
  ArtifactCommentAnchor,
  ArtifactCommentThread,
  DocumentSectionInfo,
  SlideItemInfo,
} from '../types.ts'

export interface FormatCommentDispatchParams {
  readonly artifactId: string
  readonly artifactTitle: string
  readonly artifactType?: 'slides' | 'document'
  readonly slides?: readonly SlideItemInfo[]
  readonly sections?: readonly DocumentSectionInfo[]
  readonly threads: readonly ArtifactCommentThread[]
  readonly isZh: boolean
}

function slidePositionLabel(slideId: string, slides: readonly SlideItemInfo[], isZh: boolean): string {
  const idx = slides.findIndex((item) => item.id === slideId)
  if (idx >= 0) {
    return isZh ? `第 ${String(idx + 1)} 页 (${slideId})` : `Slide ${String(idx + 1)} (${slideId})`
  }
  return slideId
}

function sectionPositionLabel(sectionId: string, sections: readonly DocumentSectionInfo[]): string {
  const found = sections.find((item) => item.id === sectionId)
  if (found && found.title && found.title !== sectionId) {
    return `${found.title} (${sectionId})`
  }
  return sectionId
}

function humanAnchorSummary(anchor: ArtifactCommentAnchor, isZh: boolean): string {
  if (anchor.kind === 'text-quote') {
    const shortQuote = anchor.exact.length > 48 ? `${anchor.exact.slice(0, 48)}…` : anchor.exact
    return isZh ? `划词「${shortQuote}」` : `Quote "${shortQuote}"`
  }
  if (anchor.kind === 'section') {
    if (anchor.heading) {
      return isZh ? `整章（${anchor.heading}）` : `Section (${anchor.heading})`
    }
    return isZh ? '整章' : 'Whole section'
  }
  if (anchor.kind === 'slide') {
    return isZh ? '整页' : 'Whole slide'
  }
  if (anchor.kind === 'point') {
    const excerpt = anchor.element?.excerpt
    const tag = anchor.element?.tag
    if (excerpt) {
      return tag ? `<${tag}> "${excerpt}"` : `"${excerpt}"`
    }
    return isZh
      ? `点选位置 (${String(Math.round(anchor.x))}, ${String(Math.round(anchor.y))})`
      : `Point (${String(Math.round(anchor.x))}, ${String(Math.round(anchor.y))})`
  }
  const firstExcerpt = anchor.elements?.find((el) => el.excerpt)?.excerpt
  const boxDesc = `${String(Math.round(anchor.x))},${String(Math.round(anchor.y))} ${String(Math.round(anchor.w))}×${String(Math.round(anchor.h))}`
  if (firstExcerpt) {
    return isZh ? `选区「${firstExcerpt}」(${boxDesc})` : `Area "${firstExcerpt}" (${boxDesc})`
  }
  return isZh ? `选区 (${boxDesc})` : `Area (${boxDesc})`
}

function latestUserBody(thread: ArtifactCommentThread): string {
  for (let i = thread.messages.length - 1; i >= 0; i -= 1) {
    if (thread.messages[i]!.author === 'user') return thread.messages[i]!.body
  }
  return thread.messages[thread.messages.length - 1]?.body ?? ''
}

/**
 * 构造发送给对话 AI 的批注修改消息（兼容 Slides 与 Document）：
 * 上半部分是干净直观的人类可读清单，下半部分附结构化定位上下文，
 * 引导 AI 直接通过 `artifact_read` / `artifact_write` 修改并调用 `artifact_comment_reply(..., resolve: true)` 闭环。
 */
export function formatCommentsForChatDispatch(params: FormatCommentDispatchParams): string {
  const {
    artifactId,
    artifactTitle,
    artifactType,
    slides = [],
    sections = [],
    threads,
    isZh,
  } = params
  const sorted = [...threads].sort((a, b) => a.number - b.number)
  const isDoc =
    artifactType === 'document'
    || (artifactType === undefined && sorted.some((t) => t.anchor.kind === 'text-quote' || t.anchor.kind === 'section'))

  const header = isDoc
    ? isZh
      ? `请处理文档《${artifactTitle}》中的 ${String(sorted.length)} 条批注：`
      : `Please address ${String(sorted.length)} review comment(s) on document "${artifactTitle}":`
    : isZh
      ? `请处理幻灯片《${artifactTitle}》中的 ${String(sorted.length)} 条批注：`
      : `Please address ${String(sorted.length)} review comment(s) on "${artifactTitle}":`

  const summaryLines = sorted.map((thread) => {
    const anchor = thread.anchor
    const location =
      anchor.kind === 'text-quote' || anchor.kind === 'section'
        ? sectionPositionLabel(anchor.sectionId, sections)
        : slidePositionLabel(anchor.slideId, slides, isZh)
    const target = humanAnchorSummary(anchor, isZh)
    const body = latestUserBody(thread).replace(/\s+/g, ' ').trim()
    return `- #${String(thread.number)} [${location} · ${target}] ${body}`
  })

  const structuredEntries = sorted.map((thread) => {
    const anchor = thread.anchor
    const lines: string[] = []
    if (anchor.kind === 'text-quote') {
      lines.push(`comment_id=${thread.id} (#${String(thread.number)}) section=${anchor.sectionId} kind=text-quote`)
      lines.push(`  quote="${anchor.exact}"`)
      if (anchor.prefix || anchor.suffix) {
        lines.push(`  context="${anchor.prefix ?? ''}[${anchor.exact}]${anchor.suffix ?? ''}"`)
      }
      if (anchor.blockIndex !== undefined) {
        lines.push(`  block_index=${String(anchor.blockIndex)}`)
      }
    } else if (anchor.kind === 'section') {
      lines.push(
        `comment_id=${thread.id} (#${String(thread.number)}) section=${anchor.sectionId} kind=section${anchor.heading ? ` heading="${anchor.heading}"` : ''}`,
      )
    } else {
      lines.push(`comment_id=${thread.id} (#${String(thread.number)}) slide=${anchor.slideId} kind=${anchor.kind}`)
      if (anchor.kind === 'point') {
        lines.push(`  coords=(${String(anchor.x)}, ${String(anchor.y)})`)
        if (anchor.element) {
          const el = anchor.element
          lines.push(`  element=<${el.tag}>${el.selector ? ` selector="${el.selector}"` : ''}${el.excerpt ? ` text="${el.excerpt}"` : ''}`)
          if (el.outerHtmlSnippet) {
            lines.push(`  snippet=${el.outerHtmlSnippet}`)
          }
        }
      } else if (anchor.kind === 'area') {
        lines.push(`  box=(x:${String(anchor.x)}, y:${String(anchor.y)}, w:${String(anchor.w)}, h:${String(anchor.h)})`)
        for (const el of anchor.elements ?? []) {
          lines.push(`  element=<${el.tag}>${el.selector ? ` selector="${el.selector}"` : ''}${el.excerpt ? ` text="${el.excerpt}"` : ''}`)
        }
      }
    }
    if (thread.messages.length > 1) {
      lines.push('  thread_history:')
      for (const msg of thread.messages) {
        lines.push(`    - [${msg.author}] ${msg.body.replace(/\s+/g, ' ').trim()}`)
      }
    }
    return lines.join('\n')
  })

  const instructions = isDoc
    ? isZh
      ? '请直接用 `artifact_read` 读取受影响的 `project/sections/<id>.md` 并用 `artifact_write` 局部修改（不要另写工作区副本），改完后立刻逐条调用 `artifact_comment_reply`（处理完成设 `resolve: true`，若有疑问需确认则设 `resolve: false`）。'
      : 'Read and update only the affected `project/sections/<id>.md` files directly via `artifact_read` / `artifact_write` (do not write duplicate workspace files), then call `artifact_comment_reply` for each thread (`resolve: true` once addressed, or `resolve: false` if clarification is needed).'
    : isZh
      ? '请直接用 `artifact_read` / `artifact_write` 修改对应幻灯片（无需编写临时预览脚本或截图），改完后立刻逐条调用 `artifact_comment_reply`（处理完成设 `resolve: true`，若有疑问需确认则设 `resolve: false`）。'
      : 'Update the affected slides directly with `artifact_read` / `artifact_write` (do not run external preview or screenshot scripts), then call `artifact_comment_reply` for each thread (`resolve: true` once addressed, or `resolve: false` if clarification is needed).'

  return [
    header,
    '',
    ...summaryLines,
    '',
    `[artifact_id=${artifactId}]`,
    ...structuredEntries,
    '',
    instructions,
  ].join('\n')
}
