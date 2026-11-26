import { useEffect, useRef, type RefObject } from "react";
import { IconLoader2 } from "@tabler/icons-react";

/**
 * 列表底部哨兵：接近可视区域时续载下一批。
 * 回调进行中合并重复交叉事件，避免快速滚动并发分页；条件用最新闭包读取，观察器只随根节点重建。
 */
export function LoadMoreSentinel({
  root,
  canLoadMore,
  onLoadMore,
  loading = false,
  rootMargin = "0px 0px 240px 0px",
  className = "flex h-8 items-center justify-center text-muted-foreground",
  label,
}: {
  root?: RefObject<HTMLElement>;
  canLoadMore(): boolean;
  onLoadMore(): void | Promise<void>;
  loading?: boolean;
  rootMargin?: string;
  className?: string;
  /** 不传时作为纯占位，对辅助技术隐藏。 */
  label?: string;
}) {
  const element = useRef<HTMLDivElement>(null),
    latest = useRef({ canLoadMore, onLoadMore });
  latest.current = { canLoadMore, onLoadMore };
  useEffect(() => {
    const target = element.current;
    if (!target || typeof IntersectionObserver === "undefined") return;
    let busy = false;
    const observer = new IntersectionObserver(
      (entries) => {
        if (
          busy ||
          !entries.some((entry) => entry.isIntersecting) ||
          !latest.current.canLoadMore()
        )
          return;
        busy = true;
        void Promise.resolve()
          .then(() => latest.current.onLoadMore())
          .finally(() => {
            busy = false;
          });
      },
      { root: root?.current ?? null, rootMargin },
    );
    observer.observe(target);
    return () => observer.disconnect();
  }, [root, rootMargin]);
  return (
    <div
      ref={element}
      className={className}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    >
      {loading && <IconLoader2 className="size-3.5 animate-spin" />}
    </div>
  );
}
