import type { ArtifactCommentAnchor, ArtifactCommentThread, SlideItemInfo } from '../types.ts'

export interface FormatCommentDispatchParams {
  readonly artifactId: string
  readonly artifactTitle: string
  readonly slides: readonly SlideItemInfo[]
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

function humanAnchorSummary(anchor: ArtifactCommentAnchor, isZh: boolean): string {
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
 * 构造发送给对话 AI 的批注修改消息：
 * 上半部分是干净直观的人类可读清单，下半部分附结构化定位上下文（artifact_id、comment_id、坐标、DOM 片段），
 * 引导 AI 修改完对应幻灯片后逐条调用 `artifact_comment_reply(..., resolve: true)` 完成闭环。
 */
export function formatCommentsForChatDispatch(params: FormatCommentDispatchParams): string {
  const { artifactId, artifactTitle, slides, threads, isZh } = params
  const sorted = [...threads].sort((a, b) => a.number - b.number)

  const header = isZh
    ? `请处理幻灯片《${artifactTitle}》中的 ${String(sorted.length)} 条批注：`
    : `Please address ${String(sorted.length)} review comment(s) on "${artifactTitle}":`

  const summaryLines = sorted.map((thread) => {
    const page = slidePositionLabel(thread.anchor.slideId, slides, isZh)
    const target = humanAnchorSummary(thread.anchor, isZh)
    const body = latestUserBody(thread).replace(/\s+/g, ' ').trim()
    return `- #${String(thread.number)} [${page} · ${target}] ${body}`
  })

  const structuredEntries = sorted.map((thread) => {
    const anchor = thread.anchor
    const lines: string[] = [
      `comment_id=${thread.id} (#${String(thread.number)}) slide=${anchor.slideId} kind=${anchor.kind}`,
    ]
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
    if (thread.messages.length > 1) {
      lines.push('  thread_history:')
      for (const msg of thread.messages) {
        lines.push(`    - [${msg.author}] ${msg.body.replace(/\s+/g, ' ').trim()}`)
      }
    }
    return lines.join('\n')
  })

  const instructions = isZh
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
