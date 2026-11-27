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
 * - 正式档没装扩展、有下载地址：四行引导——①下载扩展（按钮调 openDownload）②打开开发者模式（按钮打开扩展页）③拖入安装包
 *   ④确认连接；分组说明写明不在商店、要开发者模式、开关是灰的时联系管理员；
 * - 没有下载地址：引导分组只有一句「这个版本没有提供扩展下载」，没有按钮；
 * - 协议不符：Chrome 行与详情页提示「需要更新」，下载按钮只在详情页；版本落后：只在详情页提示「有新版扩展」；
 * - 详情页「Chrome 扩展」行在扩展没装时：正式档给「下载扩展」或「这个版本没有提供扩展下载」，开发档照旧说明加载 dist/dev；
 * - 受众为内部时 Chrome 行标题旁有「内部」标记（只给内部用户看）；
 * - 远程开关关着时整个 Chrome 分组不在，运行中打开 / 关掉当场出现 / 消失；
 * - 切换语言，引导文案当场换成另一种语言；商店入口已不存在。
 * 文案键：`settings.browserExtension.guide.{download,enableDeveloperMode,dragInstall,confirm,downloadDescription,downloadUnavailable}`、
 * `settings.browserExtension.{downloadExtension,downloadUpdate,updateRequired,updateAvailable}`。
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

describe('正式档下载引导', () => {
  it('四行引导：①下载扩展有按钮、调 openDownload 一次；②打开开发者模式有按钮、打开扩展页；③④没有按钮', async () => {
    const f = await fixture(production())
    for (const key of ['download', 'enableDeveloperMode', 'dragInstall', 'confirm']) expect(f.guide(key), key).toBeDefined()
    const download = f.guide('download')!.querySelector('button')!
    await f.click(download)
    expect(f.ports.chrome.openDownload).toHaveBeenCalledOnce()
    expect(f.ports.chrome.openExtensionsPage).not.toHaveBeenCalled()
    await f.click(f.guide('enableDeveloperMode')!.querySelector('button')!)
    expect(f.ports.chrome.openExtensionsPage).toHaveBeenCalledOnce()
    expect(f.guide('dragInstall')!.querySelector('button')).toBeNull()
    expect(f.guide('confirm')!.querySelector('button')).toBeNull()
    // 开发档的构建与加载步骤不出现
    for (const key of ['build', 'loadUnpacked']) expect(f.guide(key), key).toBeUndefined()
  })

  it('分组说明：扩展不在 Chrome 应用商店、要在开发者模式下安装；开关是灰的时联系管理员', async () => {
    const f = await fixture(production())
    expect(f.el.textContent).toContain(f.t('settings.browserExtension.guide.downloadDescription'))
  })

  it('「下载扩展」打开期间禁用、只提交一次，结束后可以再点', async () => {
    const f = await fixture(production())
    let finish!: (value: never) => void
    f.ports.chrome.openDownload.mockImplementation(() => new Promise((resolve) => { finish = resolve }))
    const button = f.guide('download')!.querySelector('button')!
    await act(async () => { button.click(); button.click() })
    expect(f.ports.chrome.openDownload).toHaveBeenCalledOnce()
    expect(button.disabled).toBe(true)
    await act(async () => finish({ ok: true, data: { ok: true } } as never))
    expect(button.disabled).toBe(false)
  })

  it('打开失败（没装 Chrome）：显示「无法打开」的说明，可以重试', async () => {
    const f = await fixture(production())
    f.ports.chrome.openDownload.mockResolvedValue({ ok: false, error: { code: 'chrome_open_failed', message: 'chrome_open_failed' } } as never)
    await f.click(f.guide('download')!.querySelector('button')!)
    expect(f.el.querySelector('[role="alert"]')?.textContent).toBe(f.t('settings.browserExtension.errors.chrome_open_failed'))
  })

  it('点「下载扩展」经真实服务走已登记的 openDownload 通道，不带参数', async () => {
    const f = await fixture(production())
    const invoke = vi.fn(async () => ({ ok: true, data: { ok: true } }))
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: { invoke } })
    cleanup.push(async () => { delete (window as unknown as Record<string, unknown>).electronAPI })
    f.ports.chrome.openDownload.mockImplementation(browserExternalService.openDownload)
    await f.click(f.guide('download')!.querySelector('button')!)
    expect(invoke.mock.calls).toEqual([['browser_external_open_download', undefined]])
  })
})

