// 不加载 vite.config.ts：那是界面一半的构建预设，会拦截宿主一半对 @ftai/plugin-sdk/host 的依赖。
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
  },
})
