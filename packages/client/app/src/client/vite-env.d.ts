/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_FTAI_BASE_URL?: string;
  readonly VITE_SENTRY_ENABLED?: string;
}

/** 由 packages/client/app/vite.config.ts 的 define 注入，与主进程共用同一 release。 */
declare const __APP_VERSION__: string;
declare const __FTAI_BROWSER_EXTENSION__: boolean;

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

/** pdf.js 的 worker 源码与数据文件（文件名 → base64），由 packages/client/app/vite.config.ts 的 pdfjsAssets 内联。 */
declare module "virtual:pdfjs-assets" {
  export const workerSource: string;
  export const binaryData: Readonly<Record<"cMapUrl" | "standardFontDataUrl" | "wasmUrl", Readonly<Record<string, string>>>>;
}
