/**
 * 公告接口的响应解析（界面管解析，宿主原样返回 JSON）。
 * @module @ftai/plugin-announcement/client/announcement
 */
import type { JsonValue } from './host-types.ts'

export type AnnouncementDisplayType = 'banner' | 'modal'
export type AnnouncementSeverity = 'info' | 'warning' | 'critical'

export interface Announcement {
  id: string
  title: string
  /** 受限的 Markdown 子集，经应用的 MarkdownView 统一 sanitize 后显示。 */
  content: string
  displayType: AnnouncementDisplayType
  severity: AnnouncementSeverity
  ctaLabel: string | null
  ctaUrl: string | null
  /** 横幅能不能关；弹窗总能关。 */
  dismissible: boolean
}

const DISPLAY_TYPES: readonly string[] = ['banner', 'modal'] satisfies AnnouncementDisplayType[]
const SEVERITIES: readonly string[] = ['info', 'warning', 'critical'] satisfies AnnouncementSeverity[]

function optionalText(value: JsonValue | undefined): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

/**
 * 解析当前公告的列表，顺序照旧（服务端已按 priority 降序）。形状不对的条目丢掉，不让一条坏数据挡住其余的。
 * @param payload - `GET /api/v1/desktop/announcements/active` 的响应体。
 */
export function parseAnnouncements(payload: JsonValue): Announcement[] {
  if (!Array.isArray(payload)) return []
  return payload.flatMap((item) => {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return []
    const { id, title, content, display_type: displayType, severity, cta_label: ctaLabel, cta_url: ctaUrl, dismissible } = item
    if (typeof id !== 'string' || id.length === 0 || typeof title !== 'string' || typeof content !== 'string') return []
    if (typeof displayType !== 'string' || !DISPLAY_TYPES.includes(displayType)) return []
    if (typeof severity !== 'string' || !SEVERITIES.includes(severity)) return []
    return [{
      id,
      title,
      content,
      displayType: displayType as AnnouncementDisplayType,
      severity: severity as AnnouncementSeverity,
      ctaLabel: optionalText(ctaLabel),
      ctaUrl: optionalText(ctaUrl),
      dismissible: dismissible === true,
    }]
  })
}
