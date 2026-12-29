import { contextBridge, ipcRenderer, webFrame, webUtils, type IpcRendererEvent } from "electron";
import { IPC_CHANNEL_WHITELIST } from "@shared/ipc";
import { isAllowedEventChannel } from "@shared/ipc/contract";
import type { ElectronBridge } from "@shared/ipc/bridge";
import { hostIpc } from "@shared/ipc/host";
import type { IpcResult } from "@shared/ipc/result";

/**
 * 预加载脚本：在隔离上下文中运行，经 contextBridge 向渲染进程暴露唯一的 `window.electronAPI`。
 *
 * 通道能力只有 invoke/on 两个入口，且只放行 packages/shared/ipc 登记过的契约通道，渲染进程无法借它
 * 调用任意 ipcMain 通道。载荷已由渲染进程 packages/client/app/src/client/lib/ipc.ts 脱敏成纯数据（contextBridge 在参数进入
 * preload 之前就克隆一次，Proxy 等不可克隆的值必须在那之前剥掉），这里不再二次序列化；事件载荷原样
 * 转发（终端输出是 Uint8Array，序列化会破坏它）。
 */
const bridge: ElectronBridge = {
  platform: process.platform,
  invoke: (channel, payload) => {
    if (!IPC_CHANNEL_WHITELIST.invoke.has(channel)) {
      return Promise.reject(new Error(`ipc_channel_not_allowed:${channel}`));
    }
    return ipcRenderer.invoke(channel, payload);
  },
  on: (channel, listener) => {
    if (!isAllowedEventChannel(IPC_CHANNEL_WHITELIST, channel)) {
      throw new Error(`ipc_channel_not_allowed:${channel}`);
    }
    const subscription = (_event: IpcRendererEvent, payload: unknown) => listener(payload);
    ipcRenderer.on(channel, subscription);
    return () => {
      ipcRenderer.removeListener(channel, subscription);
    };
  },
  getZoomFactor: () => webFrame.getZoomFactor(),
  setZoomFactor: (factor) => webFrame.setZoomFactor(factor),
  getPathForFile: (file) => webUtils.getPathForFile(file),
};

contextBridge.exposeInMainWorld("electronAPI", bridge);

/**
 * 页面启动壳（packages/client/shell）的桌面接口：把启动结果告诉主进程，由它决定要不要显示生命线页（main/lifeline/lifeline.ts）。
 * 只在主窗口顶层的网页应用页面上暴露，主进程另行校验来源。
 */
if (location.protocol === "ftai-app:" && location.hostname === "app" && process.isMainFrame) {
  const invokeHost = async (channel: string, payload?: unknown): Promise<unknown> => {
    const result = (await ipcRenderer.invoke(channel, payload)) as IpcResult<unknown>;
    if (!result.ok) throw new Error(result.error.message ?? result.error.code);
    return result.data;
  };
  contextBridge.exposeInMainWorld("desktopBoot", {
    ready: () => invokeHost(hostIpc.booted.channel),
    failed: (message: string) => invokeHost(hostIpc.bootFailed.channel, message),
    degraded: (message: string) => invokeHost(hostIpc.bootDegraded.channel, message),
  });
}
