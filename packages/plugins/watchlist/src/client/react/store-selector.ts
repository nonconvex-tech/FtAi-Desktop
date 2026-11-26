import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";

export interface ExternalStore<S> {
  subscribe(listener: () => void): () => void;
  getSnapshot(): S;
}

/**
 * 只订阅快照里选出的一部分：快照换了但选出的值按 isEqual 没变时返回上一次的值，组件不重渲染。
 * 行情每批都会换一份运行时快照，整份订阅会让所有挂着的组件每批都重渲染一遍，所以组件一律按需选取。
 * 与 use-sync-external-store 的 withSelector 同一做法：selector 可以写成内联函数（每次渲染都换），
 * 换了 selector 时先拿已提交的值比较，相等仍沿用旧引用。
 */
export function useStoreSelector<S, T>(
  store: ExternalStore<S>,
  selector: (snapshot: S) => T,
  isEqual: (a: T, b: T) => boolean = Object.is,
): T {
  // 已提交的选取值：新 selector 的首次结果与它相等时沿用旧引用，下游的 memo 与依赖数组不失效。
  const committed = useRef<{ value: T } | null>(null);
  const getSelection = useMemo(() => {
    let memo: { snapshot: S; value: T } | null = null;
    return () => {
      const snapshot = store.getSnapshot();
      if (memo && Object.is(memo.snapshot, snapshot)) return memo.value;
      const next = selector(snapshot);
      const previous = memo ?? committed.current;
      const value = previous && isEqual(previous.value, next) ? previous.value : next;
      memo = { snapshot, value };
      return value;
    };
  }, [store, selector, isEqual]);
  const value = useSyncExternalStore(store.subscribe, getSelection);
  useEffect(() => {
    committed.current = { value };
  }, [value]);
  return value;
}

/** 一层浅比较：对象逐键 Object.is，选取多个字段时用。 */
export function shallowEqual<T>(a: T, b: T): boolean {
  if (Object.is(a, b)) return true;
  if (
    typeof a !== "object" ||
    typeof b !== "object" ||
    a === null ||
    b === null
  )
    return false;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every(
    (key) =>
      Object.prototype.hasOwnProperty.call(b, key) &&
      Object.is(
        (a as Record<string, unknown>)[key],
        (b as Record<string, unknown>)[key],
      ),
  );
}

/** 数组逐项比较（项用 isEqual，缺省 Object.is）。 */
export function arrayEqual<T>(
  isEqual: (a: T, b: T) => boolean = Object.is,
): (a: readonly T[], b: readonly T[]) => boolean {
  return (a, b) =>
    a === b || (a.length === b.length && a.every((value, index) => isEqual(value, b[index]!)));
}
