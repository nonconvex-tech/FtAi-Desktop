import type {
  DataSourceCatalog,
  DataSourceCatalogNode,
  DataSourceEnablement,
  DataSourceSummary,
} from '@/services/data-sources.service'
import type { DataSourceSelection } from '@/types'

export function sourceSelection(
  source: DataSourceSummary,
  enablement: Record<string, DataSourceEnablement>,
): DataSourceSelection | null {
  const setting = enablement[source.id]
  if (!source.supported || setting?.enabled === false) return null
  const disabled = new Set(setting?.disabledCategoryIds ?? [])
  const remaining = source.categories
    .filter((category) => !disabled.has(category.id))
    .map((category) => category.id)
  if (remaining.length === source.categories.length)
    return { sourceId: source.id }
  return remaining.length
    ? { sourceId: source.id, categoryIds: remaining }
    : null
}

/** 会话勾选与设置页范围取交集；只投影有效项，不改写用户原始草稿。 */
export function effectiveDataSelections(
  sources: readonly DataSourceSummary[],
  enablement: Record<string, DataSourceEnablement>,
  selections: readonly DataSourceSelection[],
): DataSourceSelection[] {
  return selections.flatMap((selection) => {
    const source = sources.find(
      (candidate) => candidate.id === selection.sourceId,
    )
    const allowed = source && sourceSelection(source, enablement)
    if (!allowed) return []
    if (!selection.categoryIds) return [allowed]
    const ids = selection.categoryIds.filter(
      (id) =>
        source!.categories.some((category) => category.id === id) &&
        (!allowed.categoryIds || allowed.categoryIds.includes(id)),
    )
    return ids.length ? [{ sourceId: source!.id, categoryIds: ids }] : []
  })
}

export interface DataMention {
  kind: 'source' | 'category' | 'item'
  sourceId: string
  nodeId?: string
  label: string
  subtitle: string
}
export function dataMentions(
  sources: readonly DataSourceSummary[],
  enablement: Record<string, DataSourceEnablement>,
  catalogs: Record<string, DataSourceCatalog>,
  query: string,
  name: (source: DataSourceSummary) => string,
  t: (key: string, params: Record<string, unknown>) => string,
): DataMention[] {
  const result: DataMention[] = [],
    needle = query.toLowerCase().trim()
  function collect(
    nodes: readonly DataSourceCatalogNode[],
    sourceId: string,
    parent: string,
  ) {
    for (const node of nodes) {
      if (result.length >= 16) return
      if (node.kind === 'item') {
        if (`${node.title} ${node.id}`.toLowerCase().includes(needle))
          result.push({
            kind: 'item',
            sourceId,
            nodeId: node.id,
            label: node.title,
            subtitle: parent,
          })
      } else collect(node.children ?? [], sourceId, `${parent} / ${node.title}`)
    }
  }
  for (const source of sources) {
    const allowed = sourceSelection(source, enablement)
    if (!allowed) continue
    const label = name(source),
      visible = new Set(
        allowed.categoryIds ?? source.categories.map((category) => category.id),
      )
    if (!needle || `${label} ${source.id}`.toLowerCase().includes(needle))
      result.push({
        kind: 'source',
        sourceId: source.id,
        label,
        subtitle: t('chat.composer.dataMentionSourceMeta', {
          count: source.totalItemCount,
        }),
      })
    if (!needle) continue
    for (const category of source.categories)
      if (
        visible.has(category.id) &&
        category.title.toLowerCase().includes(needle)
      )
        result.push({
          kind: 'category',
          sourceId: source.id,
          nodeId: category.id,
          label: category.title,
          subtitle: t('chat.composer.dataMentionCategoryMeta', {
            source: label,
            count: category.itemCount,
          }),
        })
    for (const root of catalogs[source.id]?.roots ?? []) {
      if (root.kind === 'item') {
        if (!allowed.categoryIds) collect([root], source.id, label)
      } else if (visible.has(root.id))
        collect(root.children ?? [], source.id, `${label} / ${root.title}`)
    }
  }
  return result.slice(0, 8)
}
