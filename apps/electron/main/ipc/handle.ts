/**
 * 主进程实现 IPC 契约的唯一方式（契约定义见 packages/shared/ipc）。
 *
 * handler 只返回业务数据，`handle` 统一包成 `{ ok: true, data }`，异常从不穿过 IPC：
 * - 预期失败抛 IpcError，按错误码回给渲染进程，不记日志；分了类的（@shared/errors）按类别上报；
 * - 其余异常同样规整成错误码返回，并保留 Electron 原本对 handler 抛错打印的
 *   `Error occurred in handler for ...`，意外故障进日志与 Sentry。
 */
import { ipcMain, type IpcMainInvokeEvent, type WebContents } from "electron";
import type { EventContract, InvokeContract } from "@shared/ipc/contract";
import { IpcError, normalizeIpcError, type IpcResult } from "@shared/ipc/result";
import { atBoundary } from "../failure-boundary.js";

export function handle<Req, Res>(
  contract: InvokeContract<Req, Res>,
  handler: (payload: Req, event: IpcMainInvokeEvent) => Res | Promise<Res>,
): void {
  ipcMain.handle(contract.channel, async (event, payload: Req): Promise<IpcResult<Res>> => {
    try {
      return { ok: true, data: await handler(payload, event) };
    } catch (error) {
      if (!(error instanceof IpcError)) console.error(`Error occurred in handler for '${contract.channel}':`, error);
      const failure = atBoundary(contract.channel, error);
      const payload = normalizeIpcError(error);
      // 没料到的异常不改 details：旧的错误码写法把参数放在那里
      return { ok: false, error: failure && error instanceof IpcError ? { ...payload, details: failure } : payload };
    }
  });
}

/** 撤销 `handle` 注册的处理器：只给运行中会整组撤下的功能用（如管理端关掉 Chrome 扩展），撤下后渲染进程调用按没有处理器失败。 */
export function unhandle(contract: InvokeContract<unknown, unknown>): void {
  ipcMain.removeHandler(contract.channel);
}

/** 向指定渲染进程推送契约事件；窗口已销毁时静默丢弃，推送方无需各自判空。 */
export function emit<P>(
  target: WebContents | null | undefined,
  contract: EventContract<P>,
  ...payload: [P] extends [void] ? [] : [payload: P]
): void {
  if (!target || target.isDestroyed()) return;
  target.send(contract.channel, ...payload);
}
