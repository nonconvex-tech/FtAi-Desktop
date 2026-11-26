/**
 * 渲染进程访问 Electron 主进程的唯一入口（契约定义见 packages/shared/ipc）。
 *
 * - 请求：`call`（失败抛 IpcError）/ `callResult`（返回 Result）；事件：`subscribe`。
 *   三者都以契约对象为参数，通道名与载荷类型由契约推导，不再手写字符串通道。
 * - preload 暴露的 `window.electronAPI` 只在本文件读取，其他模块不直接接触它。
 * - 非 Electron 环境（浏览器预览、单元测试）下请求返回 `ipc_unavailable`，订阅为空操作。
 */

import type { ElectronBridge } from "@shared/ipc/bridge";
import type { EventContract, InvokeArgs, InvokeContract } from "@shared/ipc/contract";
import { err, IpcError, isResult, normalizeIpcError, type IpcErrorPayload, type Result } from "@shared/ipc/result";

export type UnlistenFn = () => void;

function bridge(): ElectronBridge | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as unknown as { electronAPI?: ElectronBridge }).electronAPI;
}

/** 是否运行在 Electron 渲染进程里（preload 已注入桥）。 */
export function hasDesktopBridge(): boolean {
  return Boolean(bridge());
}

/** preload 报告的 `process.platform`；非桌面环境为 undefined。 */
export function desktopPlatform(): string | undefined {
  return bridge()?.platform;
}

export function getZoomFactor(): number | undefined {
  return bridge()?.getZoomFactor();
}

export function setZoomFactor(factor: number): void {
  bridge()?.setZoomFactor(factor);
}

/** 拖入或选择的 DOM File 在本机的绝对路径；非桌面环境为 undefined。 */
export function getPathForFile(file: File): string | undefined {
  return bridge()?.getPathForFile(file);
}

/**
 * 清理 IPC 载荷中的非可克隆对象（如 Symbol、函数等），
 * 避免在跨 contextBridge 传递至主进程时触发 DOMException: An object could not be cloned。
 * 必须在渲染进程内、调用 window.electronAPI 之前执行：contextBridge 会在参数进入 preload 前先克隆一次，
 * preload 侧再做任何处理都来不及。
 */
export function sanitizeIpcPayload<T>(value: T): T {
  if (value === undefined || value === null) return value;
  // 原始类型无需序列化
  const type = typeof value;
  if (type === "string" || type === "number" || type === "boolean") return value;
  try {
    return JSON.parse(JSON.stringify(value)) as T;
  } catch {
    return value;
  }
}

/**
 * 发起契约请求，返回 Result 信封。
 * 主进程 `handle` 总是回 Result；catch 只会接到传输层失败（通道未注册、被 preload 白名单拒绝等）。
 */
export async function callResult<Req, Res>(
  contract: InvokeContract<Req, Res>,
  ...args: InvokeArgs<Req>
): Promise<Result<Res, IpcErrorPayload>> {
  const electron = bridge();
  if (!electron) return err({ code: "ipc_unavailable", message: `Desktop IPC unavailable: ${contract.channel}` });
  try {
    const response = await electron.invoke(contract.channel, sanitizeIpcPayload(args[0]));
    if (isResult<Res, IpcErrorPayload>(response)) return response;
    return err({ code: "ipc_invalid_response", message: `IPC 通道未按契约返回结果信封: ${contract.channel}` });
  } catch (error) {
    return err(normalizeIpcError(error));
  }
}

/** 发起契约请求，失败时抛 IpcError（带 code / params / details）。 */
export async function call<Req, Res>(contract: InvokeContract<Req, Res>, ...args: InvokeArgs<Req>): Promise<Res> {
  const result = await callResult(contract, ...args);
  if (result.ok) return result.data;
  throw IpcError.fromPayload(result.error);
}

/** 订阅主进程推送的契约事件；处理器抛错只记录，不影响其他订阅者。 */
export function subscribe<P>(contract: EventContract<P>, handler: (payload: P) => void): UnlistenFn {
  const electron = bridge();
  if (!electron) return () => {};
  return electron.on(contract.channel, (payload) => {
    try {
      handler(payload as P);
    } catch (error) {
      console.error(`[IPC] 事件 "${contract.channel}" 处理器执行异常:`, error);
    }
  });
}
