// @vitest-environment jsdom
import { act, createElement } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BrowserSettings } from '@/components/react/settings/BrowserSettings'
import { createMessages } from '@/i18n/core'
import enUS from '@/i18n/messages/en-US'
import zhCN from '@/i18n/messages/zh-CN'
import { browserExternalService } from '@/services/browser-external.service'
import type { ExternalBrowserStatus } from '@shared/browser/external/protocol'
import { browserSettingsFixture } from './helpers/react-browser-settings'
import { renderFixture } from './helpers/react-render'

/**
 * 设置 → 浏览器 的 Chrome 部分（真实 DOM）：
 * - 正式档没装扩展：主路径为 Chrome 应用商店两步引导（①前往应用商店调 openWebStore、②确认连接）；
 * - 构建有离线下载地址：商店引导下方提供默认折叠的「无法访问 Chrome 应用商店？使用离线安装包手动安装」，
 *   展开后显示四行直装步骤（①下载扩展调 openDownload、②打开开发者模式调 openExtensionsPage、③拖入安装包、④确认连接）；
 * - 没有离线下载地址：只显示商店主引导，不显示离线折叠入口；
 * - 协议不符 / 版本落后：详情页主按钮调 openWebStore，有下载地址时同步提供离线更新行调 openDownload；
 * - 详情页「Chrome 扩展」行没装时：正式档主操作调 openWebStore，有下载地址时附「离线安装」行调 openDownload；
 * - 受众为内部时 Chrome 行标题旁有「内部」标记（只给内部用户看）；
 * - 远程开关关着时整个 Chrome 分组不在，运行中打开 / 关掉当场出现 / 消失；
 * - 切换语言，主引导与离线折叠兜底文案当场换成另一种语言。
 */
const KEY = '@ftai/browser-extension'
type Availability = Record<string, { available: boolean; internalOnly: boolean }>
const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { for (const dispose of cleanup.splice(0)) await dispose() })

const production = (patch: Partial<ExternalBrowserStatus> = {}) => ({
  state: 'disconnected', channel: 'production', nativeHost: { state: 'ready' }, extensionInstalled: false,
  download: true, pairedExtensionVersion: '1.2.3', ...patch,
}) as ExternalBrowserStatus

async function fixture(status: ExternalBrowserStatus, options: { availability?: Availability; internal?: boolean } = {}) {
  const ports = browserSettingsFixture()
  ports.availability.emit(options.availability ?? { [KEY]: { available: true, internalOnly: false } })
  ports.chrome.status.mockResolvedValue({ ok: true, data: status })
  const f = await renderFixture(ports)
  cleanup.push(f.dispose)
  if (options.internal !== undefined) {
    await act(async () => f.events.account.emit({ user: { id: 'u1' } as never, internal: options.internal!, signIn: null, modelsFailure: null }))
  }
  f.shell.openSettings('browserData')
  await f.render(createElement(BrowserSettings))
  const t = f.app.foundation.messages.t
  const rows = () => [...f.el.querySelectorAll<HTMLElement>('.settings-row')]
  const rowTitled = (title: string) => rows().find((row) => row.querySelector('.font-medium')?.textContent === title)
  const guide = (key: string) => rowTitled(t('settings.browserExtension.guide.' + key))
  const chromeRow = () => rowTitled(t('settings.browserExtension.chrome'))
  const chromeSection = () => [...f.el.querySelectorAll('section')].find((section) => section.querySelector('h3')?.textContent === t('settings.browserExtension.extension'))
  const buttonLabelled = (root: ParentNode, label: string) => [...root.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent?.trim() === label)
  const click = (button: HTMLButtonElement) => act(async () => { button.click() })
  return { ...f, ports, t, rows, rowTitled, guide, chromeRow, chromeSection, buttonLabelled, click }
}

