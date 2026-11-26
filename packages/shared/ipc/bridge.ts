/**
 * preload 经 contextBridge 暴露给渲染进程的唯一对象（`window.electronAPI`）。
 *
 * 通道能力只有 invoke/on 两个入口，且只放行 packages/shared/ipc 里登记过的契约通道；
 * 其余几项是必须在 preload 里执行的同步能力，无法走 IPC。
 * 渲染进程只有 packages/client/app/src/client/lib/ipc.ts 能拿到它。
 */
export interface ElectronBridge {
  readonly platform: string;
  invoke(channel: string, payload?: unknown): Promise<unknown>;
  on(channel: string, listener: (payload: unknown) => void): () => void;
  getZoomFactor(): number;
  setZoomFactor(factor: number): void;
  /** Electron ≥32 移除了 File.path，只能在 preload 里用 webUtils 还原拖入文件的绝对路径。 */
  getPathForFile(file: File): string;
}
