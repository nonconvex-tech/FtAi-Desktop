/** 手柄贴列左缘时向左拖增宽，贴右缘时向右拖增宽；配置由调用方实时提供。 */
export interface ColumnResizeOptions {
  width(): number;
  min(): number;
  max(): number;
  onResize(width: number): void;
  edge?(): "left" | "right";
  onStart?(): void;
  /** 仅真实拖拽结束时调用，卸载清理时不交出旧 DOM。 */
  onFinish?(target?: HTMLElement): void;
  /** 小于 min 的收起阈值；中间保留顶住下限的缓冲，避免轻微越界误收起。 */
  collapseThreshold?(): number;
  onCollapse?(): void;
}
type ColumnPointerEvent = Pick<
  PointerEvent,
  "button" | "pointerId" | "clientX" | "currentTarget" | "preventDefault"
>;
// 卸载一个非活动手柄不能清除另一个实例的全局拖拽状态。
const draggingOwners = new Set<object>();
export function createColumnResize(options: ColumnResizeOptions) {
  const owner = {};
  let pointerId: number | undefined,
    startX = 0,
    startWidth = 0;
  let target: HTMLElement | undefined;
  let disposed = false;
  function finishResize(event?: ColumnPointerEvent) {
    if (event && pointerId !== event.pointerId) return;
    const id = pointerId,
      element = target;
    pointerId = undefined;
    target = undefined;
    if (id !== undefined && element?.hasPointerCapture?.(id))
      element.releasePointerCapture?.(id);
    draggingOwners.delete(owner);
    document.body.classList.toggle(
      "change-sidebar-resizing",
      draggingOwners.size > 0,
    );
    if (id !== undefined) options.onFinish?.(event ? element : undefined);
  }
  return {
    startResize(event: ColumnPointerEvent) {
      if (
        disposed ||
        pointerId !== undefined ||
        event.button !== 0 ||
        options.max() <= options.min()
      )
        return;
      event.preventDefault();
      pointerId = event.pointerId;
      startX = event.clientX;
      startWidth = options.width();
      target = event.currentTarget as HTMLElement;
      target.setPointerCapture?.(event.pointerId);
      draggingOwners.add(owner);
      document.body.classList.add("change-sidebar-resizing");
      options.onStart?.();
    },
    resize(event: ColumnPointerEvent) {
      if (disposed || pointerId !== event.pointerId) return;
      const delta = event.clientX - startX;
      const desired =
        startWidth + (options.edge?.() === "right" ? delta : -delta);
      if (
        options.onCollapse &&
        options.collapseThreshold &&
        desired < options.collapseThreshold()
      ) {
        options.onCollapse();
        finishResize(event);
        return;
      }
      const min = Math.min(options.min(), options.max());
      options.onResize(Math.min(options.max(), Math.max(min, desired)));
    },
    finishResize,
    isDragging: () => pointerId !== undefined,
    dispose() {
      if (!disposed) {
        disposed = true;
        finishResize();
      }
    },
  };
}
