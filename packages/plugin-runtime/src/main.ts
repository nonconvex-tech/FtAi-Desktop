/**
 * 插件进程的入口：先连上宿主，再载入插件运行时。分开是因为运行时的模块图不小，票据有时限，连接不等它读完；连上之后宿主发来的
 * 消息先攒着（host-link.ts）。
 */
import { openHostLink } from './host-link.js'

await openHostLink()
await import('./runner.js')
