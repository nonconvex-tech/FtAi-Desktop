/**
 * 内置浏览器与 Chrome 通道共用的「发调试命令」那一层。
 *
 * 取结构、算点击位置、遮挡检测、下拉选择、取视口、在页面里求值这些逻辑只依赖「发一条 CDP 命令」，
 * 与命令走哪条通道无关：内置浏览器走 `webContents.debugger`，Chrome 走扩展转发。
 * 抽到这里是为了两边用同一份逻辑——内置的行为一点不能变，所以命令顺序、吞错与重抛的规则都原样保留。
 *
 * 两条通道对「哪些错误不能吞」的定义不同（内置：命令超时；Chrome：除 Chrome 自己拒绝命令之外的通道错误），
 * 所以由调用方通过 `isFatal` 注入：致命错误一律往外抛，其余失败按各步骤自己的语义处理。
 */

import {
  normalizeCdpAxNodes,
  type BrowserAxFrame,
  type BrowserAxNode,
} from "@shared/browser/agent/browser-ax-snapshot";

export type CdpSend = (method: string, params?: Record<string, unknown>) => Promise<unknown>;

export interface CdpContext {
  send: CdpSend;
  /** 这个错误是不是不能吞掉的（页面卡死、通道出问题）：吞掉就会拿着不可信的结果继续往下走。 */
  isFatal: (error: unknown) => boolean;
}

/** 吞错的地方只吞普通失败：致命错误说明通道或页面已经出了问题。 */
function rethrowIfFatal(context: CdpContext, error: unknown): void {
  if (context.isFatal(error)) throw error;
}

/**
 * 在页面里执行的固定脚本：按 value 或可见文本选中原生 `<select>` 的一项。
 *
 * 原生下拉的弹出层是操作系统控件，CDP 鼠标事件点不进去，所有浏览器自动化工具
 * 都是直接改 selected 再派发 input/change。返回值区分「不是 select」与「没有这一项」，
 * 两者给模型的下一步完全不同。
 */
export const SELECT_OPTION_SCRIPT = `function (wanted) {
  if (!(this instanceof HTMLSelectElement)) return { kind: "not-select" };
  const options = Array.from(this.options);
  const match = options.find((option) => option.value === wanted)
    ?? options.find((option) => option.label.trim() === wanted || option.text.trim() === wanted);
  if (!match) return { kind: "not-found", options: options.slice(0, 50).map((option) => option.label.trim() || option.value) };
  for (const option of options) option.selected = option === match;
  this.dispatchEvent(new Event("input", { bubbles: true }));
  this.dispatchEvent(new Event("change", { bubbles: true }));
  return { kind: "ok", selected: match.label.trim() || match.value };
}`;

// —— 取结构 ——

/**
 * 取无障碍树：主框架 + 同进程子框架。
 *
 * getFullAXTree 要求无障碍域已启用；重复 enable 是幂等的，不必记状态。
 */
export async function fetchAxTrees(
  context: CdpContext,
): Promise<{ nodes: BrowserAxNode[]; frames: BrowserAxFrame[] }> {
  await context.send("Accessibility.enable");
  const response = await context.send("Accessibility.getFullAXTree");
  const nodes = normalizeCdpAxNodes((response as { nodes?: unknown })?.nodes);
  const frames = await childFrameTrees(context);
  return { nodes, frames };
}

/**
 * 子 frame 的无障碍树。
 *
 * 同进程 iframe（同源或被合并到同一渲染进程的）能通过 frameId 直接取；跨域 iframe 是
 * 独立 target，这里的调用会报错，跳过即可——它们要另开 CDP 会话，首期不做。
 */
async function childFrameTrees(context: CdpContext): Promise<BrowserAxFrame[]> {
  let root: { childFrames?: unknown[] } | undefined;
  try {
    const response = await context.send("Page.getFrameTree");
    root = (response as { frameTree?: { childFrames?: unknown[] } })?.frameTree;
  } catch (error) {
    // 致命错误不能当成「没有子 frame」：那会悄悄交回一份缺了一块的清单
    rethrowIfFatal(context, error);
    return [];
  }
  const frames: { id: string; url: string }[] = [];
  const walk = (node: unknown) => {
    if (!node || typeof node !== "object") return;
    const { frame, childFrames } = node as {
      frame?: { id?: string; url?: string };
      childFrames?: unknown[];
    };
    if (typeof frame?.id === "string") frames.push({ id: frame.id, url: frame.url ?? "" });
    for (const child of childFrames ?? []) walk(child);
  };
  for (const child of root?.childFrames ?? []) walk(child);

  const result: BrowserAxFrame[] = [];
  for (const frame of frames) {
    try {
      const response = await context.send("Accessibility.getFullAXTree", { frameId: frame.id });
      result.push({
        url: frame.url,
        nodes: normalizeCdpAxNodes((response as { nodes?: unknown })?.nodes),
      });
    } catch (error) {
      rethrowIfFatal(context, error);
      // 跨域 frame：见函数注释
    }
  }
  return result;
}

