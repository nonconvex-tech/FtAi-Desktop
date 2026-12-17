/**
 * 行情数据的浏览器端纯库：领域模型与行情接口的解析、加载。聊天里的行情卡片（应用）与自选（插件）共用。
 *
 * 不是插件：没有运行时身份（不靠单例、Symbol 或 instanceof），应用与插件各自打进一份，所以能被两边引用
 * （依赖门禁不许它们引用插件包的运行时代码）。Decimal 也随之各有一份：decimal.js 按 `toStringTag` 认实例，
 * 两份之间的运算照常进行（见本包测试），插件把自己的 Decimal 交给应用的图表组件没有问题。
 * @module @ftai/market-data
 */
export * from './markets.ts'
export * from './model.ts'
export * from './trading-clock.ts'
export * from './load.ts'
