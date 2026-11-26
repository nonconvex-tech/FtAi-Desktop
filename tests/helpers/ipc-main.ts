import type { InvokeContract } from "@shared/ipc/contract";
import type { IpcResult } from "@shared/ipc/result";

type CapturedHandler = (event: unknown, payload: unknown) => unknown;

/**
 * 按契约调用测试里捕获到的 ipcMain 处理器（测试用 vi.mock("electron") 把 ipcMain.handle 收进 Map）。
 * `handle` 注册的处理器总是返回 Result 信封，这里原样返回，便于同时断言成功与失败分支。
 */
export async function invokeHandler<Req, Res>(
  handlers: ReadonlyMap<string, CapturedHandler | Function>,
  contract: InvokeContract<Req, Res>,
  payload?: Req,
  event: unknown = {},
): Promise<IpcResult<Res>> {
  const handler = handlers.get(contract.channel);
  if (!handler) throw new Error(`未注册 IPC 处理器：${contract.channel}`);
  return (await handler(event, payload)) as IpcResult<Res>;
}

/** 同 invokeHandler，但要求成功并直接返回数据；失败时把错误码带进断言信息。 */
export async function invokeHandlerData<Req, Res>(
  handlers: ReadonlyMap<string, CapturedHandler | Function>,
  contract: InvokeContract<Req, Res>,
  payload?: Req,
  event: unknown = {},
): Promise<Res> {
  const result = await invokeHandler(handlers, contract, payload, event);
  if (!result.ok) throw new Error(`IPC 处理器 ${contract.channel} 返回失败：${result.error.code}`);
  return result.data;
}
