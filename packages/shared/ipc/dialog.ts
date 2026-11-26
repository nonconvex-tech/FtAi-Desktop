import { defineInvoke, type IpcContractGroup } from "./contract";

export interface OpenDialogOptions {
  title?: string;
  defaultPath?: string;
  buttonLabel?: string;
  filters?: Array<{ name: string; extensions: string[] }>;
  properties?: Array<
    | "openFile"
    | "openDirectory"
    | "multiSelections"
    | "showHiddenFiles"
    | "createDirectory"
    | "promptToCreate"
    | "noResolveAliases"
    | "treatPackageAsDirectory"
    | "dontAddToRecent"
  >;
  message?: string;
}

export interface OpenDialogResult {
  canceled: boolean;
  filePaths: string[];
}

export interface SaveDialogOptions {
  title?: string;
  defaultPath?: string;
  buttonLabel?: string;
  filters?: Array<{ name: string; extensions: string[] }>;
  message?: string;
  nameFieldLabel?: string;
  showsTagField?: boolean;
  properties?: Array<
    | "showHiddenFiles"
    | "createDirectory"
    | "treatPackageAsDirectory"
    | "showOverwriteConfirmation"
    | "dontAddToRecent"
  >;
}

export interface SaveDialogResult {
  canceled: boolean;
  filePath?: string;
}

export interface MessageBoxOptions {
  message: string;
  type?: "none" | "info" | "error" | "question" | "warning";
  buttons?: string[];
  defaultId?: number;
  title?: string;
  detail?: string;
  checkboxLabel?: string;
  checkboxChecked?: boolean;
  cancelId?: number;
  noLink?: boolean;
  normalizeAccessKeys?: boolean;
}

export interface MessageBoxResult {
  response: number;
  checkboxChecked: boolean;
}

/** 原生对话框；主进程挂到主窗口上以获得平台原生的模态贴靠。 */
export const dialogIpc = {
  showOpenDialog: defineInvoke<OpenDialogOptions | undefined, OpenDialogResult>("dialog:show-open-dialog"),
  showSaveDialog: defineInvoke<SaveDialogOptions | undefined, SaveDialogResult>("dialog:show-save-dialog"),
  showMessageBox: defineInvoke<MessageBoxOptions, MessageBoxResult>("dialog:show-message-box"),
} as const satisfies IpcContractGroup;