// —— 定位 ——

/** BoxModel 的 content 是 8 个数的四边形顶点，取对角线中点作为点击点。 */
export function boxCenter(content: number[] | undefined): { x: number; y: number } | null {
  if (!Array.isArray(content) || content.length < 8) return null;
  const [x1, y1, , , x3, y3] = content;
  if (![x1, y1, x3, y3].every((value) => typeof value === "number" && Number.isFinite(value))) {
    return null;
  }
  return { x: (x1 + x3) / 2, y: (y1 + y3) / 2 };
}

export type LocateResult =
  | { kind: "ok"; point: { x: number; y: number } }
  | { kind: "stale" }
  | { kind: "occluded"; blockedBy: string };

/**
 * 取目标的点击坐标：先滚进视口，再取坐标，最后做遮挡检测。
 *
 * 顺序不能换。`DOM.getBoxModel` 与 `Input.dispatchMouseEvent` 用的都是视口坐标，
 * 元素在视口外时坐标会落到视口之外，事件点不到任何东西；而滚动会触发懒加载与
 * 重排，滚完必须重新取坐标，用滚动前的值就是在赌页面没变。
 *
 * 同进程 iframe 里的节点不需要特殊处理：CDP 给的坐标已经换算到顶层视口。
 * 跨域 iframe 是独立渲染进程与独立 CDP target，snapshot 阶段就取不到它的节点。
 *
 * `afterScroll`：滚动成功后的停留（内置浏览器让用户看清元素位置；Chrome 通道不需要）。
 * 致命错误原样抛出，由调用方翻译成各自的错误码。
 */
export async function locateTarget(
  context: CdpContext,
  backendNodeId: number,
  afterScroll?: () => Promise<void>,
): Promise<LocateResult> {
  try {
    await context.send("DOM.scrollIntoViewIfNeeded", { backendNodeId });
    await afterScroll?.();
  } catch (error) {
    rethrowIfFatal(context, error);
    // 节点已从文档里移除时这一步就会失败，交给下面的 getBoxModel 统一报 stale
  }

  let box: { content?: number[] } | undefined;
  try {
    const response = await context.send("DOM.getBoxModel", { backendNodeId });
    box = (response as { model?: { content?: number[] } })?.model;
  } catch (error) {
    rethrowIfFatal(context, error);
    // 节点已被删除时 getBoxModel 直接报错——ref 悬空的校验搭在这一步，不额外花往返
    return { kind: "stale" };
  }
  const point = boxCenter(box?.content);
  if (!point) return { kind: "stale" };

  const occluder = await findOccluder(context, point, backendNodeId);
  if (occluder !== null) return { kind: "occluded", blockedBy: occluder };
  return { kind: "ok", point };
}

/**
 * 命中点上是不是别的元素挡着。
 *
 * 返回遮挡者的描述，没有遮挡返回 null。目标自己的后代算命中——按钮里的文字节点
 * 本来就是点得到的，把它当遮挡会让绝大多数点击都失败。
 */
