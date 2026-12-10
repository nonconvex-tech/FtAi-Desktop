/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_FTAI_BASE_URL?: string;
  readonly VITE_SENTRY_ENABLED?: string;
}

/** 由 packages/client/app/vite.config.ts 的 define 注入，与主进程共用同一 release。 */
declare const __APP_VERSION__: string;

/** 当前版本构建期固化的双语更新说明（源自 CHANGELOG.md 对应版本小节）；对应小节缺失时为 null。 */
declare const __APP_RELEASE_NOTES__: {
  readonly notesLocalized: Readonly<Record<string, string>>;
  readonly notesLocalizedInternal?: Readonly<Record<string, string>>;
} | null;

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

/** pdf.js 的 worker 源码与数据文件（文件名 → base64），由 packages/client/app/vite.config.ts 的 pdfjsAssets 内联。 */
declare module "virtual:pdfjs-assets" {
  export const workerSource: string;
  export const binaryData: Readonly<Record<"cMapUrl" | "standardFontDataUrl" | "wasmUrl", Readonly<Record<string, string>>>>;
}
