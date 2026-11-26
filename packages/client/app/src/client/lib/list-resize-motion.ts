/** 与 CollapsibleContent 的 animate-collapsible-down/up 保持同一运动参数，两种展开观感一致 */
const MOTION_DURATION = 200;
const MOTION_EASING = "ease-out";

/** 正在动画的容器：同一容器上的重复触发直接忽略，避免两段动画互相改写 inline height */
const animating = new WeakSet<HTMLElement>();

/**
 * 给分批展开/收起的列表补一段高度过渡。
 *
 * 列表项由各框架直接增删，没有 Collapsible 那样的进出场动画，所以自己测量变更
 * 前后的高度再插值。收起同样走这里——起止高度反向，同一段插值即可。
 *
 * 动画期间给容器加 inline `height` / `overflow`，结束后必须清空，否则容器高度会被钉死，
 * 之后新增会话就撑不开了；因此成功与失败两条路径都要复位。
 */
export async function animateListResizeAfter(
  container: HTMLElement | null,
  update: () => void,
  settled: () => Promise<unknown>,
): Promise<void> {
  if (container && animating.has(container)) return;
  if (!container || typeof container.animate !== "function") { update(); return; }
  // 尊重系统「减少动态效果」：直接改数据，不做高度插值。
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    update();
    return;
  }

  animating.add(container);
  const startHeight = container.getBoundingClientRect().height;
  update();
  await settled();
  if (!container.isConnected) { animating.delete(container); return; }
  const endHeight = container.getBoundingClientRect().height;

  if (startHeight === endHeight) {
    animating.delete(container);
    return;
  }

  container.style.height = `${startHeight}px`;
  container.style.overflow = "hidden";
  const animation = container.animate(
    [{ height: `${startHeight}px` }, { height: `${endHeight}px` }],
    { duration: MOTION_DURATION, easing: MOTION_EASING },
  );

  const reset = () => {
    container.style.height = "";
    container.style.overflow = "";
    animating.delete(container);
  };
  await animation.finished.then(reset, reset);
}
