/** 单测用的内存存储：与存储域同形的最小实现。 */
import { DOMAIN, type Store } from '../src/store.ts'

export function memoryStore(): Store {
  let global = DOMAIN.global.initial
  const tables = new Map<string, Map<string, unknown>>()
  const table = (name: string) => {
    let rows = tables.get(name)
    if (!rows) tables.set(name, rows = new Map())
    return {
      get: (key: string) => rows!.get(key),
      entries: () => new Map(rows).entries(),
      keys: () => new Map(rows).keys(),
      get size() { return rows!.size },
      put: async (key: string, value: unknown) => { rows!.set(key, value) },
      delete: async (key: string) => rows!.delete(key),
      // 同真的存储：排到这一步才读旧值
      update: async (key: string, fn: (value: unknown) => unknown) => { await null; const next = fn(rows!.get(key)); rows!.set(key, next); return next },
    }
  }
  return {
    name: DOMAIN.name,
    global: { get: () => global, set: async (value: typeof global) => { global = value } },
    table,
    close: async () => {},
  } as unknown as Store
}
