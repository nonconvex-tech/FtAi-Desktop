/**
 * Agent 操作页面用的 ref 表。
 *
 * ref 由一次 snapshot 分配、作用域限定在单个标签，导航之后整批作废。
 * 失效一律返回明确错误码，不做模糊匹配、不猜测：猜错的代价是点到另一个元素上，
 * 而模型无从分辨自己点错了。
 */

export interface BrowserRefEntry {
  /** 不带 `@` 前缀的裸 ref，如 `e1`。 */
  ref: string;
  backendDOMNodeId: number;
  role: string;
  name: string;
}

export interface BrowserRefTable {
  tabId: string;
  /** 每次导航或标签切换自增，用于整批作废旧 ref。 */
  generation: number;
  entries: ReadonlyMap<string, BrowserRefEntry>;
}

export type BrowserRefLookup =
  | { ok: true; entry: BrowserRefEntry }
  | { ok: false; code: "no-snapshot" | "unknown-ref" | "wrong-tab" };

export function createRefTable(
  tabId: string,
  generation: number,
  entries: readonly BrowserRefEntry[],
): BrowserRefTable {
  const map = new Map<string, BrowserRefEntry>();
  for (const entry of entries) map.set(entry.ref, entry);
  return { tabId, generation, entries: map };
}

/**
 * 模型给的 ref 可能带 `@` 前缀，也可能来自另一个标签或上一次 snapshot。
 * 三种失败分别对应：从未 snapshot、ref 不存在（含导航后整批作废）、拿错标签。
 *
 * 标签校验放在查表之前：ref 名字在各标签之间会重复，先查表就会把「拿错标签」
 * 误报成「ref 不存在」，模型据此去重新 snapshot 错误的标签，越走越偏。
 */
export function lookupRef(
  table: BrowserRefTable | null,
  tabId: string,
  ref: string,
): BrowserRefLookup {
  if (!table) return { ok: false, code: "no-snapshot" };
  if (table.tabId !== tabId) return { ok: false, code: "wrong-tab" };
  const normalized = ref.startsWith("@") ? ref.slice(1) : ref;
  const entry = table.entries.get(normalized);
  if (!entry) return { ok: false, code: "unknown-ref" };
  return { ok: true, entry };
}

export function invalidateRefTable(table: BrowserRefTable): BrowserRefTable {
  return {
    tabId: table.tabId,
    generation: table.generation + 1,
    entries: new Map(),
  };
}
