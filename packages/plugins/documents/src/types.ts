/**
 * 宿主一半经 remote 交给界面一半的边界类型。界面一半与渲染进程以 `import type` 引用（`./types` 导出）。
 */

/** 一份幻灯片的张数与画布尺寸（点，1pt = 1/72 inch）。pptx 的画布尺寸记在整份文件上，每张相同。 */
export interface SlideDeck {
  readonly count: number
  readonly widthPt: number
  readonly heightPt: number
}

/** 一张幻灯片：可直接放进沙箱 iframe 的完整 HTML 文档，要执行自带的排版脚本。 */
export interface RenderedSlide {
  /** 1 起的页码。 */
  readonly number: number
  readonly html: string
}

declare module '@ftai/plugin-sdk/host' {
  interface RemoteErrorDetailsMap {
    /** 路径不是绝对路径。 */
    'ftai-documents/invalid-path': { readonly path: string }
    /** 不是 pptx。 */
    'ftai-documents/unsupported': { readonly path: string }
    /** 不存在或读不到元数据。 */
    'ftai-documents/not-found': { readonly path: string }
    'ftai-documents/is-directory': { readonly path: string }
    /** 超过预览上限（256MB）。 */
    'ftai-documents/too-large': { readonly path: string; readonly size: number }
    /** 找不到随包的 officecli。 */
    'ftai-documents/engine-unavailable': { readonly path: string }
    /** 一次要的张数超过上限。 */
    'ftai-documents/too-many-pages': { readonly count: number }
    /** 取张数或画布尺寸失败（文件损坏、officecli 出错或超时），`detail` 是 officecli 的说明。 */
    'ftai-documents/parse-failed': { readonly detail: string }
    /** 导出某张失败或页码不合法。 */
    'ftai-documents/render-failed': { readonly detail: string }
  }
}
