import channels from "../../../../browser-extension/channels.json";

export type BrowserChannel = "dev" | "production";

// 静态导入随主进程打包；不能在安装包内依赖源码目录相对路径查表。
export function channelForExtensionId(extensionId: string): BrowserChannel | undefined {
  if (extensionId === channels.dev.extensionId) return "dev";
  if (extensionId === channels.production.extensionId) return "production";
  return undefined;
}

export function isBrowserChannel(value: unknown): value is BrowserChannel {
  return value === "dev" || value === "production";
}

export function resolveBrowserChannel(options: {
  buildMode: "dev" | "production";
  env?: string | undefined;
}): BrowserChannel {
  return isBrowserChannel(options.env) ? options.env : options.buildMode;
}