describe('没有下载地址', () => {
  it('引导分组只有一句「这个版本没有提供扩展下载」，没有四行，也没有下载按钮', async () => {
    const f = await fixture(production({ download: false }))
    expect(f.el.textContent).toContain(f.t('settings.browserExtension.guide.downloadUnavailable'))
    for (const key of ['download', 'enableDeveloperMode', 'dragInstall', 'confirm']) expect(f.guide(key), key).toBeUndefined()
    expect(f.buttonLabelled(f.el, f.t('settings.browserExtension.downloadExtension'))).toBeUndefined()
    expect(f.ports.chrome.openDownload).not.toHaveBeenCalled()
  })
})

describe('开发档', () => {
  it('照旧构建 + 加载 dist/dev 四步，不显示下载', async () => {
    const f = await fixture(production({ channel: 'dev' }))
    for (const key of ['build', 'developerMode', 'loadUnpacked', 'verify']) expect(f.guide(key), key).toBeDefined()
    expect(f.guide('download')).toBeUndefined()
    expect(f.el.textContent).not.toContain(f.t('settings.browserExtension.guide.downloadUnavailable'))
  })
})

describe('需要更新与有新版', () => {
  const mismatch = production({
    state: 'version_mismatch', upgrade: 'extension', appProtocolVersion: 8, extensionProtocolVersion: 7, extensionInstalled: true,
  } as Partial<ExternalBrowserStatus>)

  it('协议不符：Chrome 行提示「需要更新」；详情页同样提示，并给「下载新版扩展」，点了调 openDownload', async () => {
    const f = await fixture(mismatch)
    expect(f.chromeRow()!.textContent).toContain(f.t('settings.browserExtension.updateRequired'))
    await act(async () => f.shell.setSettingsDetail('chrome'))
    expect(f.el.textContent).toContain(f.t('settings.browserExtension.updateRequired'))
    const button = f.buttonLabelled(f.el, f.t('settings.browserExtension.downloadUpdate'))
    expect(button).toBeDefined()
    await f.click(button!)
    expect(f.ports.chrome.openDownload).toHaveBeenCalledOnce()
  })

  it('主列表 Chrome 行只有「需要更新」文字和「管理」按钮，没有下载按钮', async () => {
    const f = await fixture(mismatch)
    const row = f.chromeRow()!
    expect(row.textContent).toContain(f.t('settings.browserExtension.updateRequired'))
    expect(f.buttonLabelled(row, f.t('settings.browserExtension.manage'))).toBeDefined()
    expect(f.buttonLabelled(row, f.t('settings.browserExtension.downloadUpdate'))).toBeUndefined()
    expect(f.buttonLabelled(row, f.t('settings.browserExtension.downloadExtension'))).toBeUndefined()
    expect(row.querySelectorAll('button')).toHaveLength(1)
  })

  it('协议不符但构建没有下载地址：照常提示「需要更新」，详情页下载按钮的位置换成「这个版本没有提供扩展下载」', async () => {
    const f = await fixture({ ...mismatch, download: false } as ExternalBrowserStatus)
    expect(f.chromeRow()!.textContent).toContain(f.t('settings.browserExtension.updateRequired'))
    await act(async () => f.shell.setSettingsDetail('chrome'))
    expect(f.el.textContent).toContain(f.t('settings.browserExtension.updateRequired'))
    expect(f.el.textContent).toContain(f.t('settings.browserExtension.guide.downloadUnavailable'))
    expect(f.buttonLabelled(f.el, f.t('settings.browserExtension.downloadUpdate'))).toBeUndefined()
    expect(f.ports.chrome.openDownload).not.toHaveBeenCalled()
  })

  it('构建没有下载地址时，版本落后也不提示「有新版扩展」，没有下载按钮', async () => {
    const f = await fixture(production({
      state: 'connected', extensionInstalled: true, download: false,
      browser: { name: 'Chrome', version: '159', extensionVersion: '1.2.2', instanceId: 'i' },
    } as Partial<ExternalBrowserStatus>))
    await act(async () => f.shell.setSettingsDetail('chrome'))
    expect(f.el.textContent).not.toContain(f.t('settings.browserExtension.updateAvailable'))
    expect(f.buttonLabelled(f.el, f.t('settings.browserExtension.downloadUpdate'))).toBeUndefined()
  })

  it('协议没变、扩展版本落后：只有详情页提示「有新版扩展」并给下载按钮，主列表不提示', async () => {
    const f = await fixture(production({
      state: 'connected', extensionInstalled: true,
      browser: { name: 'Chrome', version: '159', extensionVersion: '1.2.2', instanceId: 'i' },
    } as Partial<ExternalBrowserStatus>))
    expect(f.el.textContent).not.toContain(f.t('settings.browserExtension.updateAvailable'))
    await act(async () => f.shell.setSettingsDetail('chrome'))
    expect(f.el.textContent).toContain(f.t('settings.browserExtension.updateAvailable'))
    const button = f.buttonLabelled(f.el, f.t('settings.browserExtension.downloadUpdate'))
    expect(button).toBeDefined()
    await f.click(button!)
    expect(f.ports.chrome.openDownload).toHaveBeenCalledOnce()
  })

  it('版本相同：详情页不提示', async () => {
    const f = await fixture(production({
      state: 'connected', extensionInstalled: true,
      browser: { name: 'Chrome', version: '159', extensionVersion: '1.2.3', instanceId: 'i' },
    } as Partial<ExternalBrowserStatus>))
    await act(async () => f.shell.setSettingsDetail('chrome'))
    expect(f.el.textContent).not.toContain(f.t('settings.browserExtension.updateAvailable'))
    expect(f.buttonLabelled(f.el, f.t('settings.browserExtension.downloadUpdate'))).toBeUndefined()
  })
})

