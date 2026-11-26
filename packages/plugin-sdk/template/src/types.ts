/**
 * 前后端共用的数据类型：后端的 Remote 方法返回它，前端通过 `@ftai-example/hello-plugin/types` 以 `import type` 引用。
 * 这里只放类型，不放运行时代码，前端引用它不会带入后端的实现。
 * @module @ftai-example/hello-plugin/types
 */

/** 一次问候的结果。只给数据，文案由前端按应用语言生成。 */
export interface Greeting {
  /** 问候的对象。 */
  readonly name: string
  /** 宿主启动以来的问候次数，工具调用与界面里的「再问候一次」都计入。 */
  readonly count: number
}
