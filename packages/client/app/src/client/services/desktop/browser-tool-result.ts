/**
 * 两种浏览器后端共用的几个结果构造。结果的形状 `BrowserToolOutcome` 见 browser-tool.service.ts。
 */

import type { BrowserToolOutcome } from "../browser-tool.service.ts";
import type { BrowserPermissionResult } from "../../types/browser-permission.ts";

/**
 * 权限入口的结果 → 两个后端共用的「没拿到权限」结果；拿到了返回 null，调用方继续执行。
 * 用户拒绝 / 卡被取消沿用 declined，被自动审查拒绝另给 reviewDenied（模型要知道是审查拒的，才会换思路或去问用户）。
 */
export function permissionRefusal(result: BrowserPermissionResult): BrowserToolOutcome | null {
  if (result.result === "allowed") return null;
  if (result.result === "reviewDenied") return { kind: "reviewDenied", reason: result.reason };
  return { kind: "declined", decision: result.decision };
}

/**
 * 两个后端截图成功的数据 → 内部结果，只取认识的字段（kind、整页尺寸、是否截断），其余不透给模型。
 */
export function screenshotOutcome(dataUrl: string, record: Record<string, unknown>): BrowserToolOutcome {
  return {
    kind: "image",
    dataUrl,
    width: record.width,
    height: record.height,
    scale: record.scale,
    ...(typeof record.kind === "string" ? { shot: record.kind } : {}),
    ...(record.truncated === true ? { truncated: true as const } : {}),
    ...(typeof record.pageWidth === "number" ? { pageWidth: record.pageWidth } : {}),
    ...(typeof record.pageHeight === "number" ? { pageHeight: record.pageHeight } : {}),
  };
}

/**
 * 两种浏览器 browser_read 的同一结构：网址、标题、正文三个标签，截断时末尾带标记。
 * 宿主把整份作为 read 来源包进边界，标签本身也在边界里。
 */
export function browserReadBody(page: { url: string; title: string; text: string; truncated: boolean }): string {
  return [
    `<browser__document__url>${page.url}</browser__document__url>`,
    `<browser__document__title>${page.title}</browser__document__title>`,
    `<browser__document__content>${page.text}</browser__document__content>`,
    ...(page.truncated ? ["<browser__truncated />"] : []),
  ].join("\n");
}

/**
 * 两个后端「没有专门形状」的动作成功结果：选中项与动作期间弹出的对话框来自网页，单独列出由结果层包边界，
 * 其余字段原样交回。
 */
export function okOutcome(record: Record<string, unknown>): BrowserToolOutcome {
  const { selected, dialog, ...rest } = record;
  return {
    kind: "ok",
    fields: rest,
    ...(selected !== undefined ? { selected } : {}),
    ...(dialog !== undefined ? { dialog } : {}),
  };
}
