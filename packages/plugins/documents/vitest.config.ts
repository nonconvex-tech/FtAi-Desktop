// 单测只跑 tests/ 下的用例
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    // PDF 用例每个任务新起 worker 线程加载 pdf.js，CI runner 繁忙时会超过 vitest 默认的 5 秒；平时约 1 秒，放宽上限不会掩盖真卡死。
    testTimeout: 30_000,
  },
})
