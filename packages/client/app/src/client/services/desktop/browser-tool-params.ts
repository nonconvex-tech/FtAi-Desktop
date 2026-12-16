/**
 * 两种浏览器共用的参数校验（编号与坐标二选一、滚动方向与落点、截图的整页与区域、拖拽的起终点）。
 *
 * 校验必须在要任何权限之前做：不能让用户批准一个注定失败的动作。
 * 内置后端与 Chrome 后端都调这里，出问题时返回参数名（details.field），两边对模型说的是同一个参数。
 * 坐标是否越界、有没有参照截图要读主进程状态，不在这里判，由控制器在执行时报。
 */

import { BROWSER_AGENT_MAX_SCROLL_DELTA } from "@shared/browser/agent/browser-agent-ipc-params";


const REF_PATTERN = /^@?e\d{1,4}$/;

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** 元素编号的参数名检查：合法返回 null，否则返回 "ref"。 */
export function invalidRef(value: unknown): "ref" | null {
  return typeof value === "string" && REF_PATTERN.test(value) ? null : "ref";
}

/** 只取给出的字段（没给的不出现），原样交给下游复核。 */
export function pick(args: Record<string, unknown>, fields: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(fields.filter((field) => args[field] !== undefined).map((field) => [field, args[field]]));
}

/** 点击、悬停的落点：编号或坐标（二选一已在要权限前校验过）。 */
export function pointerFields(args: Record<string, unknown>): Record<string, unknown> {
  return args.ref !== undefined ? { ref: args.ref } : { x: args.x, y: args.y };
}

/** browser_navigate 恰好给出 url 与 direction 之一，direction 只能是 back / forward。url 本身是否可去由各后端按自己的白名单判。 */
export function invalidNavigationShape(args: Record<string, unknown>): "direction" | null {
  const hasUrl = args.url !== undefined;
  if (hasUrl === (args.direction !== undefined)) return "direction";
  return hasUrl || args.direction === "back" || args.direction === "forward" ? null : "direction";
}

/** 点击、悬停：ref 与 x、y 二选一；坐标要成对、都是有限数。 */
export function invalidPointerField(args: Record<string, unknown>): string | null {
  const hasRef = args.ref !== undefined;
  const hasX = args.x !== undefined;
  const hasY = args.y !== undefined;
  if (hasRef && (hasX || hasY)) return "ref";
  if (hasRef) return invalidRef(args.ref);
  if (!hasX && !hasY) return "ref";
  if (!finite(args.x)) return "x";
  if (!finite(args.y)) return "y";
  return null;
}

/** 滚动：deltaX、deltaY 至少一个（各自不超上限）；落点 x、y 要么都给、要么都不给。 */
export function invalidScrollField(args: Record<string, unknown>): string | null {
  const delta = (value: unknown) => finite(value) && Math.abs(value) <= BROWSER_AGENT_MAX_SCROLL_DELTA;
  if (args.deltaX === undefined && args.deltaY === undefined) return "deltaY";
  if (args.deltaX !== undefined && !delta(args.deltaX)) return "deltaX";
  if (args.deltaY !== undefined && !delta(args.deltaY)) return "deltaY";
  const hasX = args.x !== undefined;
  const hasY = args.y !== undefined;
  if (hasX !== hasY) return hasX ? "y" : "x";
  if (hasX && !finite(args.x)) return "x";
  if (hasY && !finite(args.y)) return "y";
  return null;
}

/** 截图：fullPage（布尔）与 region 互斥；区域是 x、y、width、height 四个有限数，宽高大于 0。 */
export function invalidScreenshotField(args: Record<string, unknown>): string | null {
  if (args.fullPage !== undefined && args.region !== undefined) return "region";
  if (args.fullPage !== undefined && typeof args.fullPage !== "boolean") return "fullPage";
  if (args.region === undefined) return null;
  const region = args.region;
  if (!region || typeof region !== "object" || Array.isArray(region)) return "region";
  const record = region as Record<string, unknown>;
  const fields = ["x", "y", "width", "height"];
  if (Object.keys(record).some((key) => !fields.includes(key))) return "region";
  if (!fields.every((field) => finite(record[field]))) return "region";
  return (record.width as number) > 0 && (record.height as number) > 0 ? null : "region";
}

/** 拖拽：fromX、fromY、toX、toY 四个都必填、都是有限数；指出第一个不合格的。 */
export function invalidDragField(args: Record<string, unknown>): string | null {
  return ["fromX", "fromY", "toX", "toY"].find((field) => !finite(args[field])) ?? null;
}

/** 逐字输入：编号可省略（输入到当前焦点），给了就必须是合法编号。文本由各后端照旧校验。 */
export function invalidOptionalRefField(args: Record<string, unknown>): string | null {
  if (args.ref === undefined) return null;
  return invalidRef(args.ref);
}

/**
 * 这次调用是不是按坐标操作页面（点击、悬停不带编号，滚动带落点，拖拽）。
 * 内置浏览器上，不可见标签的坐标动作要先挪进 armed 落点再执行：坐标是按截图时的视口给的，
 * 而截图是在 armed 落点截的，动作若在 parked 落点（上次可见尺寸）执行，视口对不上、永远报 screenshot_required。
 */
export function isCoordinateAction(tool: string, args: Record<string, unknown>): boolean {
  if (tool === "browser_click" || tool === "browser_hover") return args.ref === undefined;
  if (tool === "browser_scroll") return args.x !== undefined || args.y !== undefined;
  return tool === "browser_drag";
}