describe('正式档商店主引导与离线折叠兜底', () => {
  it('默认展示商店两步引导：①前往应用商店调 openWebStore；②确认连接无按钮；离线四步默认折叠', async () => {
    const f = await fixture(production())
    expect(f.el.textContent).toContain(f.t('settings.browserExtension.guide.storeDescription'))
    expect(f.guide('storeOpen')).toBeDefined()
    expect(f.guide('storeConfirm')).toBeDefined()
    expect(f.guide('storeConfirm')!.querySelector('button')).toBeNull()
    // 离线四步默认收起，开发档步骤不出现
    for (const key of ['download', 'enableDeveloperMode', 'dragInstall', 'confirm', 'build', 'loadUnpacked']) {
      expect(f.guide(key), key).toBeUndefined()
    }
    const storeButton = f.guide('storeOpen')!.querySelector('button')!
    await f.click(storeButton)
    expect(f.ports.chrome.openWebStore).toHaveBeenCalledOnce()
    expect(f.ports.chrome.openDownload).not.toHaveBeenCalled()
  })

  it('展开离线折叠区后，显示四行直装步骤：①下载扩展调 openDownload、②打开开发者模式调 openExtensionsPage、③④无按钮', async () => {
    const f = await fixture(production())
    const toggle = f.buttonLabelled(f.el, f.t('settings.browserExtension.guide.offlineToggle'))!
    expect(toggle).toBeDefined()
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    await f.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(f.el.textContent).toContain(f.t('settings.browserExtension.guide.downloadDescription'))
    for (const key of ['download', 'enableDeveloperMode', 'dragInstall', 'confirm']) expect(f.guide(key), key).toBeDefined()
    await f.click(f.guide('download')!.querySelector('button')!)
    expect(f.ports.chrome.openDownload).toHaveBeenCalledOnce()
    await f.click(f.guide('enableDeveloperMode')!.querySelector('button')!)
    expect(f.ports.chrome.openExtensionsPage).toHaveBeenCalledOnce()
    expect(f.guide('dragInstall')!.querySelector('button')).toBeNull()
    expect(f.guide('confirm')!.querySelector('button')).toBeNull()
  })

  it('「前往应用商店」打开期间禁用、只提交一次，结束后可以再点', async () => {
    const f = await fixture(production())
    let finish!: (value: never) => void
    f.ports.chrome.openWebStore.mockImplementation(() => new Promise((resolve) => { finish = resolve }))
    const button = f.guide('storeOpen')!.querySelector('button')!
    await act(async () => { button.click(); button.click() })
    expect(f.ports.chrome.openWebStore).toHaveBeenCalledOnce()
    expect(button.disabled).toBe(true)
    await act(async () => finish({ ok: true, data: { ok: true } } as never))
    expect(button.disabled).toBe(false)
  })

  it('打开失败（没装 Chrome）：显示「无法打开」的说明，可以重试', async () => {
    const f = await fixture(production())
    f.ports.chrome.openWebStore.mockResolvedValue({ ok: false, error: { code: 'chrome_open_failed', message: 'chrome_open_failed' } } as never)
    await f.click(f.guide('storeOpen')!.querySelector('button')!)
    expect(f.el.querySelector('[role="alert"]')?.textContent).toBe(f.t('settings.browserExtension.errors.chrome_open_failed'))
  })

  it('点「前往应用商店」与「下载扩展」分别经真实服务走已登记的 openWebStore / openDownload 通道，不带参数', async () => {
    const f = await fixture(production())
    const invoke = vi.fn(async () => ({ ok: true, data: { ok: true } }))
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: { invoke } })
    cleanup.push(async () => { delete (window as unknown as Record<string, unknown>).electronAPI })
    f.ports.chrome.openWebStore.mockImplementation(browserExternalService.openWebStore)
    f.ports.chrome.openDownload.mockImplementation(browserExternalService.openDownload)
    await f.click(f.guide('storeOpen')!.querySelector('button')!)
    await f.click(f.buttonLabelled(f.el, f.t('settings.browserExtension.guide.offlineToggle'))!)
    await f.click(f.guide('download')!.querySelector('button')!)
    expect(invoke.mock.calls).toEqual([
      ['browser_external_open_web_store', undefined],
      ['browser_external_open_download', undefined],
    ])
  })
})

