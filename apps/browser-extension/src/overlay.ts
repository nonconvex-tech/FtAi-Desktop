import {
  AGENT_CURSOR_STYLE,
  AGENT_OVERLAY_LIGHT_PRIMARY,
  AGENT_GLOW_STYLE,
} from "../../../packages/shared/browser/agent/agent-overlay-style";

/**
 * 注入页面的 agent 光晕与光标。
 *
 * 所有导出的函数都通过 chrome.scripting.executeScript 注入到页面执行，必须自包含（不能引用模块作用域）：
 * 样式常量来自 packages/shared 的共用模块，由调用方作为参数随注入一起传进页面。
 * 覆盖层挂在封闭的 Shadow DOM 里、不接收指针事件，页面样式影响不到它，它也不挡用户操作。
 */

/** 光标注入用的样式：共用常量加上 Chrome 固定用的浅色主题主色。 */
export const AGENT_CURSOR_INJECTION_STYLE = { ...AGENT_CURSOR_STYLE, color: AGENT_OVERLAY_LIGHT_PRIMARY };
/** 光晕注入用的样式：与内置同一套几何与呼吸节奏，颜色同光标。 */
export const AGENT_GLOW_INJECTION_STYLE = { ...AGENT_GLOW_STYLE, color: AGENT_OVERLAY_LIGHT_PRIMARY };

type GlowInjectionStyle = typeof AGENT_GLOW_INJECTION_STYLE;
type CursorInjectionStyle = typeof AGENT_CURSOR_INJECTION_STYLE;

/**
 * agent 碰过的标签页四周显示光晕（按标签保持到这一轮结束，见 groups.ts）。
 * 蓝色内描边加呼吸效果，颜色取浅色主题主色；尊重「减少动态效果」。已经显示时不重复建（重复注入幂等）；
 * 宿主还在、却被截图前藏了起来（放回那一步失败）时，把它显示出来。
 */
export function showAgentGlow(injected?: GlowInjectionStyle): void {
  const id = "ftai-agent-glow";
  const existing = document.getElementById(id) as unknown as { style: Record<string, string> } | null;
  if (existing) {
    existing.style.display = "";
    return;
  }
  // 兜底值与 packages/shared/browser/agent/agent-overlay-style.ts 相同（注入函数不能引用模块常量；调用方总是传参，只有不传参的旧调用方式会走到兜底）
  const style = injected ?? {
    ringPx: 2, ringPercent: 85, blurPx: 28, spreadPx: 6, blurPercent: 45, breatheMs: 1600, minOpacity: 0.55,
    color: "oklch(0.585 0.2 257)",
  };
  const host = document.createElement("div");
  host.id = id;
  host.setAttribute("aria-hidden", "true");
  host.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:2147483647;";
  const root = host.attachShadow({ mode: "closed" });
  const tint = (percent: number) => `color-mix(in oklab, ${style.color} ${percent}%, transparent)`;
  root.innerHTML = "<style>"
    + `@keyframes ftai-glow{0%,100%{opacity:${style.minOpacity}}50%{opacity:1}}`
    + ".glow{position:fixed;inset:0;pointer-events:none;"
    + `box-shadow:inset 0 0 0 ${style.ringPx}px ${tint(style.ringPercent)},inset 0 0 ${style.blurPx}px ${style.spreadPx}px ${tint(style.blurPercent)};`
    + `animation:ftai-glow ${style.breatheMs}ms ease-in-out infinite}`
    + "@media (prefers-reduced-motion:reduce){.glow{animation:none}}"
    + "</style><div class=\"glow\"></div>";
  document.documentElement.appendChild(host);
}

export function hideAgentGlow(): void {
  document.getElementById("ftai-agent-glow")?.remove();
}

/**
 * 代理光标，与内置一致的圆点：12px 实心圆点加 2px 白描边、30px 主色外圈，
 * 点击时外圈扩散一次，静止 2 秒后降为半透明，位移 240ms（数值全部来自随注入传进来的样式，即共用常量）。
 *
 * 机制参考 Codex 的做法：封闭影子 DOM（页面脚本摸不到内部）、不接收指针事件、被页面脚本删掉后由观察器自动重建、
 * 隐藏时彻底清除（连观察器）。只在看得见的页面上画，由调用方（debugger.ts）判断，这里不管。
 *
 * 样式是必需的第三个参数，随这一次注入一起传：一个鼠标事件只注入一次，不另外先注入样式，也不留兜底数值。
 * 状态存在 window 上而不是模块变量：每次注入都是一份全新的函数副本，上一次的模块变量不会跟过来。
 * 影子根是封闭的，外部拿不到里面的元素，所以光标元素的引用也要存在这份状态里，后续移动靠它更新位置。
 */
