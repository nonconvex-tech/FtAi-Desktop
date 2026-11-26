/**
 * Agent 截图时 webview 容器该摆在哪。
 *
 * `capturePage` 要从 Guest 的合成表面拷画面，而 Chromium 只为「落在视口内」的
 * 跨进程 frame 维护这张表面——落到视口外之后，拷贝请求既不成功也不失败，一直挂着
 * （实测挂满 8 秒仍无响应，直到标签重新落回视口才以 UnknownVizError 拒绝）。
 * 命令链路上别的步骤都有上限，只有它没有，于是整轮对话跟着挂死。
 *
 * 判据是「在不在视口内」，不是「用户看不看得见」：实测被不透明层盖住、opacity 归零、
 * 压到别的元素下面都照截不误，而窗口失焦、被别的窗口压住、最小化、整个应用隐藏也都不影响。
 * 所以截图前把容器临时挪回视口、把不透明度归零，用户什么都看不到，Chromium 却继续合成。
 */

export { browserEntryPlacement, intersectsViewport } from "./browser-entry-placement";
export type { BrowserEntryRect, BrowserEntryPlacement, BrowserEntryPlacementInput } from "./browser-entry-placement";
import type { BrowserEntryPlacement } from "./browser-entry-placement";

/**
 * 常驻层登记的「这个标签此刻摆在哪」。
 *
 * 落点只有常驻层（BrowserViewsLayer）算得出来：它掌握宿主几何、视口、可见与 armed 状态。工具层要用同一个判据决定
 * 「可见」（可见的标签不进 armed），也要知道 armed 之后的落点尺寸（主进程据此等 guest 到位），所以由常驻层登记一个
 * 按需计算的查询函数，而不是工具层自己再拼一套判据——设置页打开时主内容整块移出窗口，标签仍是「当前标签」，
 * 只看 active 会把它误当成可见。常驻层没挂上时查不到，返回 null。
 */
export type CurrentEntryPlacement = BrowserEntryPlacement & {
  /**
   * 落点此刻是否与窗口有交集。没进 armed 的标签即使已被挪出窗口（设置页把主内容移到 left:-200vw），
   * 落点函数照样给 visible——宿主还量得出几何；所以「用户看得见」要同时看 mode 与这一项。
   */
  inViewport: boolean;
};

let placementResolver: ((tabId: string) => CurrentEntryPlacement | null) | null = null;

export function setEntryPlacementResolver(resolver: ((tabId: string) => CurrentEntryPlacement | null) | null): void {
  placementResolver = resolver;
}

/** 这个标签此刻的落点；常驻层没挂上或没有这个标签时为 null。 */
export function currentEntryPlacement(tabId: string): CurrentEntryPlacement | null {
  return placementResolver?.(tabId) ?? null;
}

/**
 * 这个标签此刻是否正展示在窗口里：有宿主几何（落点为 visible）并且落点与窗口有交集，与常驻层摆放 webview 同一个判据。
 * 常驻层没挂上时查不到落点，按不可见处理。
 */
export function isTabShownInWindow(tabId: string): boolean {
  const placement = currentEntryPlacement(tabId);
  return placement?.mode === "visible" && placement.inViewport;
}

/**
 * 这个标签此刻 armed 落点的 CSS 尺寸，供主进程等 guest 到位；落点不是 armed（可见标签截图时落点仍是 visible）、
 * 查不到落点或尺寸不是正数时为 null——可见标签不带，主进程就不白等。
 */
export function armedPlacementSize(tabId: string): { width: number; height: number } | null {
  const placement = currentEntryPlacement(tabId);
  if (placement?.mode !== "armed") return null;
  const { width, height } = placement.rect;
  return width > 0 && height > 0 ? { width, height } : null;
}