describe('没有离线下载地址', () => {
  it('照常显示商店两步引导，不显示离线折叠入口与下载按钮', async () => {
    const f = await fixture(production({ download: false }))
    expect(f.guide('storeOpen')).toBeDefined()
    expect(f.guide('storeConfirm')).toBeDefined()
    expect(f.buttonLabelled(f.el, f.t('settings.browserExtension.guide.offlineToggle'))).toBeUndefined()
    expect(f.buttonLabelled(f.el, f.t('settings.browserExtension.downloadExtension'))).toBeUndefined()
    expect(f.ports.chrome.openDownload).not.toHaveBeenCalled()
  })
})

describe('开发档', () => {
  it('照旧构建 + 加载 dist/dev 四步，不显示商店与离线引导', async () => {
    const f = await fixture(production({ channel: 'dev' }))
    for (const key of ['build', 'developerMode', 'loadUnpacked', 'verify']) expect(f.guide(key), key).toBeDefined()
    expect(f.guide('storeOpen')).toBeUndefined()
    expect(f.buttonLabelled(f.el, f.t('settings.browserExtension.guide.offlineToggle'))).toBeUndefined()
  })
})

describe('需要更新与有新版', () => {
  const mismatch = production({
    state: 'version_mismatch', upgrade: 'extension', appProtocolVersion: 8, extensionProtocolVersion: 7, extensionInstalled: true,
  } as Partial<ExternalBrowserStatus>)

  it('协议不符：Chrome 行提示「需要更新」；详情页主按钮调 openWebStore，有下载地址时同步给「下载新版扩展」调 openDownload', async () => {
    const f = await fixture(mismatch)
    expect(f.chromeRow()!.textContent).toContain(f.t('settings.browserExtension.updateRequired'))
    await act(async () => f.shell.setSettingsDetail('chrome'))
    expect(f.el.textContent).toContain(f.t('settings.browserExtension.updateRequired'))
    const storeBtn = f.buttonLabelled(f.el, f.t('settings.browserExtension.openWebStoreUpdate'))
    const downloadBtn = f.buttonLabelled(f.el, f.t('settings.browserExtension.downloadUpdate'))
    expect(storeBtn).toBeDefined()
    expect(downloadBtn).toBeDefined()
    await f.click(storeBtn!)
    expect(f.ports.chrome.openWebStore).toHaveBeenCalledOnce()
    await f.click(downloadBtn!)
    expect(f.ports.chrome.openDownload).toHaveBeenCalledOnce()
  })

  it('主列表 Chrome 行只有「需要更新」文字和「管理」按钮，没有更新按钮', async () => {
    const f = await fixture(mismatch)
    const row = f.chromeRow()!
    expect(row.textContent).toContain(f.t('settings.browserExtension.updateRequired'))
    expect(f.buttonLabelled(row, f.t('settings.browserExtension.manage'))).toBeDefined()
    expect(f.buttonLabelled(row, f.t('settings.browserExtension.openWebStoreUpdate'))).toBeUndefined()
    expect(f.buttonLabelled(row, f.t('settings.browserExtension.downloadUpdate'))).toBeUndefined()
    expect(row.querySelectorAll('button')).toHaveLength(1)
  })

  it('协议不符但构建没有离线下载地址：详情页照常给「前往商店更新」，隐藏离线下载按钮', async () => {
    const f = await fixture({ ...mismatch, download: false } as ExternalBrowserStatus)
    expect(f.chromeRow()!.textContent).toContain(f.t('settings.browserExtension.updateRequired'))
    await act(async () => f.shell.setSettingsDetail('chrome'))
    expect(f.el.textContent).toContain(f.t('settings.browserExtension.updateRequired'))
    expect(f.buttonLabelled(f.el, f.t('settings.browserExtension.openWebStoreUpdate'))).toBeDefined()
    expect(f.buttonLabelled(f.el, f.t('settings.browserExtension.downloadUpdate'))).toBeUndefined()
    expect(f.ports.chrome.openDownload).not.toHaveBeenCalled()
  })

  it('构建没有离线下载地址时，版本落后仍提示「有新版扩展」并给商店更新按钮，不显示离线下载按钮', async () => {
    const f = await fixture(production({
      state: 'connected', extensionInstalled: true, download: false,
      browser: { name: 'Chrome', version: '159', extensionVersion: '1.2.2', instanceId: 'i' },
    } as Partial<ExternalBrowserStatus>))
    await act(async () => f.shell.setSettingsDetail('chrome'))
    expect(f.el.textContent).toContain(f.t('settings.browserExtension.updateAvailable'))
    expect(f.buttonLabelled(f.el, f.t('settings.browserExtension.openWebStoreUpdate'))).toBeDefined()
    expect(f.buttonLabelled(f.el, f.t('settings.browserExtension.downloadUpdate'))).toBeUndefined()
  })

  it('协议没变、扩展版本落后：只有详情页提示「有新版扩展」并给商店更新与离线下载按钮，主列表不提示', async () => {
    const f = await fixture(production({
      state: 'connected', extensionInstalled: true,
      browser: { name: 'Chrome', version: '159', extensionVersion: '1.2.2', instanceId: 'i' },
    } as Partial<ExternalBrowserStatus>))
    expect(f.el.textContent).not.toContain(f.t('settings.browserExtension.updateAvailable'))
    await act(async () => f.shell.setSettingsDetail('chrome'))
    expect(f.el.textContent).toContain(f.t('settings.browserExtension.updateAvailable'))
    await f.click(f.buttonLabelled(f.el, f.t('settings.browserExtension.openWebStoreUpdate'))!)
    expect(f.ports.chrome.openWebStore).toHaveBeenCalledOnce()
    await f.click(f.buttonLabelled(f.el, f.t('settings.browserExtension.downloadUpdate'))!)
    expect(f.ports.chrome.openDownload).toHaveBeenCalledOnce()
  })

  it('版本相同：详情页不提示', async () => {
    const f = await fixture(production({
      state: 'connected', extensionInstalled: true,
      browser: { name: 'Chrome', version: '159', extensionVersion: '1.2.3', instanceId: 'i' },
    } as Partial<ExternalBrowserStatus>))
    await act(async () => f.shell.setSettingsDetail('chrome'))
    expect(f.el.textContent).not.toContain(f.t('settings.browserExtension.updateAvailable'))
    expect(f.buttonLabelled(f.el, f.t('settings.browserExtension.openWebStoreUpdate'))).toBeUndefined()
    expect(f.buttonLabelled(f.el, f.t('settings.browserExtension.downloadUpdate'))).toBeUndefined()
  })
})

