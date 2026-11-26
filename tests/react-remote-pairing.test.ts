// @vitest-environment jsdom
import { act, createElement as h, StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { createRemoteControl, type ControlPort } from '../packages/plugins/remote-control/src/client/react/runtime'
import { createPairingDialog } from '../packages/plugins/remote-control/src/client/react/PairingDialog'
import { createPopover } from '../packages/plugins/remote-control/src/client/react/Popover'
import { createSettings } from '../packages/plugins/remote-control/src/client/react/Settings'
import { ConnectedDevicesSection } from '../packages/plugins/remote-control/src/client/react/ConnectedDevices'
import { CoreMessagesProvider } from '@/composables/react/useCoreMessages'
import { createApplication } from '@/stores/react/application'
import { applicationFixture } from './helpers/react-application'
import { TooltipProvider } from '@/components/react/ui/Tooltip'
import { useEscapeStop } from '@/composables/react/useEscapeStop'
import { ApplicationProvider } from '@/composables/react/useApplication'
import type { MessageScope } from '@ftai/plugin-sdk/features'
import type { RemoteControlState } from '../packages/plugins/remote-control/src/types'
import type { RemotePairingAnswer } from '../packages/plugins/remote-control/src/client/host-types'
import zh from '../packages/plugins/remote-control/src/client/i18n/zh-CN'

const account = vi.hoisted(() => ({ user: { id: 'a', activeCompanyId: 'c' } as { id: string, activeCompanyId: string } | null, signIn: vi.fn() }))
const openFeatureDetail = vi.hoisted(() => vi.fn())
// 这台电脑不能控制别的设备：设备中心的第二段不出现，这里只测「这台电脑」一段
const noDevices = vi.hoisted(() => ({ supported: false, devices: [], loadFailed: false, add() {}, addServer() {}, retry() {}, remove() {}, reload() {}, reveal() {} }))
const notice = vi.hoisted(() => ({ showNotice: vi.fn() }))
vi.mock('../packages/plugin-sdk-internal/lib/app.js', () => ({ useAccount: () => account, usePermissionPreference: () => ({ mode: 'autoReview', ready: true, remember: async () => {} }), useOpenFeatureDetail: () => openFeatureDetail, useConnectedDevices: () => noDevices, useAddableDevices: () => ({ devices: [], failed: false, adding: null, add() {}, reload() {} }) }))
// SDK 是运行时由加载器提供的公开入口；组件仍用应用的真实 Radix 封装，不替换弹层行为。
vi.mock('../packages/plugin-sdk/lib/app.js', async () => ({
  ...await import('@/components/react/ui/Dialog'), ...await import('@/components/react/ui/Button'), ...await import('@/components/react/ui/Input'),
  ...await import('@/components/react/ui/Popover'), ...await import('@/components/react/ui/Tooltip'), ...await import('@/components/react/ui/Switch'),
  ...await import('@/components/react/settings/SettingsPage'), ...await import('@/components/react/settings/SettingsGroup'), ...await import('@/components/react/settings/SettingsRow'),
  useMessages: (scope: unknown) => scope,
  useShellNotice: () => notice,
}))
const cleanups: (() => Promise<void>)[] = []
afterEach(async () => { vi.useRealTimers(); notice.showNotice.mockClear(); for (const f of cleanups.splice(0).reverse()) await f(); vi.unstubAllGlobals(); vi.restoreAllMocks(); document.body.replaceChildren(); account.user = { id: 'a', activeCompanyId: 'c' }; account.signIn.mockClear() })
const request = (id: string) => ({ requestId: id, deviceId: id, deviceName: id, expiresAt: Date.now()+120000 })
const deferred = <T>() => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}
/** `settings` 时同时挂上设置页（导航栏面板里不该有开关，别的用例不挂它）。 */
async function fixture({ settings = false } = {}) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  const a = createApplication(applicationFixture().services); await a.ready
  let emit!: (state: RemoteControlState) => void
  const runtime = createRemoteControl(vi.fn(), vi.fn())
  const port: ControlPort = { watch: handler => { emit = handler; return () => {} }, turnOn: vi.fn(async () => {}), turnOff: vi.fn(async () => {}), setPairing: vi.fn(async () => {}), respondPairing: vi.fn(async (): Promise<RemotePairingAnswer> => 'approved'), revokeDevice: vi.fn(async () => {}), setPermissionMode: vi.fn(async () => {}), entryCode: vi.fn(async () => 'data:image/png;base64,proof') }
  runtime.bind(port); runtime.setIdentity(JSON.stringify(['a','c'])); runtime.setPreference('autoReview', true, async () => {})
  const container = document.createElement('div'); document.body.append(container); const root = createRoot(container)
  const scope = { t: (key: string, args: Record<string,unknown> = {}) => { let text: any = zh; for (const k of key.split('.')) text = text[k]; return String(text).replace(/\{(\w+)\}/g, (_, k) => String(args[k])) }, n: String, d: () => '2024/10/28 12:30', locale: () => 'zh-CN' } as unknown as MessageScope
  const Pairing = createPairingDialog(runtime, scope), Popover = createPopover(runtime, scope), Settings = createSettings(runtime, scope)
  function Probe() { const armed = useEscapeStop(a, 's', true); return h('output', null, String(armed)) }
  const stop = vi.spyOn(a.sending, 'stop'); vi.spyOn(a, 'isSessionVisible').mockReturnValue(true)
  a.chat.store.setState({ sessions: new Map([['s', { running: true } as never]]) })
  const render = () => act(async () => root.render(h(StrictMode, null, h(ApplicationProvider, { application: a }, h(CoreMessagesProvider, { messages: a.foundation.messages }, h(TooltipProvider, null, h(Probe), h(Popover), h(Pairing), settings && h(Settings)))))))
  await render()
  const host: RemoteControlState = { enabled:true, pairing:'required', connection:'connected', serverId:'server', permissionMode:'autoReview', drivenSessionIds:[], pairingRequests:[], trustedDevices:[] }
  const push = (changes: Partial<RemoteControlState>) => act(async () => emit({ ...host, ...changes }))
  cleanups.push(async () => { await act(async () => root.unmount()); runtime.dispose(); a.dispose() })
  return { runtime, port, render, push, stop, container, scope }
}
async function click(button: Element) { await act(async () => button.dispatchEvent(new MouseEvent('click', { bubbles:true }))) }
async function esc() { await act(async () => document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key:'Escape', bubbles:true, cancelable:true }))) }
async function type(value: string) {
  const input = document.querySelector<HTMLInputElement>('[role=dialog] input')!
  // React 受控输入要经原型上的 setter 写值，再发 input 事件，才会走 onChange。
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value); input.dispatchEvent(new Event('input', { bubbles:true })) })
}
const button = (text: string) => [...document.querySelectorAll('button')].find(el => el.textContent === text)!
/** 打开设备中心并进「用手机连接」子页（二维码在那里）。 */
async function openConnect(runtime: ReturnType<typeof createRemoteControl>) {
  await act(async () => runtime.setOpen(true))
  await click(button(zh.connect.entry))
}
it('真实 Dialog 要输入手机上的验证码；允许成功提示一声，Esc 是稍后处理、不答复，也不武装停止；设备中心找回后点拒绝才拒绝', async () => {
  const f = await fixture(); await f.push({ pairingRequests:[request('first'),request('second')] })
  expect(document.querySelector('[role=dialog]')?.textContent).not.toMatch(/\d{3} \d{3}/)
  await type('123 45')
  expect(button('允许').disabled).toBe(true)
  // 照手机上 3 位一组的显示输入，空格不算
  await type('123 456')
  await click(button('允许'))
  expect(f.port.respondPairing).toHaveBeenCalledExactlyOnceWith('first', '123456')
  expect(notice.showNotice).toHaveBeenCalledExactlyOnceWith('success', '已授权「first」，后续连接免验证')
  expect(document.querySelector('[role=dialog]')?.textContent).toContain('second')
  expect(document.querySelector<HTMLInputElement>('[role=dialog] input')!.value).toBe('')
  await esc()
  expect(f.port.respondPairing).toHaveBeenCalledOnce()
  expect(document.querySelector('[role=dialog]')).toBeNull()
  expect(f.container.querySelector('output')?.textContent).toBe('false'); expect(f.stop).not.toHaveBeenCalled()
  // 放下的请求在设备中心找回
  await act(async () => f.runtime.setOpen(true))
  await click(button('1 台设备待确认配对'))
  expect(document.querySelector('[role=dialog]')?.textContent).toContain('second')
  await click(button('拒绝'))
  expect(f.port.respondPairing).toHaveBeenLastCalledWith('second', null)
})
it.each(['close','outside'])('%s 关闭是稍后处理，不拒绝', async kind => {
  const f = await fixture(); await f.push({ pairingRequests:[request('first')] })
  if (kind === 'close') await click(document.querySelector('[role=dialog] button[aria-label]')!)
  else {
    const dialog = document.querySelector('[role=dialog]')!, outside = document.createElement('div'); document.body.append(outside)
    // Radix 在下一帧开启 document pointerdown 监听。
    await new Promise(resolve => setTimeout(resolve, 5))
    await act(async () => { outside.dispatchEvent(Object.assign(new Event('pointerdown', { bubbles:true }), { pointerType:'mouse', button:0, ctrlKey:false })); outside.dispatchEvent(new MouseEvent('click', { bubbles:true })) })
    expect(dialog.isConnected).toBe(false)
  }
  expect(f.port.respondPairing).not.toHaveBeenCalled()
  expect(f.runtime.getSnapshot()).toMatchObject({ currentPairing: null, deferredPairings: 1 })
})
it.each([['mismatch', zh.pairing.mismatchTitle], ['locked', zh.pairing.lockedTitle]] as const)('验证码%s时换成失败说明，关掉后才轮到下一个请求', async (answer, title) => {
  const f = await fixture(); vi.mocked(f.port.respondPairing).mockResolvedValueOnce(answer)
  await f.push({ pairingRequests:[request('first'),request('second')] })
  await type('654321'); await click(button('允许'))
  const dialog = document.querySelector('[role=dialog]')!
  // 输错一次的说明里点名那台设备；冷却说明不针对某一台
  expect(dialog.textContent).toContain(title); if (answer === 'mismatch') expect(dialog.textContent).toContain('「first」')
  await click(button('知道了'))
  expect(document.querySelector('[role=dialog]')?.textContent).toContain('second')
  expect(f.port.respondPairing).toHaveBeenCalledExactlyOnceWith('first', '654321')
})
it('被另一个 FtAi 接管时收起二维码并说明情况，不再取小程序码，也失去驱动权', async () => {
  const f = await fixture(), entryCode = vi.spyOn(f.port, 'entryCode'), qr = () => document.querySelector(`img[alt="${zh.qrAlt}"]`)
  await f.push({ drivenSessionIds:['s'] })
  await openConnect(f.runtime)
  expect(qr()).not.toBeNull(); expect(f.runtime.drives('s')).toBe(true)
  await f.push({ connection:'replaced', drivenSessionIds:['s'] })
  expect(qr()).toBeNull(); expect(f.runtime.drives('s')).toBe(false)
  expect(document.querySelector('[data-panel-status]')?.textContent).toBe(zh.status.replaced)
  expect(document.body.textContent).toContain(zh.qrReplaced)
  expect(entryCode).toHaveBeenCalledOnce()
})
it('账号切换隐藏旧配对；已配对的手机挂在这台电脑下，移除要二次确认后走本代端口；开关在这一行上，关掉走本代端口', async () => {
  const f = await fixture(); await f.push({ pairingRequests:[request('first')], trustedDevices:[{deviceId:'d',deviceName:'Test phone',lastSeenAt:1,pairedAt:1}] })
  account.user!.id='b'; await f.render(); expect(document.querySelector('[role=dialog]')).toBeNull(); expect(f.port.respondPairing).not.toHaveBeenCalled()
  account.user!.id='a'; await f.render(); await f.push({ trustedDevices:[{deviceId:'d',deviceName:'Test phone',lastSeenAt:1,pairedAt:1}] })
  await act(async () => f.runtime.setOpen(true))
  expect(document.body.textContent).toContain('最近连接 2024/10/28 12:30')
  await click(document.querySelector('button[aria-label="移除「Test phone」"]')!)
  expect(f.port.revokeDevice).not.toHaveBeenCalled()
  expect(document.body.textContent).toContain('移除「Test phone」？')
  await click(button('移除'))
  expect(f.port.revokeDevice).toHaveBeenCalledExactlyOnceWith('d')
  await act(async () => f.runtime.setOpen(true))
  const toggle = document.querySelector<HTMLButtonElement>(`[role=switch][aria-label="${zh.toggle}"]`)!
  expect(toggle.getAttribute('aria-checked')).toBe('true')
  // 关闭先确认：取消不关，确认才关
  await click(toggle)
  expect(document.body.textContent).toContain(zh.turnOff.description)
  await click(button(zh.cancel))
  expect(f.port.turnOff).not.toHaveBeenCalled()
  await act(async () => f.runtime.setOpen(true))
  await click(document.querySelector<HTMLButtonElement>(`[role=switch][aria-label="${zh.toggle}"]`)!)
  await click(button(zh.turnOff.confirm))
  expect(f.port.turnOff).toHaveBeenCalledOnce()
})
it('二维码失败后无需重开弹层即可重试，入口同时提供非颜色的状态名称', async () => {
  const f = await fixture(); await f.push()
  const entry = document.querySelector<HTMLButtonElement>('button[aria-label="远程控制 · 已连接"]')!
  expect(entry).not.toBeNull()
  expect(document.getElementById(entry.getAttribute('aria-describedby')!)?.textContent).toBe('打开远程控制面板')
  expect(document.querySelector('span[role="status"]')?.textContent).toBe('已连接')
  vi.mocked(f.port.entryCode).mockRejectedValueOnce(new Error('network'))
  await openConnect(f.runtime)
  expect(document.body.textContent).toContain(zh.qrFailed)
  await click(button('重试'))
  expect(f.port.entryCode).toHaveBeenCalledTimes(2)
  expect(document.querySelector(`img[alt="${zh.qrAlt}"]`)).not.toBeNull()
  expect(document.body.textContent).toContain(zh.onboarding.scan)
})
it('验证期间保留当前设备并显示进度；过期结果关闭后才展示下一请求', async () => {
  const f = await fixture(), gate = deferred<'mismatch'>()
  vi.mocked(f.port.respondPairing).mockReturnValueOnce(gate.promise)
  await f.push({ pairingRequests:[request('first'),request('second')] })
  expect(document.querySelector('[role=dialog]')?.textContent).toContain('剩余 120 秒')
  await type('123456'); await click(button('允许'))
  expect(button('正在验证…').disabled).toBe(true)
  expect(document.querySelector<HTMLInputElement>('[role=dialog] input')!.disabled).toBe(true)
  expect(document.querySelector('[role=dialog]')?.textContent).toContain('first')
  expect(document.querySelector('[role=dialog]')?.textContent).not.toContain('second')
  // 后面还有一份在等：先说一声
  expect(document.querySelector('[data-pairing-queued]')?.textContent).toBe('另有 1 台设备等待确认')
  await act(async () => { gate.resolve('mismatch'); await gate.promise })
  expect(document.querySelector('[role=dialog]')?.textContent).toContain(zh.pairing.mismatchTitle)
  await click(button('知道了'))
  expect(document.querySelector('[role=dialog]')?.textContent).toContain('second')
})
it('输入期间到期会说明所属设备，不会直接跳到下一台', async () => {
  const f = await fixture()
  // 到期由用例推进：真实的短时限在机器忙时会抢在输入之前到，弹窗就没了
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  const stale = { ...request('stale'), expiresAt: Date.now() + 30_000 }
  await f.push({ pairingRequests:[stale,request('next')] })
  await type('123')
  await act(async () => { vi.advanceTimersByTime(30_000) })
  expect(document.querySelector('[role=dialog]')?.textContent).toContain(zh.pairing.expiredTitle)
  expect(document.querySelector('[role=dialog]')?.textContent).toContain('stale')
  expect(document.querySelector('[role=dialog]')?.textContent).not.toContain('next')
  await click(button('知道了'))
  expect(document.querySelector('[role=dialog]')?.textContent).toContain('next')
  expect(document.querySelector<HTMLInputElement>('[role=dialog] input')!.value).toBe('')
})
it('长设备名可悬浮查看，20 台已配对的手机都保留移除入口', async () => {
  const f = await fixture()
  const longName = 'My very long phone name 中文长设备名称 with a unique suffix'
  const trustedDevices = Array.from({ length:20 }, (_, index) => ({ deviceId:`d${index}`, deviceName:index === 0 ? longName : `Phone ${index}`, pairedAt:1, lastSeenAt:1 }))
  await f.push({ trustedDevices }); await act(async () => f.runtime.setOpen(true))
  const list = document.querySelector<HTMLUListElement>('ul[aria-label="已配对设备"]')!
  expect(list.querySelector(`[title="${longName}"]`)).not.toBeNull()
  expect(list.querySelectorAll('button[aria-label^="移除"]')).toHaveLength(20)
  expect(list.textContent).toContain('2024/10/28 12:30')
})
it('开关关着时这台电脑是引导卡；点开启就按设置里的配对方式打开，不另问，接着进扫码页', async () => {
  const f = await fixture(); await f.push({ enabled:false, pairing:'none', connection:'disabled', serverId:null })
  await act(async () => f.runtime.setOpen(true))
  expect(document.querySelector('[data-panel-status]')?.textContent).toBe(zh.promo.off)
  expect(document.querySelector(`img[alt="${zh.qrAlt}"]`)).toBeNull()
  expect(document.querySelector('[role=switch]')).toBeNull()
  expect(document.querySelector('button[aria-label="远程控制 · 未开启"]')).not.toBeNull()
  expect(document.body.textContent).toContain(zh.promo.title)
  await click(button(zh.promo.action))
  expect(f.port.turnOn).toHaveBeenCalledExactlyOnceWith('none')
  expect(document.querySelector('input[type=radio]')).toBeNull()
  expect(f.runtime.getSnapshot().open).toBe(true)
  await f.push({ pairing:'none' })
  expect(document.querySelector(`img[alt="${zh.qrAlt}"]`)).not.toBeNull()
  // 配对方式在「功能与插件」里这一行的设置页里改
  await click(button(zh.connect.change))
  expect(openFeatureDetail).toHaveBeenCalledExactlyOnceWith('remote-control')
})
it('没登录时入口照常在，引导卡的出路是去登录；已配对手机的最近连接写相对时间', async () => {
  const f = await fixture()
  account.user = null; await f.render()
  await act(async () => f.runtime.setOpen(true))
  expect(document.querySelector('button[aria-label="远程控制 · 未开启"]')).not.toBeNull()
  expect(document.querySelector('[data-panel-status]')?.textContent).toBe(zh.signInFirst)
  expect([...document.querySelectorAll('button')].some(b => b.textContent === zh.promo.action)).toBe(false)
  await click(button(zh.signIn))
  expect(account.signIn).toHaveBeenCalledOnce()
  expect(f.port.turnOn).not.toHaveBeenCalled()

  account.user = { id: 'a', activeCompanyId: 'c' }; await f.render()
  await f.push({ trustedDevices:[{ deviceId:'d', deviceName:'Test phone', lastSeenAt:Date.now() - 3 * 60_000, pairedAt:1 }] })
  await act(async () => f.runtime.setOpen(true))
  expect(document.body.textContent).toContain('3分钟前')
})
it('不要配对时面板不再讲输入验证码，只说同账号直接连上', async () => {
  const f = await fixture(); await f.push({ pairing:'none' })
  await openConnect(f.runtime)
  expect(document.body.textContent).toContain(zh.onboarding.direct)
  expect(document.body.textContent).not.toContain(zh.onboarding.enter)
})
it('设置页只有配对方式一行（开关是应用放在前面的那一个）：关着时也能改，只存配对方式、不开启', async () => {
  const f = await fixture({ settings:true }); await f.push({ enabled:false, connection:'disabled', serverId:null })
  const toggle = () => document.querySelector<HTMLButtonElement>(`[role=switch][aria-label="${zh.settings.pairing}"]`)
  expect(document.querySelectorAll('[role=switch]')).toHaveLength(1)
  expect(toggle()?.getAttribute('aria-checked')).toBe('true')
  // 关掉配对确认会降低安全，先确认
  await click(toggle()!)
  expect(f.port.setPairing).not.toHaveBeenCalled()
  expect(document.body.textContent).toContain(zh.pairingOff.description)
  await click(button(zh.pairingOff.confirm))
  expect(f.port.setPairing).toHaveBeenCalledExactlyOnceWith('none')
  expect(f.port.turnOn).not.toHaveBeenCalled()

  await f.push({ pairing:'none' })
  expect(toggle()?.getAttribute('aria-checked')).toBe('false')
  await click(toggle()!)
  expect(f.port.setPairing).toHaveBeenLastCalledWith('required')
  expect(f.port.turnOn).not.toHaveBeenCalled()
})

it('我连接的设备：停下的失败用警示色写原因并给重试按钮，整行的读屏名称带上状态与待处理数', async () => {
  const f = await fixture()
  const retry = vi.fn()
  const devices = { ...noDevices, supported: true, retry, devices: [
    { id: 'd1', name: 'build-01', os: 'linux', status: { kind: 'failed', reason: '配对已过期', retrying: false }, pending: 2 },
  ] } as never
  const container = document.createElement('div'); document.body.append(container)
  const root = createRoot(container); cleanups.push(async () => act(async () => root.unmount()))
  await act(async () => root.render(h(TooltipProvider, null, h(ConnectedDevicesSection, { devices, scope: f.scope, close() {} }))))
  const row = container.querySelector('[data-connected-device="d1"] button')!
  expect(row.getAttribute('aria-label')).toBe('在侧栏查看「build-01」，配对已过期，2 条对话需要处理')
  expect(container.querySelector('[title="配对已过期"]')?.closest('.text-warning')).not.toBeNull()
  await click(button(zh.retry))
  expect(retry).toHaveBeenCalledWith('d1')
})
