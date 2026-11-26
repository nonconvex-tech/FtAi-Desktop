/**
 * Agent 浏览器控制的 IPC 路由。
 *
 * 每个 handler 的第一件事都是校验入参形状——payload 来自 Renderer，可能被注入，
 * 而 `webContents.fromId` 能拿到应用里任意 WebContents。形状校验在这里，
 * 「这个 id 是不是受管 Guest」的白名单校验在 BrowserGuestManager，两道都不能少。
 */

import type { InvokeContract } from "@shared/ipc/contract";
import { browserAgentIpc } from "@shared/ipc/browser-agent";
import { IpcError, unwrapResult, type Result } from "@shared/ipc/result";
import { getBrowserAgentController } from "../browser/browser-runtime.js";
import type { BrowserAgentController } from "../browser/browser-agent-controller.js";
import { handle } from "./handle";
import {
  parseAgentClickAction,
  parseAgentDragAction,
  parseAgentFillAction,
  parseAgentHistoryPeek,
  parseAgentHoverAction,
  parseAgentNavigateAction,
  parseAgentPressAction,
  parseAgentScreenshotAction,
  parseAgentScrollAction,
  parseAgentSelectAction,
  parseAgentTarget,
  parseAgentTypeAction,
  parseAgentUploadAction,
  parseAgentWaitAction,
  type BrowserAgentParamsResult,
} from "@shared/browser/agent/browser-agent-ipc-params";

/**
 * 校验载荷后交给控制器执行。
 *
 * 入参校验失败统一转成错误码，前端按码翻译，不在主进程拼自然语言。控制器以 Result 交回
 * 命令结果：失败里的 details / message 要原样带给模型，这里解包成 IpcError 抛出，
 * 由 `handle` 按预期失败回给渲染进程。
 */
function command<Req, T, Res>(
  contract: InvokeContract<Req, Res>,
  parse: (value: unknown) => BrowserAgentParamsResult<T>,
  run: (controller: BrowserAgentController, params: T) => Result<Res> | Promise<Result<Res>>,
): void {
  handle(contract, async (payload) => {
    const parsed = parse(payload);
    if (!parsed.ok) throw new IpcError(`browser_agent_${parsed.code.replace(/-/g, "_")}`);
    return unwrapResult(await run(getBrowserAgentController(), parsed.value));
  });
}

export function registerBrowserAgentIpc(): void {
  const ipc = browserAgentIpc;
  command(ipc.snapshot, parseAgentTarget, (controller, params) => controller.snapshot(params));
  command(ipc.read, parseAgentTarget, (controller, params) => controller.read(params));
  // 截图可带 fullPage 或 region，悬停可按坐标，拖拽只认坐标
  command(ipc.screenshot, parseAgentScreenshotAction, (controller, params) => controller.screenshot(params));
  command(ipc.click, parseAgentClickAction, (controller, params) => controller.click(params));
  command(ipc.hover, parseAgentHoverAction, (controller, params) => controller.hover(params));
  command(ipc.fill, parseAgentFillAction, (controller, params) => controller.fill(params));
  command(ipc.type, parseAgentTypeAction, (controller, params) => controller.type(params));
  command(ipc.select, parseAgentSelectAction, (controller, params) => controller.select(params));
  command(ipc.upload, parseAgentUploadAction, (controller, params) => controller.upload(params));
  command(ipc.press, parseAgentPressAction, (controller, params) => controller.press(params));
  command(ipc.scroll, parseAgentScrollAction, (controller, params) => controller.scroll(params));
  command(ipc.drag, parseAgentDragAction, (controller, params) => controller.drag(params));
  command(ipc.navigate, parseAgentNavigateAction, (controller, params) => controller.navigate(params));
  command(ipc.wait, parseAgentWaitAction, (controller, params) => controller.waitFor(params));
  // 只查前进 / 后退会去到哪一条记录，供渲染进程按目标站点要权限
  command(ipc.historyPeek, parseAgentHistoryPeek, (controller, params) => controller.historyPeek(params));
  // 不对应任何工具：轮次结束时由渲染进程的收尾逻辑调用
  command(ipc.detach, parseAgentTarget, (controller, params) => controller.detach(params));
}
