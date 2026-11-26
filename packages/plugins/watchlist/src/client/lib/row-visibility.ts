/**
 * 列表行是否在可视区附近：一张列表共用一个 IntersectionObserver，根是列表的滚动视口。
 * 用来延后挂载行里的小图：每个小图是一个 echarts 实例，几百行一次全建出来、每批报价都更新，开销远大于文本单元格。
 * 视口上下各多留半屏，滚动时图表先一步建好；离开这段范围的行卸掉图表，在用的实例数随可视行数封顶。
 * 运行环境没有 IntersectionObserver 时一律当作可见，退回原来的全量挂载。
 */
export function createRowVisibility(rootMargin = "50% 0px") {
  const targets = new Map<Element, (near: boolean) => void>();
  const supported = typeof IntersectionObserver !== "undefined";
  let observer: IntersectionObserver | null = null;
  return {
    /** 行的初始状态：有观察器时先当作不在附近，等它回报；没有时一律可见。 */
    deferred: supported,
    /** 视口挂上或换掉时接上新的根；已登记的行重新观察，结果由观察器异步回报。 */
    connect(root: Element | null) {
      observer?.disconnect();
      observer = null;
      if (!root || !supported) return;
      observer = new IntersectionObserver(
        (entries) => {
          for (const entry of entries)
            targets.get(entry.target)?.(entry.isIntersecting);
        },
        { root, rootMargin },
      );
      for (const target of targets.keys()) observer.observe(target);
    },
    /** 登记一行，返回撤销函数。视口还没挂上时先登记，接上根后再开始观察。 */
    observe(target: Element, onChange: (near: boolean) => void) {
      targets.set(target, onChange);
      if (!supported) onChange(true);
      else observer?.observe(target);
      return () => {
        targets.delete(target);
        observer?.unobserve(target);
      };
    },
  };
}
export type RowVisibility = ReturnType<typeof createRowVisibility>;
