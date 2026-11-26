/**
 * 内置浏览器 Guest 的生命周期判定。
 *
 * 从 BrowserPanel 抽出来的纯判断：组件里的这些分支依赖 webview 与窗口焦点事件，没法直接测。
 */

/** 宿主停在的失败类别，与 BrowserPanel 的 failure.code 同一取值。 */
export type BrowserGuestFailureCode = number | "renderer" | "setup";

/**
 * 窗口重新获得焦点或标签重新激活时发现没有 webview：要不要自动新建。
 *
 * - 自动恢复进行中：恢复定时器自己会建，这里再建就是两个。
 * - 停在「网页进程已停止」错误页（无响应被移除、崩溃重试用尽）：只等明确的重新加载
 *   （错误页按钮、⌘R、Agent 的 browser_reload）。移除一个持有焦点的 webview 会让宿主窗口
 *   立刻收到 focus（实测），不挡住就会把刚移除的页面马上建回来，错误页一闪而过。
 * - 其余（还没建过、上次创建出错、网络加载失败）：照常新建。
 */
export function shouldAutoCreateMissingGuest(state: {
  recovering: boolean;
  failureCode: BrowserGuestFailureCode | null;
}): boolean {
  if (state.recovering) return false;
  return state.failureCode !== "renderer";
}
