/**
 * 更新说明的挑选：按当前界面语言与是否内部用户。
 * @module @ftai/plugin-update/client/release-notes
 */
import type { MessageLocale } from '@ftai/plugin-sdk/features'

// Tauri updater 的 manifest 只有一个 notes 字符串，因此发布流水线额外写入
// notesLocalized（对外说明，内部条目已过滤）与 notesLocalizedInternal（含内部条目）。
// 插件会把整份 manifest 原样透传到 update.rawJson，这里按当前界面语言与用户身份取用。
const FALLBACK_LOCALE: MessageLocale = 'zh-CN'

function readLocalizedNotes(rawJson: unknown, locale: string, field: string): string {
  if (typeof rawJson !== 'object' || rawJson === null) return ''
  const localized = (rawJson as Record<string, unknown>)[field]
  if (typeof localized !== 'object' || localized === null) return ''
  const value = (localized as Record<string, unknown>)[locale]
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * 选出要展示的更新说明。
 *
 * - includeInternal 为 false：只取对外说明（notesLocalized），内部条目不会出现。
 * - includeInternal 为 true：优先取含内部条目的说明（notesLocalizedInternal），
 *   旧 manifest 没有该字段时回落到对外说明。
 *
 * 语言优先级：当前语言 → 兜底语言 → manifest 的 notes 字段（兼容历史发布）。
 */
export function pickReleaseNotes(
  rawJson: unknown,
  body: string | undefined,
  locale: MessageLocale,
  includeInternal = false,
): string {
  const fields = includeInternal
    ? ['notesLocalizedInternal', 'notesLocalized']
    : ['notesLocalized']

  for (const field of fields) {
    const notes = readLocalizedNotes(rawJson, locale, field)
      || readLocalizedNotes(rawJson, FALLBACK_LOCALE, field)
    if (notes) return notes
  }

  return body?.trim() || ''
}

/**
 * 选出「已更新到 vX.Y.Z」弹窗的更新说明：
 * 1. 优先使用构建期固化在当前版本包里的 CHANGELOG 说明（前提是卡片版本与当前运行版本一致），
 *    确保手动装包、开发版、跨版本升级或静默重启都能 100% 展示真实双语/内部说明；
 * 2. 若当前构建未随包固化说明（如开源自编译构建），再回退到重启前缓存的离线说明。
 */
export function resolvePostUpdateReleaseNotes(
  notice: { readonly version: string; readonly releaseNotes?: string | null; readonly rawJson?: unknown } | null,
  currentVersion: string,
  bundledReleaseNotes: unknown,
  locale: MessageLocale,
  includeInternal = false,
): string {
  if (!notice) return ''
  if (notice.version === currentVersion && bundledReleaseNotes) {
    const bundled = pickReleaseNotes(bundledReleaseNotes, undefined, locale, includeInternal)
    if (bundled) return bundled
  }
  return pickReleaseNotes(notice.rawJson, notice.releaseNotes ?? undefined, locale, includeInternal)
}
