// 不加载 vite.config.ts：那是界面一半的构建预设，会拦截宿主一半的依赖。界面一半的单测（*.client.test.ts）也在这里跑，
// 应用的公开入口由 tests/setup.ts 替身
import { defineConfig } from 'vitest/config'

export default defineConfig({ test: { include: ['tests/**/*.test.ts'], setupFiles: ['tests/setup.ts'] } })
