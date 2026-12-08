import { defineInvoke, type IpcContractGroup } from "./contract";

export interface OpenExternalOptions {
  activate?: boolean;
  workingDirectory?: string;
}

/** 系统 Shell：在文件管理器中定位、用默认程序打开、唤起外部链接。 */
export const shellIpc = {
  /** 路径为空时返回 false，不弹任何窗口。 */
  showItemInFolder: defineInvoke<{ path: string }, boolean>("shell:show-item-in-folder"),
  /** 返回空串表示成功，否则是系统给出的失败描述（Electron shell.openPath 的约定）。 */
  openPath: defineInvoke<{ path: string }, string>("shell:open-path"),
  /** 将本机文件或目录移入系统回收站（Electron shell.trashItem）。 */
  trashItem: defineInvoke<{ path: string }, boolean>("shell:trash-item"),
  openExternal: defineInvoke<{ url: string; options?: OpenExternalOptions }>("shell:open-external"),
} as const satisfies IpcContractGroup;