describe('详情页的「Chrome 扩展」行：扩展没装时怎么装', () => {
  const extensionRow = (f: Awaited<ReturnType<typeof fixture>>) => f.rowTitled(f.t('settings.browserExtension.extension'))
  const offlineRow = (f: Awaited<ReturnType<typeof fixture>>) => f.rowTitled(f.t('settings.browserExtension.offlineInstall'))

  it('正式档、有下载地址：主行按钮是「前往应用商店」，下方附「离线安装」行按钮「下载扩展」', async () => {
    const f = await fixture(production())
    await act(async () => f.shell.setSettingsDetail('chrome'))
    const row = extensionRow(f)!
    expect(row).toBeDefined()
    expect(row.textContent).not.toContain('dist/production')
    await f.click(f.buttonLabelled(row, f.t('settings.browserExtension.openWebStore'))!)
    expect(f.ports.chrome.openWebStore).toHaveBeenCalledOnce()

    const fallback = offlineRow(f)!
    expect(fallback).toBeDefined()
    await f.click(f.buttonLabelled(fallback, f.t('settings.browserExtension.downloadExtension'))!)
    expect(f.ports.chrome.openDownload).toHaveBeenCalledOnce()
    expect(f.ports.chrome.openExtensionsPage).not.toHaveBeenCalled()
  })

  it('正式档、没有下载地址：主行仍提供「前往应用商店」，不显示「离线安装」行', async () => {
    const f = await fixture(production({ download: false }))
    await act(async () => f.shell.setSettingsDetail('chrome'))
    const row = extensionRow(f)!
    expect(row).toBeDefined()
    expect(f.buttonLabelled(row, f.t('settings.browserExtension.openWebStore'))).toBeDefined()
    expect(offlineRow(f)).toBeUndefined()
    expect(f.buttonLabelled(f.el, f.t('settings.browserExtension.downloadExtension'))).toBeUndefined()
  })

  it('开发档照旧：说明加载 dist/dev，按钮打开扩展管理页（现有行为）', async () => {
    const f = await fixture(production({ channel: 'dev' }))
    await act(async () => f.shell.setSettingsDetail('chrome'))
    const row = extensionRow(f)!
    expect(row).toBeDefined()
    expect(row.textContent).toContain(f.t('settings.browserExtension.developerInstallHint', { directory: 'apps/browser-extension/dist/dev' }))
    expect(f.buttonLabelled(row, f.t('settings.browserExtension.openWebStore'))).toBeUndefined()
    expect(offlineRow(f)).toBeUndefined()
    await f.click(f.buttonLabelled(row, f.t('settings.browserExtension.openExtensions'))!)
    expect(f.ports.chrome.openExtensionsPage).toHaveBeenCalledOnce()
    expect(f.ports.chrome.openDownload).not.toHaveBeenCalled()
  })
})