describe('详情页的「Chrome 扩展」行：扩展没装时怎么装', () => {
  const extensionRow = (f: Awaited<ReturnType<typeof fixture>>) => f.rowTitled(f.t('settings.browserExtension.extension'))

  it('正式档、有下载地址：这一行的按钮是「下载扩展」，点了调 openDownload；不再让人去加载 dist/production', async () => {
    const f = await fixture(production())
    await act(async () => f.shell.setSettingsDetail('chrome'))
    const row = extensionRow(f)!
    expect(row).toBeDefined()
    expect(row.textContent).not.toContain('dist/production')
    expect(row.textContent).not.toContain(f.t('settings.browserExtension.developerInstallHint', { directory: 'apps/browser-extension/dist/production' }))
    const button = f.buttonLabelled(row, f.t('settings.browserExtension.downloadExtension'))
    expect(button).toBeDefined()
    await f.click(button!)
    expect(f.ports.chrome.openDownload).toHaveBeenCalledOnce()
    expect(f.ports.chrome.openExtensionsPage).not.toHaveBeenCalled()
  })

  it('正式档、没有下载地址：这一行说明「这个版本没有提供扩展下载」，没有下载按钮', async () => {
    const f = await fixture(production({ download: false }))
    await act(async () => f.shell.setSettingsDetail('chrome'))
    const row = extensionRow(f)!
    expect(row).toBeDefined()
    expect(row.textContent).toContain(f.t('settings.browserExtension.guide.downloadUnavailable'))
    expect(row.textContent).not.toContain('dist/production')
    expect(f.buttonLabelled(row, f.t('settings.browserExtension.downloadExtension'))).toBeUndefined()
    expect(f.ports.chrome.openDownload).not.toHaveBeenCalled()
  })

  it('开发档照旧：说明加载 dist/dev，按钮打开扩展管理页（现有行为）', async () => {
    const f = await fixture(production({ channel: 'dev' }))
    await act(async () => f.shell.setSettingsDetail('chrome'))
    const row = extensionRow(f)!
    expect(row).toBeDefined()
    expect(row.textContent).toContain(f.t('settings.browserExtension.developerInstallHint', { directory: 'apps/browser-extension/dist/dev' }))
    expect(f.buttonLabelled(row, f.t('settings.browserExtension.downloadExtension'))).toBeUndefined()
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

describe('切换语言与商店入口', () => {
  it('切到英文，引导与说明当场换成英文文案', async () => {
    const f = await fixture(production())
    const en = createMessages('en-US').scope({ 'zh-CN': zhCN, 'en-US': enUS })
    const zh = f.t('settings.browserExtension.guide.download')
    await act(async () => f.app.foundation.preferences.setLocale('en-US'))
    const english = en.t('settings.browserExtension.guide.download')
    expect(english).not.toBe(zh)
    expect(f.guide('download')?.querySelector('.font-medium')?.textContent).toBe(english)
    expect(f.el.textContent).toContain(en.t('settings.browserExtension.guide.downloadDescription'))
  })

  it('商店入口不存在：服务上没有 openWebStore，页面上没有商店两步', async () => {
    expect(browserExternalService).not.toHaveProperty('openWebStore')
    const f = await fixture(production())
    expect(f.el.textContent).not.toContain('chromewebstore')
    expect(f.ports.chrome.openWebStore).not.toHaveBeenCalled()
    for (const key of ['storeOpen', 'storeInstall']) expect(f.guide(key), key).toBeUndefined()
  })
})
