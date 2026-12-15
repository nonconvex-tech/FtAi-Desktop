import type { StockChartDrawing, StockChartDrawingChange } from "@ftai/plugin-sdk/app";
import { stockChartDrawingLimits } from "@ftai/plugin-sdk/stock-chart";

const HISTORY_LIMIT = 40;
type List = StockChartDrawing[];
type Change = "undo" | "redo" | ((current: readonly StockChartDrawing[]) => List);

function sameDrawing(left: StockChartDrawing, right: StockChartDrawing): boolean {
  return (
    left === right ||
    (left.id === right.id &&
      left.tool === right.tool &&
      left.locked === right.locked &&
      left.text === right.text &&
      left.style?.color === right.style?.color &&
      left.points.length === right.points.length &&
      left.points.every(
        (point, index) =>
          point.timeMillis === right.points[index]?.timeMillis &&
          point.price === right.points[index]?.price,
      ))
  );
}

/**
 * 把图表组件回传的整份列表折算成单笔增量变更（用于失败写入后重放乐观队列时只应用本次编辑）。
 * 编辑态（`move`）通过与当前快照对比定位发生变更的图形，再兜底 `selectedDrawingId`：
 * 中文输入法合成期间点击画布空白处会先清空选中态、随后才触发提交，不能只依赖 `selectedDrawingId`。
 */
export function chartDrawingChange(
  current: readonly StockChartDrawing[],
  selectedDrawingId: string | null,
  next: readonly StockChartDrawing[],
  reason: StockChartDrawingChange,
): ((items: readonly StockChartDrawing[]) => StockChartDrawing[]) | null {
  if (reason === "create") {
    const added = next.at(-1);
    return added ? items => [...items, added] : null;
  }
  if (reason === "remove") {
    const ids = new Set(next.map(item => item.id));
    const removed = current.find(item => !ids.has(item.id));
    return removed ? items => items.filter(item => item.id !== removed.id) : null;
  }
  const byId = new Map(current.map(item => [item.id, item]));
  const changed =
    next.find(item => {
      const previous = byId.get(item.id);
      return previous !== undefined && !sameDrawing(previous, item);
    }) ?? (selectedDrawingId ? next.find(item => item.id === selectedDrawingId) : undefined);
  return changed ? items => items.map(item => item.id === changed.id ? changed : item) : null;
}
interface History {
  current: List;
  past: List[];
  future: List[];
}
interface DrawingState extends History {
  status: "idle" | "loading" | "ready" | "error";
  selectedDrawingId: string | null;
}
const EMPTY: DrawingState = {
  status: "idle", current: [], past: [], future: [], selectedDrawingId: null,
};

function changeDrawings(history: History, change: Change): History {
  const { current, past, future } = history;
  if (change === "undo")
    return past.length ? { current: past.at(-1)!, past: past.slice(0, -1), future: [...future, current] } : history;
  if (change === "redo")
    return future.length ? { current: future.at(-1)!, past: [...past, current], future: future.slice(0, -1) } : history;
  const next = change(current);
  if (next.length > stockChartDrawingLimits.perSymbol || (next.length === current.length && next.every((item, i) => item === current[i])))
    return history;
  return { current: next, past: [...past.slice(1 - HISTORY_LIMIT), current], future: [] };
}

export function createDrawingStore(api: {
  load(symbol: string): Promise<List>;
  save(symbol: string, drawings: List): Promise<void>;
}) {
  type Job = { change: Change; resolve: (saved: boolean | null) => void };
  interface Entry {
    state: DrawingState;
    committed: History;
    jobs: Job[];
  }
  const entries = new Map<string, Entry>();
  const listeners = new Set<() => void>();
  let disposed = false;
  const notify = () => { for (const listener of listeners) listener(); };
  function entry(symbol: string) {
    let value = entries.get(symbol);
    if (!value) {
      value = { state: EMPTY, committed: EMPTY, jobs: [] };
      entries.set(symbol, value);
    }
    return value;
  }
  function publish(value: Entry, history: History, id = value.state.selectedDrawingId) {
    const { current, past, future } = history;
    value.state = { current, past, future, status: "ready", selectedDrawingId: current.some(item => item.id === id) ? id : null };
    notify();
  }
  async function flush(symbol: string, value: Entry) {
    // 失败只撤销这一笔，再在最后一次落盘的状态上重放其后的乐观修改。
    while (!disposed && value.jobs.length) {
      const job = value.jobs[0]!;
      const next = changeDrawings(value.committed, job.change);
      let saved = true;
      try {
        if (next !== value.committed) {
          await api.save(symbol, next.current);
          value.committed = next;
        }
      } catch {
        saved = false;
      }
      value.jobs.shift();
      if (!disposed) publish(value, value.jobs.reduce(
        (history, pending) => changeDrawings(history, pending.change), value.committed,
      ));
      job.resolve(saved);
    }
  }
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    snapshot(symbol: string) { return entries.get(symbol)?.state ?? EMPTY; },
    async load(symbol: string) {
      const value = entry(symbol);
      if (disposed || value.state.status === "ready" || value.state.status === "loading") return;
      value.state = { ...EMPTY, status: "loading" };
      notify();
      try {
        const current = await api.load(symbol);
        if (disposed) return;
        value.committed = { current, past: [], future: [] };
        publish(value, value.committed);
      } catch {
        if (disposed) return;
        value.state = { ...EMPTY, status: "error" };
        notify();
      }
    },
    select(symbol: string, selectedDrawingId: string | null) {
      const value = entry(symbol);
      if (disposed || value.state.status !== "ready" || value.state.selectedDrawingId === selectedDrawingId) return;
      publish(value, value.state, selectedDrawingId);
    },
    // true 已落盘，false 落盘失败已回滚，null 没有执行（已释放或图形还没加载好），调用方不提示。
    apply(symbol: string, change: Change): Promise<boolean | null> {
      const value = entry(symbol);
      if (disposed || value.state.status !== "ready") return Promise.resolve(null);
      const next = changeDrawings(value.state, change);
      if (next === value.state) return Promise.resolve(true);
      return new Promise(resolve => {
        value.jobs.push({ change, resolve });
        publish(value, next);
        if (value.jobs.length === 1) void flush(symbol, value);
      });
    },
    /**
     * 不进撤销历史地改写每一份图形（复权换算补比例这类数据迁移）：历史里的各份一起改，撤销、重做后也是迁移过的。
     * 有编辑在落盘时不改，等下次显示再迁；落盘失败也只是下次再迁一次。
     */
    rewrite(symbol: string, change: (item: StockChartDrawing) => StockChartDrawing) {
      const value = entries.get(symbol);
      if (disposed || !value || value.state.status !== "ready" || value.jobs.length) return;
      const map = (list: List) => list.map(change);
      const next = { current: map(value.committed.current), past: value.committed.past.map(map), future: value.committed.future.map(map) };
      value.committed = next;
      publish(value, next);
      void api.save(symbol, next.current).catch(() => undefined);
    },
    dispose() {
      disposed = true;
      for (const value of entries.values()) for (const job of value.jobs) job.resolve(null);
      entries.clear();
      listeners.clear();
    },
  };
}