describe('「内部」标记', () => {
  const internalOnly = { [KEY]: { available: true, internalOnly: true } }
  const mark = (root: ParentNode, label: string) => root.querySelector(`[role="img"][aria-label="${label}"]`)

  it('受众内部、内部账号：Chrome 行标题旁有「内部」标记', async () => {
    const f = await fixture(production(), { availability: internalOnly, internal: true })
    expect(mark(f.chromeRow()!, f.t('internalUser.markLabel'))).not.toBeNull()
  })

  it('受众内部、外部账号（额外放行的）：不显示', async () => {
    const f = await fixture(production(), { availability: internalOnly, internal: false })
    expect(mark(f.chromeRow()!, f.t('internalUser.markLabel'))).toBeNull()
  })

  it('受众全部：不显示', async () => {
    const f = await fixture(production(), { availability: { [KEY]: { available: true, internalOnly: false } }, internal: true })
    expect(mark(f.chromeRow()!, f.t('internalUser.markLabel'))).toBeNull()
  })
})

describe('远程开关决定 Chrome 分组在不在', () => {
  it('不可用（含配置里没有这个键）→ 没有 Chrome 分组，也不订阅扩展状态', async () => {
    for (const availability of [{ [KEY]: { available: false, internalOnly: false } }, {}]) {
      const f = await fixture(production(), { availability })
      expect(f.chromeSection()).toBeUndefined()
      expect(f.ports.status.handlers.size).toBe(0)
    }
  })

  it('运行中打开，分组当场出现；运行中关掉，分组当场消失、撤掉状态订阅', async () => {
    const f = await fixture(production(), { availability: { [KEY]: { available: false, internalOnly: false } } })
    expect(f.chromeSection()).toBeUndefined()
    await act(async () => f.ports.availability.emit({ [KEY]: { available: true, internalOnly: false } }))
    await vi.waitFor(() => expect(f.chromeSection()).toBeDefined())
    await act(async () => f.ports.availability.emit({ [KEY]: { available: false, internalOnly: false } }))
    await vi.waitFor(() => expect(f.chromeSection()).toBeUndefined())
    expect(f.ports.status.handlers.size).toBe(0)
  })
})

describe('切换语言', () => {
  it('切到英文，商店主引导与离线兜底文案当场换成英文', async () => {
    const f = await fixture(production())
    const en = createMessages('en-US').scope({ 'zh-CN': zhCN, 'en-US': enUS })
    const zh = f.t('settings.browserExtension.guide.storeOpen')
    await act(async () => f.app.foundation.preferences.setLocale('en-US'))
    const english = en.t('settings.browserExtension.guide.storeOpen')
    expect(english).not.toBe(zh)
    expect(f.guide('storeOpen')?.querySelector('.font-medium')?.textContent).toBe(english)
    expect(f.el.textContent).toContain(en.t('settings.browserExtension.guide.storeDescription'))
    await f.click(f.buttonLabelled(f.el, en.t('settings.browserExtension.guide.offlineToggle'))!)
    expect(f.guide('download')?.querySelector('.font-medium')?.textContent).toBe(en.t('settings.browserExtension.guide.download'))
  })
})
