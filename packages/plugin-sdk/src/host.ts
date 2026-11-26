/**
 * 插件后端（宿主一半）的 SDK（docs/rust-host/architecture.md「与 0.12 写法的关系」）：插件后端运行在 FtAi 的 TS 插件进程里，
 * 照 0.12 插件的写法写（上游 `cordis`）。宿主服务与扩展点的类型由宿主的扩展点表生成，另有以 0.12 写法包的一层
 * （工具、提示词段、会话投影、agent、给插件前端的 remote）与 0.12 的包里常用的函数。可以依赖的部分见插件契约文档，和 0.12 写法的
 * 逐项对应见移植指南的对照表。
 *
 * 实现在 `@ftai/plugin-host-api`：单独成包是为了插件运行时只带这一层、不带 SDK 的构建工具；插件进程里对本入口的引用
 * 由运行时解析到它带的那一份。插件以模块扩充登记自己的类型（插件记录、会话投影、remote 错误码）时扩充本入口。
 * @module @ftai/plugin-sdk/host
 */
export * from '@ftai/plugin-host-api'