async function findOccluder(
  context: CdpContext,
  point: { x: number; y: number },
  backendNodeId: number,
): Promise<string | null> {
  try {
    const hit = await context.send("DOM.getNodeForLocation", {
      x: Math.round(point.x),
      y: Math.round(point.y),
      includeUserAgentShadowDOM: false,
    });
    const hitBackendId = (hit as { backendNodeId?: number })?.backendNodeId;
    if (typeof hitBackendId !== "number" || hitBackendId === backendNodeId) return null;

    const target = await context.send("DOM.resolveNode", { backendNodeId });
    const other = await context.send("DOM.resolveNode", { backendNodeId: hitBackendId });
    const targetId = (target as { object?: { objectId?: string } })?.object?.objectId;
    const otherId = (other as { object?: { objectId?: string } })?.object?.objectId;
    if (!targetId || !otherId) return null;

    const contains = await context.send("Runtime.callFunctionOn", {
      objectId: targetId,
      functionDeclaration: "function (other) { return this.contains(other); }",
      arguments: [{ objectId: otherId }],
      returnByValue: true,
    });
    if ((contains as { result?: { value?: unknown } })?.result?.value === true) return null;

    // 描述遮挡者时带上角色与名字：只给 "DIV" 模型不知道该关掉什么
    const described = await context.send("Runtime.callFunctionOn", {
      objectId: otherId,
      functionDeclaration: `function () {
          const dialog = this.closest('dialog, [role="dialog"], [role="alertdialog"], [aria-modal="true"]');
          const target = dialog ?? this;
          const label = (target.getAttribute('aria-label') || target.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 60);
          const role = target.getAttribute('role') || target.tagName.toLowerCase();
          return dialog ? 'dialog: ' + label : role + (label ? ' "' + label + '"' : '');
        }`,
      returnByValue: true,
    });
    const description = (described as { result?: { value?: unknown } })?.result?.value;
    return typeof description === "string" && description ? description : "unknown";
  } catch (error) {
    // 致命错误除外：页面已经卡死，当成「没有遮挡」继续点，点击事件会在页面恢复后才落下
    rethrowIfFatal(context, error);
    // 遮挡检测本身失败时不阻断点击：它是保护措施，不该反过来变成新的失败源
    return null;
  }
}

/**
 * 视口中心的 CSS 像素坐标。
 *
 * 用 `Page.getLayoutMetrics` 而不是 `window.innerWidth`：前者与 `DOM.getBoxModel`
 * 同在 CDP 通道内，坐标口径一致；混用两套 API 迟早在缩放或 DPI 上对不齐。
 */
export async function viewportCenter(context: CdpContext): Promise<{ x: number; y: number }> {
  const metrics = await context.send("Page.getLayoutMetrics");
  const viewport = (metrics as {
    cssLayoutViewport?: { clientWidth?: number; clientHeight?: number };
    layoutViewport?: { clientWidth?: number; clientHeight?: number };
  });
  const client = viewport.cssLayoutViewport ?? viewport.layoutViewport;
  const width = typeof client?.clientWidth === "number" ? client.clientWidth : 0;
  const height = typeof client?.clientHeight === "number" ? client.clientHeight : 0;
  return { x: Math.round(width / 2), y: Math.round(height / 2) };
}

// —— 下拉、求值 ——

export type SelectOutcome =
  | { kind: "ok"; selected: string }
  | { kind: "stale" }
  | { kind: "empty" }
  | { kind: "not-select" }
  | { kind: "not-found"; options: string[] };

/** 在目标节点上调固定脚本选中下拉项。致命错误原样抛出。 */
export async function selectOption(
  context: CdpContext,
  backendNodeId: number,
  value: string,
): Promise<SelectOutcome> {
  let objectId: string | undefined;
  try {
    const resolvedNode = await context.send("DOM.resolveNode", { backendNodeId });
    objectId = (resolvedNode as { object?: { objectId?: string } })?.object?.objectId;
  } catch (error) {
    rethrowIfFatal(context, error);
    return { kind: "stale" };
  }
  if (!objectId) return { kind: "stale" };

  const response = await context.send("Runtime.callFunctionOn", {
    objectId,
    functionDeclaration: SELECT_OPTION_SCRIPT,
    arguments: [{ value }],
    returnByValue: true,
  });
  const result = (response as { result?: { value?: unknown } })?.result?.value as
    | { kind: "ok"; selected: string }
    | { kind: "not-select" }
    | { kind: "not-found"; options: string[] }
    | undefined;
  return result ?? { kind: "empty" };
}

/**
 * 在页面主世界执行固定表达式，按值取回结果。
 *
 * 脚本自己抛错时 CDP 不会拒绝，而是把异常放在 exceptionDetails 里正常返回，
 * 这里转成普通错误，交给调用方按命令失败处理，不与超时混淆。
 */
export async function evaluateValue(context: CdpContext, expression: string): Promise<unknown> {
  const response = await context.send("Runtime.evaluate", { expression, returnByValue: true });
  const { result, exceptionDetails } = (response ?? {}) as {
    result?: { value?: unknown };
    exceptionDetails?: { text?: string; exception?: { description?: string } };
  };
  if (exceptionDetails) {
    throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text ?? "page script threw");
  }
  return result?.value;
}

/** 等文字用的表达式：页面里有没有这段文字。 */
export function textPresentExpression(text: string): string {
  return `document.body ? document.body.innerText.includes(${JSON.stringify(text)}) : false`;
}
