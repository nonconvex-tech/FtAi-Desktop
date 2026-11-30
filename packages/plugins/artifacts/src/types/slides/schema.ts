import type { SlideAspect, SlideItemInfo, SlidesDeckConfig, SlideSectionGroup } from '../../types.ts'

export const SLIDE_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/

export interface ParsedDeckResult {
  readonly ok: true
  readonly deck: SlidesDeckConfig
}

export interface ParsedDeckError {
  readonly ok: false
  readonly errors: readonly string[]
}

/** 校验并规范化 `project/deck.json`，不引入外部运行时依赖，确保错误提示对模型清晰可执行。 */
export function parseDeckJson(rawText: string): ParsedDeckResult | ParsedDeckError {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch (error) {
    return {
      ok: false,
      errors: [`Invalid JSON in project/deck.json: ${error instanceof Error ? error.message : String(error)}`],
    }
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, errors: ['project/deck.json root must be a JSON object'] }
  }

  const obj = parsed as Record<string, unknown>
  const errors: string[] = []

  if (obj.v !== undefined && obj.v !== 1) {
    errors.push('project/deck.json field "v" must be 1')
  }

  const title = typeof obj.title === 'string' && obj.title.trim() ? obj.title.trim() : 'Untitled Deck'

  let aspect: SlideAspect = '16:9'
  if (obj.aspect !== undefined) {
    if (obj.aspect === '16:9' || obj.aspect === '4:3') {
      aspect = obj.aspect
    } else {
      errors.push('project/deck.json field "aspect" must be "16:9" or "4:3"')
    }
  }

  const order: string[] = []
  if (obj.order !== undefined) {
    if (!Array.isArray(obj.order)) {
      errors.push('project/deck.json field "order" must be an array of slide IDs')
    } else {
      const seen = new Set<string>()
      for (const item of obj.order) {
        if (typeof item !== 'string' || !SLIDE_ID_PATTERN.test(item)) {
          errors.push(`Invalid slide id in order: ${JSON.stringify(item)} (must match ^[A-Za-z0-9_-]{1,64}$)`)
          continue
        }
        if (seen.has(item)) {
          errors.push(`Duplicate slide id in order: "${item}"`)
          continue
        }
        seen.add(item)
        order.push(item)
      }
    }
  }

  let cover: string | undefined
  if (obj.cover !== undefined) {
    if (typeof obj.cover !== 'string' || !SLIDE_ID_PATTERN.test(obj.cover)) {
      errors.push('project/deck.json field "cover" must be a valid slide ID')
    } else {
      cover = obj.cover
    }
  }

  const sections: SlideSectionGroup[] = []
  if (obj.sections !== undefined) {
    if (!Array.isArray(obj.sections)) {
      errors.push('project/deck.json field "sections" must be an array of { id, title, start }')
    } else {
      for (const entry of obj.sections) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
          errors.push('Each entry in "sections" must be an object')
          continue
        }
        const rec = entry as Record<string, unknown>
        if (typeof rec.id !== 'string' || !rec.id.trim()) {
          errors.push('Each section must have a non-empty string "id"')
          continue
        }
        if (typeof rec.title !== 'string' || !rec.title.trim()) {
          errors.push(`Section "${rec.id}" must have a non-empty string "title"`)
          continue
        }
        if (typeof rec.start !== 'string' || !SLIDE_ID_PATTERN.test(rec.start)) {
          errors.push(`Section "${rec.id}" must have a valid slide ID in "start"`)
          continue
        }
        sections.push({
          id: rec.id.trim(),
          title: rec.title.trim(),
          start: rec.start,
        })
      }
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors }
  }

  return {
    ok: true,
    deck: {
      v: 1,
      title,
      aspect,
      order,
      ...(cover ? { cover } : {}),
      sections,
    },
  }
}

/** 从幻灯片 `<section>` HTML 中提取 `<aside>...</aside>` 演讲者纯文本备注。 */
export function extractSpeakerNotes(slideHtml: string): string {
  const matches = [...slideHtml.matchAll(/<aside\b[^>]*>([\s\S]*?)<\/aside>/gi)]
  if (matches.length === 0) return ''
  const raw = matches[matches.length - 1]![1] ?? ''
  return raw
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>\s*<p\b[^>]*>/gi, '\n\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim()
}

/** 从项目文件路径中提取 `project/slides/<id>.html` 对应的 slide ID。 */
export function slideIdFromProjectPath(projectPath: string): string | null {
  const match = /^project\/slides\/([A-Za-z0-9_-]{1,64})\.html$/.exec(projectPath)
  return match ? match[1]! : null
}

/**
 * 计算按播放顺序排列的完整幻灯片列表：
 * `deck.order` 指定的页面排在前面（即使文件尚未写入也保留骨架占位，支持流式逐页点亮）；
 * 磁盘上已存在但未列于 `order` 的幻灯片自动排在末尾。
 */
export function resolveOrderedSlides(
  deck: SlidesDeckConfig | null,
  projectFiles: ReadonlyMap<string, string>,
  updatedAtByPath?: ReadonlyMap<string, string>,
): SlideItemInfo[] {
  const existingById = new Map<string, { path: string; html: string }>()
  for (const [path, html] of projectFiles) {
    const id = slideIdFromProjectPath(path)
    if (id) existingById.set(id, { path, html })
  }

  const sectionByStart = new Map<string, string>()
  for (const sec of deck?.sections ?? []) {
    sectionByStart.set(sec.start, sec.title)
  }

  const orderedIds: string[] = []
  const seen = new Set<string>()
  for (const id of deck?.order ?? []) {
    if (!seen.has(id)) {
      seen.add(id)
      orderedIds.push(id)
    }
  }
  const extraIds = [...existingById.keys()].filter((id) => !seen.has(id)).sort()
  orderedIds.push(...extraIds)

  return orderedIds.map((id) => {
    const found = existingById.get(id)
    const sectionTitle = sectionByStart.get(id)
    const updatedAt = found ? updatedAtByPath?.get(found.path) : undefined
    return {
      id,
      exists: Boolean(found),
      notes: found ? extractSpeakerNotes(found.html) : '',
      ...(sectionTitle ? { sectionTitle } : {}),
      ...(updatedAt ? { updatedAt } : {}),
    }
  })
}
