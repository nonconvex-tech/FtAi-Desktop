// 不加载 vite.config.ts：那是界面一半的构建预设，会拦截依赖。这里的单测只测不引用 `@ftai/plugin-sdk/app` 的状态与动作。
import { defineConfig } from 'vitest/config'

export default defineConfig({ test: { include: ['tests/**/*.test.ts'] } })
