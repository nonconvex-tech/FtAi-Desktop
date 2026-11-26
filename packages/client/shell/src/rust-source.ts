/**
 * 启动图的来源：Rust 宿主组合的界面插件——应用的两行、随应用分发的一方插件与插件目录里的第三方插件，
 * 界面一半随插件的开关与装卸进出（docs/rust-host/architecture.md 第 4 步，宿主侧见 apps/rust-host/crates/plugin-host/src/client.rs）。
 * 经页面来源上的 `client/events` 取，主进程带上令牌转发给 Rust 宿主：连上即推当前的整图，之后每次变化都推整图，
 * 换代就是 revision 变了的整图，没有单独的重建帧。
 */
import type { Graph, GraphRow } from './graph.ts'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/** 解析一帧（`graph` 事件的数据）。 */
export function parseRustGraph(data: string): Graph {
  const value: unknown = JSON.parse(data)
  if (!isRecord(value) || !Array.isArray(value.rows)) throw new Error(`client/events: invalid graph ${data}`)
  const rows = value.rows.map((row: unknown): GraphRow => {
    if (
      !isRecord(row) || typeof row.id !== 'string' || typeof row.url !== 'string' || typeof row.rev !== 'string'
      || !Array.isArray(row.external) || !row.external.every(item => typeof item === 'string')
      || (row.optional !== undefined && typeof row.optional !== 'boolean')
    ) {
      throw new Error(`client/events: invalid row ${JSON.stringify(row)}`)
    }
    const external = row.external as string[]
    return row.optional === true ? { id: row.id, url: row.url, rev: row.rev, external, optional: true } : { id: row.id, url: row.url, rev: row.rev, external }
  })
  return { rows }
}

/** 订阅 Rust 宿主的启动图（地址相对页面）。返回取消订阅。 */
export function watchRustGraph(onGraph: (graph: Graph) => void): () => void {
  const source = new EventSource('client/events')
  source.addEventListener('graph', event => {
    let graph: Graph
    try {
      graph = parseRustGraph(String(event.data))
    } catch (error) {
      console.error('shell:', error)
      return
    }
    onGraph(graph)
  })
  return () => {
    source.close()
  }
}
