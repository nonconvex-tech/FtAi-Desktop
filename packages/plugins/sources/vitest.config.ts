// 纯逻辑的测试；不加载界面一半的 Vite 构建预设。
import { defineConfig } from 'vitest/config'

export default defineConfig({ test: { include: ['tests/**/*.test.ts'], testTimeout: 30_000 } })
