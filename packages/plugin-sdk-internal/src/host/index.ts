/**
 * 一方插件后端（宿主一半）的内部接口：扩展点表里标为内部的服务与扩展点（如以登录身份请求 FTAI），由表生成，
 * 不属于插件契约，第三方插件没有这些声明。宿主另按插件名核对调用方是不是一方插件。
 *
 * 用法：插件后端写 `import type {} from '@ftai/plugin-sdk-internal/host'`，`ctx` 上就有这些服务的类型；
 * 插件运行时把对本模块的引用解析到运行时自己的那一份，元数据（`INTERNAL_HOST_*`）给运行时建代理与路由。
 * @module @ftai/plugin-sdk-internal/host
 */
export * from './generated.ts'