export function moveAgentCursor(x: number, y: number, style: CursorInjectionStyle): void {
  // 坐标不是有限数字（坏数据）：不画、不抛错
  if (typeof x !== "number" || typeof y !== "number" || !Number.isFinite(x) || !Number.isFinite(y)) return;
  const id = "ftai-agent-cursor";
  type Element = { style: Record<string, string> };
  type CursorState = {
    x: number; y: number;
    cursor?: Element;
    observer?: { disconnect(): void };
    idleTimer?: ReturnType<typeof setTimeout>;
  };
  const holder = window as unknown as { __ftaiAgentCursor?: CursorState };
  const state: CursorState = holder.__ftaiAgentCursor ?? { x, y };
  holder.__ftaiAgentCursor = state;
  state.x = x; state.y = y;

  // 位移动画写在影子样式里：新建的节点第一次落位没有「之前的位置」，自然不会动画；之后每次移动按位移时长飞过去
  const place = () => {
    const cursor = state.cursor;
    if (!cursor) return;
    cursor.style.transform = `translate(${state.x}px,${state.y}px)`;
    cursor.style.opacity = "1";
    // 动作之间停在原地；静止一段时间后降为半透明，表示 agent 仍在用这个标签、只是此刻没在动
    if (state.idleTimer !== undefined) clearTimeout(state.idleTimer);
    state.idleTimer = setTimeout(() => {
      if (holder.__ftaiAgentCursor === state && state.cursor) state.cursor.style.opacity = String(style.idleOpacity);
    }, style.idleAfterMs);
  };
  const build = () => {
    const host = document.createElement("div");
    host.id = id;
    host.setAttribute("aria-hidden", "true");
    host.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:2147483647;";
    const root = host.attachShadow({ mode: "closed" });
    const dot = style.dotSizePx;
    const halo = style.haloSizePx;
    const tint = `color-mix(in oklab, ${style.color} ${Math.round(style.haloOpacity * 100)}%, transparent)`;
    const fade = `opacity ${style.fadeMs}ms ease`;
    root.innerHTML = "<style>"
      + ".cursor{position:fixed;left:0;top:0;pointer-events:none;will-change:transform;"
      + `transition:transform ${style.travelMs}ms cubic-bezier(0.22, 0.61, 0.36, 1),${fade}}`
      + ".cursor>span{position:absolute;left:0;top:0;display:block;border-radius:9999px}"
      + `.halo{width:${halo}px;height:${halo}px;margin:-${halo / 2}px 0 0 -${halo / 2}px;background:${tint}}`
      + `.dot{width:${dot}px;height:${dot}px;margin:-${dot / 2}px 0 0 -${dot / 2}px;background:${style.color};`
      + `box-shadow:0 0 0 ${style.dotBorderPx}px #ffffff}`
      + `.burst{width:${halo}px;height:${halo}px;margin:-${halo / 2}px 0 0 -${halo / 2}px;background:${tint};`
      + `animation:ftai-cursor-burst ${style.clickBurstMs}ms ease-out forwards}`
      + `@keyframes ftai-cursor-burst{from{transform:scale(1);opacity:1}to{transform:scale(${style.clickBurstScale});opacity:0}}`
      + `@media (prefers-reduced-motion:reduce){.cursor{transition:${fade}}.burst{animation:none;opacity:0}}`
      + "</style><div class=\"cursor\"><span class=\"halo\"></span><span class=\"dot\"></span></div>";
    state.cursor = root.querySelector(".cursor") as unknown as Element;
    document.documentElement.appendChild(host);
    // 新建（第一次出现或被页面删掉后重建）直接落在目标点
    place();
  };
  const existing = document.getElementById(id) as unknown as { style: Record<string, string> } | null;
  if (existing) {
    // 截图前藏起来、放回那一步失败：再画时显示出来
    existing.style.display = "";
    place();
    return;
  }
  build();
  // 页面脚本把光标删掉时自动重建；一个观察器管到隐藏为止。
  // 宿主元素不存在说明这是新的一次显示（或旧状态属于已经失效的文档），观察器也一并重建，不沿用旧的
  state.observer?.disconnect();
  const observer = new MutationObserver(() => {
    if (holder.__ftaiAgentCursor === state && !document.getElementById(id)) build();
  });
  observer.observe(document.documentElement, { childList: true });
  state.observer = observer;
}

/**
 * 按下时外圈向外扩散一次（与内置的点击反馈一致）：在光标里新挂一个扩散节点，动画结束后摘掉。
 * 扩散的样子写在 moveAgentCursor 建的影子样式里；这里只用样式里的时长决定什么时候摘掉节点（样式随注入一起传）。
 * 光标还没画出来（后台页、注入失败）时什么都不做。
 */
export function pulseAgentCursor(style: CursorInjectionStyle): void {
  const holder = window as unknown as { __ftaiAgentCursor?: { cursor?: { appendChild?(child: unknown): unknown } } };
  const cursor = holder.__ftaiAgentCursor?.cursor;
  if (!cursor?.appendChild) return;
  const node = document.createElement("span") as unknown as { className: string; remove?(): void };
  node.className = "burst";
  cursor.appendChild(node);
  setTimeout(() => node.remove?.(), style.clickBurstMs);
}

export function hideAgentCursor(): void {
  const holder = window as unknown as { __ftaiAgentCursor?: { observer?: { disconnect(): void }; idleTimer?: ReturnType<typeof setTimeout> } };
  holder.__ftaiAgentCursor?.observer?.disconnect();
  if (holder.__ftaiAgentCursor?.idleTimer !== undefined) clearTimeout(holder.__ftaiAgentCursor.idleTimer);
  delete holder.__ftaiAgentCursor;
  document.getElementById("ftai-agent-cursor")?.remove();
}

/**
 * 转发 Page.captureScreenshot 之前临时藏起光标与光晕，截完放回。
 * Chrome 的光标、光晕注入在网页里，会被截进图里误导模型；只改宿主元素的 display，不拆节点、不动状态，
 * 放回时位置与样子原样恢复。节点不存在（这一轮已经撤掉）时什么都不做。放回失败时，下一次画光标、亮光晕会把它显示出来。
 */
export function setAgentOverlaysHidden(hidden: boolean): void {
  for (const id of ["ftai-agent-cursor", "ftai-agent-glow"]) {
    const host = document.getElementById(id) as unknown as { style: Record<string, string> } | null;
    if (host) host.style.display = hidden ? "none" : "";
  }
}
