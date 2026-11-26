import { describe, expect, test } from 'vitest'
import zhCN from '../src/client/i18n/zh-CN.ts'
import enUS from '../src/client/i18n/en-US.ts'
// 状态机、安装、四小时轮询与焦点节流断言由 react-runtime.test.ts 的 22 个本代端口用例承接。
describe('updater i18n messages', () => {
  test('zh-CN 与 en-US 的 updater 翻译键完全对称', () => {
    const zhKeys = Object.keys(zhCN.title).sort()
    const enKeys = Object.keys(enUS.title).sort()
    expect(zhKeys).toStrictEqual(enKeys)

    const zhDescKeys = Object.keys(zhCN.description).sort()
    const enDescKeys = Object.keys(enUS.description).sort()
    expect(zhDescKeys).toStrictEqual(enDescKeys)

    const zhSidebarKeys = Object.keys(zhCN.sidebar).sort()
    const enSidebarKeys = Object.keys(enUS.sidebar).sort()
    expect(zhSidebarKeys).toStrictEqual(enSidebarKeys)
  })

  test('包含静默下载就绪与后台下载区分所需的键', () => {
    expect(zhCN.title.readyToInstall).toBeTruthy()
    expect(enUS.title.readyToInstall).toBeTruthy()
    expect(zhCN.description.readyToInstall).toBeTruthy()
    expect(enUS.description.readyToInstall).toBeTruthy()
    expect(zhCN.description.downloadingBackground).toBeTruthy()
    expect(enUS.description.downloadingBackground).toBeTruthy()
    expect(zhCN.sidebar.readyBadge).toBeTruthy()
    expect(enUS.sidebar.readyBadge).toBeTruthy()
    expect(zhCN.sidebar.readyVersion).toBeTruthy()
    expect(enUS.sidebar.readyVersion).toBeTruthy()
  })
})
