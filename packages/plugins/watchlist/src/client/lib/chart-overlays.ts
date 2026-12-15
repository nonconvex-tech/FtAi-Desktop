/**
 * K 线叠加对比的品种列表。分时、K 线各一份，每份分「本股」（按主股保存）与「全部股票」（全局）两套，共 4 套，
 * 只存在本机 localStorage：不分账号、不同步。每套最多 3 个（隐藏的也算），加入或挪进已满的一套时去掉那套最早加入的。
 */
export type OverlayKind = "intraday" | "kline";
export type OverlayScope = "stock" | "all";
export interface OverlayItem {
  symbol: string;
  name: string;
  hidden?: boolean | undefined;
}
interface OverlayLists {
  all: OverlayItem[];
  stocks: Record<string, OverlayItem[]>;
}
/** K 线叠加的画法，全局一份；分时只有折线。没存过就是细折线。 */
export type OverlayStyle = "line" | "candle";
export type OverlayState = Record<OverlayKind, OverlayLists> & { style?: OverlayStyle | undefined };

export const OVERLAY_LIMIT = 3;
/** 常用指数：上证指数、深证成指、创业板指、沪深 300；其他靠搜索。 */
export const COMMON_INDICES = [
  { symbol: "000001.SH", key: "sse" },
  { symbol: "399001.SZ", key: "szse" },
  { symbol: "399006.SZ", key: "chinext" },
  { symbol: "000300.SH", key: "csi300" },
] as const;

const empty = (): OverlayState => ({
  intraday: { all: [], stocks: {} },
  kline: { all: [], stocks: {} },
});

function listOf(lists: OverlayLists, scope: OverlayScope, main: string) {
  return scope === "all" ? lists.all : (lists.stocks[main] ?? []);
}
function withList(
  lists: OverlayLists,
  scope: OverlayScope,
  main: string,
  items: OverlayItem[],
): OverlayLists {
  if (scope === "all") return { ...lists, all: items };
  const stocks = { ...lists.stocks };
  if (items.length) stocks[main] = items;
  else delete stocks[main];
  return { ...lists, stocks };
}

/**
 * 加入某一套：只动这一套，已在这套里的挪到末尾，超出上限时去掉最早的。已在另一套里的不动它：
 * 「全部股票」是全局的，在一只股票上加进「本股」不能让它从别的股票上消失；同一品种画图时去重（见 resolveOverlays）。
 */
export function placeOverlay(
  state: OverlayState,
  kind: OverlayKind,
  main: string,
  scope: OverlayScope,
  item: OverlayItem,
): OverlayState {
  const lists = state[kind],
    current = listOf(lists, scope, main),
    previous = current.find((entry) => entry.symbol === item.symbol);
  const next = [
    ...current.filter((entry) => entry.symbol !== item.symbol),
    { ...item, hidden: previous?.hidden ?? item.hidden },
  ];
  return { ...state, [kind]: withList(lists, scope, main, next.slice(-OVERLAY_LIMIT)) };
}

/** 把一项从一套挪到另一套：从原来那套拿掉，再按 placeOverlay 加进另一套，隐藏状态随品种带过去。 */
export function moveOverlay(
  state: OverlayState,
  kind: OverlayKind,
  main: string,
  from: OverlayScope,
  item: OverlayItem,
): OverlayState {
  const source = listOf(state[kind], from, main).find((entry) => entry.symbol === item.symbol) ?? item;
  const removed = updateOverlay(state, kind, main, from, item.symbol, () => null);
  return placeOverlay(removed, kind, main, from === "stock" ? "all" : "stock", source);
}

export function updateOverlay(
  state: OverlayState,
  kind: OverlayKind,
  main: string,
  scope: OverlayScope,
  symbol: string,
  change: (item: OverlayItem) => OverlayItem | null,
): OverlayState {
  const items = listOf(state[kind], scope, main).flatMap((item) => {
    if (item.symbol !== symbol) return [item];
    const next = change(item);
    return next ? [next] : [];
  });
  return { ...state, [kind]: withList(state[kind], scope, main, items) };
}

/**
 * 画图用的顺序：先「全部股票」后「本股」，各按加入顺序；去掉主股自己和重复的品种。颜色按这个顺序取，隐藏的也占色。
 */
export function resolveOverlays(
  state: OverlayState,
  kind: OverlayKind,
  main: string,
): Array<OverlayItem & { scope: OverlayScope }> {
  const seen = new Set([main]);
  return (["all", "stock"] as const).flatMap((scope) =>
    listOf(state[kind], scope, main).flatMap((item) => {
      if (seen.has(item.symbol)) return [];
      seen.add(item.symbol);
      return [{ ...item, scope }];
    }),
  );
}

const STORAGE_KEY = "ftai.watchlist-chart-overlays";

function parse(raw: string | null): OverlayState {
  try {
    const value = raw ? (JSON.parse(raw) as Partial<OverlayState>) : null;
    // 本机存档可能被改坏或来自别的版本：两份列表的结构不对就整份作废，免得渲染时读到非数组。
    const valid = (lists: unknown) =>
      !!lists &&
      Array.isArray((lists as OverlayLists).all) &&
      typeof (lists as OverlayLists).stocks === "object" &&
      (lists as OverlayLists).stocks !== null &&
      Object.values((lists as OverlayLists).stocks).every(Array.isArray);
    return value && valid(value.intraday) && valid(value.kline) ? (value as OverlayState) : empty();
  } catch {
    return empty();
  }
}

/** 本机一份，自选页与小窗共用；写入后通知订阅者，其他窗口的改动经 storage 事件同步。 */
export function createOverlayStore(storage: Storage | undefined = globalThis.localStorage) {
  let state = parse(storage?.getItem(STORAGE_KEY) ?? null);
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach((listener) => listener());
  const onStorage = (event: StorageEvent) => {
    if (event.key !== STORAGE_KEY) return;
    state = parse(event.newValue);
    notify();
  };
  return {
    getSnapshot: () => state,
    subscribe(listener: () => void) {
      if (!listeners.size) globalThis.addEventListener?.("storage", onStorage);
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (!listeners.size) globalThis.removeEventListener?.("storage", onStorage);
      };
    },
    update(change: (state: OverlayState) => OverlayState) {
      state = change(state);
      try {
        storage?.setItem(STORAGE_KEY, JSON.stringify(state));
      } catch {
        // 存不下时这次会话照常生效，只是重启后丢失。
      }
      notify();
    },
  };
}
export const overlayStore = createOverlayStore();
