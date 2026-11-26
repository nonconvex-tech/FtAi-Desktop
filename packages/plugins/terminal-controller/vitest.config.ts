// 不加载 vite.config.ts：那是界面一半的构建预设，会拦截依赖。界面一半的测试（*.client.test.ts）同样在这里跑，
// 只用到 Node 已有的全局对象；用到 localStorage 的那一份自己声明 jsdom 环境（与上游相同）。
// Node 25 起默认开启内置的 localStorage，没给 --localstorage-file 时它不可用，却会盖住 jsdom 提供的那一份；
// 测试进程里关掉它，让 jsdom 环境的 localStorage 在各版本 Node 上一致。
import { defineConfig } from 'vitest/config'

export default defineConfig({ test: { include: ['tests/**/*.test.ts'], execArgv: ['--no-experimental-webstorage'] } })
