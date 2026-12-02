import type { StockChartMark } from "@/lib/stock-chart-data";
import type { StockChartPorts } from "./controller";

/** 离开标记或浮层后等这么久再关，鼠标从标记移进浮层（点公告链接）的途中不闪掉。 */
const MARK_POPOVER_HIDE_DELAY_MS = 200;

/** 外部事件标记（如除权除息）悬停浮层的开合，两个图表基座共用；浮层本身由 StockChart.tsx 画。 */
export function createMarkPopover(ports: Pick<StockChartPorts, "onMarkPopover">) {
  let open = false;
  // 指针在浮层里：图表发来的「离开标记」一律不关。KLineChart 的覆盖物离开事件会晚于浮层的进入到达，
  // 不挡住的话浮层刚取消的关闭又被重新排上，指针停在浮层里它照样消失。
  let inside = false;
  let hideTimer: ReturnType<typeof setTimeout> | undefined;
  function cancelHide() {
    clearTimeout(hideTimer);
    hideTimer = undefined;
  }
  function hideLater() {
    if (!open) return;
    cancelHide();
    hideTimer = setTimeout(() => {
      hideTimer = undefined;
      open = false;
      ports.onMarkPopover?.(null);
    }, MARK_POPOVER_HIDE_DELAY_MS);
  }
  function hideNow() {
    cancelHide();
    open = false;
    inside = false;
    ports.onMarkPopover?.(null);
  }
  return {
    /**
     * 在标记处打开浮层。x、y 是相对图表容器的指针坐标，换成相对图表外壳（容器排在头部之下）；
     * 标记在图的右半边或下半边时浮层翻到左侧或上方，免得伸出图外。
     */
    show(
      element: HTMLElement,
      x: number,
      y: number,
      content: { title: string; marks: readonly StockChartMark[] },
    ) {
      cancelHide();
      open = true;
      inside = false;
      ports.onMarkPopover?.({
        left: element.offsetLeft + x,
        top: element.offsetTop + y,
        flipX: x > element.clientWidth / 2,
        flipY: y > element.clientHeight / 2,
        ...content,
      });
    },
    /** 浮层是否开着（含延迟关闭中）。 */
    isOpen: () => open,
    /** 图表一侧：指针回到已开着浮层的那个标记上，取消延迟关闭。 */
    stay: cancelHide,
    /** 图表一侧：指针离开标记或整张图。 */
    scheduleHide() {
      if (!inside) hideLater();
    },
    /** 浮层一侧：指针进入浮层。 */
    enterPopover() {
      inside = true;
      cancelHide();
    },
    /** 浮层一侧：指针离开浮层。 */
    leavePopover() {
      inside = false;
      hideLater();
    },
    /** 立即收起（开着时才通知调用方）。 */
    close() {
      if (open) hideNow();
      else cancelHide();
    },
    openLink(mark: StockChartMark) {
      hideNow();
      mark.link?.open();
    },
    dispose: cancelHide,
  };
}
