/**
 * 宿主说的那部分启动图：启用了哪些一方插件（产物随应用分发，只给包名，见 bundled.ts），装了哪些第三方插件（产物也由宿主提供）。
 * 宿主侧见 apps/rust-host/crates/plugin-host/src/client.rs。经页面来源上的 `client/events` 取，主进程带上令牌转发给 Rust 宿主：
 * 连上即推当前的整图，之后每次变化都推整图，换代就是 revision 变了的整图，没有单独的重建帧。
 */
import type { GraphRow } from './graph.ts'

export type EngineRow = { readonly id: string; readonly bundled: true } | GraphRow

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/** 解析一帧（`graph` 事件的数据）。 */
export function parseEngineRows(data: string): EngineRow[] {
  const value: unknown = JSON.parse(data)
  if (!isRecord(value) || !Array.isArray(value.rows)) throw new Error(`client/events: invalid graph ${data}`)
  return value.rows.map((row: unknown): EngineRow => {
    if (isRecord(row) && typeof row.id === 'string') {
      if (row.bundled === true) return { id: row.id, bundled: true }
      const { id, url, rev, external } = row
      if (typeof url === 'string' && typeof rev === 'string' && Array.isArray(external) && external.every(item => typeof item === 'string')) {
        return { id, url, rev, external, role: 'installed' }
      }
    }
    throw new Error(`client/events: invalid row ${JSON.stringify(row)}`)
  })
}

/** 订阅 Rust 宿主的启动图（地址相对页面）。返回取消订阅。 */
export function watchEngineRows(onRows: (rows: EngineRow[]) => void): () => void {
  const source = new EventSource('client/events')
  source.addEventListener('graph', event => {
    let rows: EngineRow[]
    try {
      rows = parseEngineRows(String(event.data))
    } catch (error) {
      console.error('shell:', error)
      return
    }
    onRows(rows)
  })
  return () => {
    source.close()
  }
}
