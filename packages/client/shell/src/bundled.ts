/**
 * 随应用分发的界面：清单与产物都是主进程直接提供的静态文件（scripts/lib/ui-bundle.mjs 生成），每个插件单独一块。应用自己的两行
 * 总在，不等宿主；一方插件要不要启用由宿主说（rust-source.ts），这里只知道它们在哪里。
 */
import type { EngineRow } from './rust-source.ts'
import type { Graph, GraphRow } from './graph.ts'

export interface Bundled {
  /** 开发版：产物会换，隔一会儿重读清单。 */
  readonly watch: boolean
  readonly rows: ReadonlyMap<string, GraphRow>
}

const MANIFEST = 'assets/plugins.json'
const WATCH_INTERVAL_MS = 1_000

interface ManifestRow { id: string; url: string; rev: string; external: string[]; core: boolean }

export function parseBundled(text: string): Bundled {
  const { watch, rows } = JSON.parse(text) as { watch: boolean; rows: ManifestRow[] }
  return {
    watch,
    rows: new Map(rows.map(({ core, ...row }) => [row.id, { ...row, url: `${row.url}?rev=${row.rev}`, role: core ? 'core' : 'bundled' }])),
  }
}

/** 应用自己的行：不用问宿主就能先装上。 */
export function coreGraph(bundled: Bundled): Graph {
  return { rows: [...bundled.rows.values()].filter(row => row.role === 'core') }
}

/**
 * 整张启动图：应用自己的行在前，其余照宿主给的顺序，一方插件的产物从清单里找。
 * @returns 图，与宿主启用了而清单里没有的插件（两边不是同一次构建）。
 */
export function composeGraph(bundled: Bundled, engine: readonly EngineRow[]): { graph: Graph; missing: string[] } {
  const rows = [...coreGraph(bundled).rows]
  const missing: string[] = []
  for (const row of engine) {
    if (!('bundled' in row)) {
      rows.push(row)
      continue
    }
    const found = bundled.rows.get(row.id)
    if (found === undefined) missing.push(row.id)
    else if (found.role !== 'core') rows.push(found)
  }
  return { graph: { rows }, missing }
}

export async function loadBundled(): Promise<Bundled> {
  const response = await fetch(MANIFEST)
  if (!response.ok) throw new Error(`${MANIFEST}: ${String(response.status)}`)
  return parseBundled(await response.text())
}

/** 开发版：清单变了就给出新的。读不到时（正在重新生成）下一轮再读。 */
export function watchBundled(onChange: (bundled: Bundled) => void): void {
  let last: string | undefined
  const poll = async (): Promise<void> => {
    try {
      const response = await fetch(MANIFEST)
      const text = await response.text()
      if (response.ok && text !== last) {
        const first = last === undefined
        last = text
        if (!first) onChange(parseBundled(text))
      }
    } catch (error) {
      console.warn('shell:', error)
    }
    setTimeout(() => void poll(), WATCH_INTERVAL_MS)
  }
  void poll()
}
