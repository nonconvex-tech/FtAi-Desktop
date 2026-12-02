import { expect, it } from 'vitest'
import { extensionBuildCommand, installGuideDirectory } from '@/lib/browser/external/settings-ui'
it('production 构建命令和目录的纯契约仍保留，正式主页面改由下载引导',()=>{
  expect(extensionBuildCommand('production')).toBe('pnpm build:browser-extension:production');expect(installGuideDirectory({state:'disconnected',channel:'production'})).toBe('apps/browser-extension/dist/production')
})
