import { isNewerVersion } from './plugin-spec'

/**
 * 远程设备的连接状态给界面的说法。连接失败的每个错误码在 {@link DEVICE_ERRORS}
 * 里写一次：怎么说、要不要自动重连、给用户什么出路。服务层（services/rust/remote-devices.ts）按它决定重连，侧栏、配对框、
 * 会话里的状态条按它显示文案与按钮，各处不再自己判断。
 */

/**
 * 连接失败后给用户的主操作：
 * - `retry`：再连一次（配对被拒、过期这类要用户重新发起的）；
 * - `remove`：这台设备回不来了（被对方移除、登记没了），移除它；
 * - `signIn`：这台电脑没登录，去登录，登录后自动重连；
 * - `upgrade`：对方的版本太旧，到那台设备上升级后重试；
 * - `verify`：对方的身份没核对上，由用户在确认框里决定要不要信任它（{@link needsVerification}）。
 */
export type DeviceAction = 'retry' | 'remove' | 'signIn' | 'upgrade' | 'verify'

interface DeviceErrorRule {
  /** 文案键的后缀（`sidebar.remoteDevices.errors.*`）。 */
  key: string
  /** 没有界面的服务器换一种说法：设备旁多半没有人，原因要到终端里查，直接给出命令。 */
  terminalKey?: string
  /** 网络抖动这类自己会好的按退避自动重连；其余重连也一样，停下等用户操作。 */
  reconnect: boolean
  action: DeviceAction
}

const auto = (key: string, terminalKey?: string): DeviceErrorRule => ({ key, ...(terminalKey === undefined ? {} : { terminalKey }), reconnect: true, action: 'retry' })
const stop = (key: string, action: DeviceAction): DeviceErrorRule => ({ key, reconnect: false, action })

/**
 * 错误码（宿主 `ftai-remote-control/` 之后的部分，见 controller.rs）→ 说法与出路。
 * 配对类的错误不自动重连：每次重连都会在对方设备上新建一个待确认的请求，自动重连只会反复打扰对方。
 */
const DEVICE_ERRORS: Record<string, DeviceErrorRule> = {
  disconnected: auto('disconnected', 'serverDisconnected'),
  'device-offline': auto('deviceOffline', 'serverOffline'),
  'connect-failed': auto('connectFailed'),
  'connect-timeout': auto('connectTimeout'),
  'relay-unavailable': auto('relayUnavailable'),
  'request-failed': auto('requestFailed'),
  'handshake-failed': auto('handshakeFailed'),
  'pairing-rejected': stop('pairingRejected', 'retry'),
  'pairing-expired': stop('pairingExpired', 'retry'),
  'pairing-mismatch': stop('pairingMismatch', 'retry'),
  'pairing-busy': stop('pairingBusy', 'retry'),
  'device-revoked': stop('deviceRevoked', 'remove'),
  'device-not-found': stop('deviceNotFound', 'remove'),
  'unsupported-version': stop('unsupportedVersion', 'upgrade'),
  'host-unsupported': stop('hostUnsupported', 'upgrade'),
  // 对方可能是冒充的：不自动重连，也不给一点就过的「重试」
  'identity-unconfirmed': stop('identityUnconfirmed', 'verify'),
  'identity-unverified': stop('identityUnverified', 'verify'),
  'identity-changed': stop('identityChanged', 'verify'),
  'signed-out': stop('signedOut', 'signIn'),
  'credentials-not-saved': stop('credentialsNotSaved', 'retry'),
  // 这台电脑的宿主上没有控制端的方法：远程控制被停用了，或这个账号不能用
  unknown_method: stop('unavailable', 'retry'),
}

/** 没列出的错误码：说不清原因，按网络问题处理，自动重连。 */
const UNKNOWN: DeviceErrorRule = auto('generic')

/** 一个连接失败的错误码怎么说、要不要自动重连、给什么出路。 */
export function deviceError(code: string): DeviceErrorRule {
  return DEVICE_ERRORS[code] ?? UNKNOWN
}

/** 停在身份没核对上：要用户在确认框里决定。 */
export function needsVerification(status: { kind: string; code?: string }): boolean {
  return status.kind === 'failed' && status.code !== undefined && deviceError(status.code).action === 'verify'
}

/**
 * 给界面的连接状态，只有四种：已连接、连接中（含自动重连）、等配对、未连接（失败了，在退避或停下等用户）。
 * 状态点、禁用说明与发送门禁都按它判断，不各自读连接状态的细节。
 */
export type DeviceHealth = 'ready' | 'connecting' | 'pairing' | 'offline'

export function deviceHealth(status: { kind: string }): DeviceHealth {
  if (status.kind === 'ready') return 'ready'
  if (status.kind === 'pairing') return 'pairing'
  if (status.kind === 'connecting') return 'connecting'
  return 'offline'
}

/** 远程设备连接失败的说明文案键：侧栏的状态行、配对对话框与会话里的状态条共用。 */
export function deviceErrorKey(code: string, device: { os: string; unattended?: boolean }) {
  const { key, terminalKey } = deviceError(code)
  return `sidebar.remoteDevices.errors.${terminalKey && usesTerminal(device) ? terminalKey : key}`
}

/** 一台设备上要用户处理的问题；`command` 是在那台设备的终端里运行的修复命令，没有一条命令能修好的为 null。 */
export interface DeviceIssue {
  kind: 'sandboxMissing' | 'sandboxUnusable' | 'autostartNeedsLinger' | 'autostartOff'
  command: string | null
}

/**
 * 从被控端报来的环境摘要里挑出要处理的问题（宿主侧见 plugins/remote-control/src/health.rs）。没报、不支持与不认识的取值都不算
 * 问题：旧版被控端不报，新版可能多出取值。
 */
export function deviceIssues(host: {
  commandSandbox?: string | null
  sandboxInstallCommand?: string | null
  autostart?: string | null
  autostartFixCommand?: string | null
}): DeviceIssue[] {
  const issues: DeviceIssue[] = []
  if (host.commandSandbox === 'missing') issues.push({ kind: 'sandboxMissing', command: host.sandboxInstallCommand ?? null })
  if (host.commandSandbox === 'unusable') issues.push({ kind: 'sandboxUnusable', command: null })
  if (host.autostart === 'needsLinger') issues.push({ kind: 'autostartNeedsLinger', command: host.autostartFixCommand ?? null })
  if (host.autostart === 'off') issues.push({ kind: 'autostartOff', command: host.autostartFixCommand ?? null })
  return issues
}

/** 配对验证码三位一组显示，同小程序上的显示。 */
export function formatPairingCode(code: string) {
  return code.replace(/^(\d{3})(\d{3})$/, '$1 $2')
}

/** 判断怎么确认配对要看的几项。`unattended` 连上过才知道，第一次配对时只看系统；`appVersion` 不知道时按新版本。 */
export interface PairingTarget {
  os: string
  unattended?: boolean
  appVersion?: string | null
}

/**
 * 在那台设备上怎么确认配对：
 * - `screen`：有桌面端，在界面里输入验证码并点「允许」；
 * - `command`：Linux 与以后台服务运行的没有界面，在终端里运行带验证码的命令；
 * - `legacyCommand`：同上，但 0.16.10 及更早的 `ftai` 没有 `ftai pair`，旧命令不收验证码，运行后再输入。
 */
export type PairingMethod = 'screen' | 'command' | 'legacyCommand'

/** Linux 与以后台服务运行的没有界面，要在终端里操作。 */
function usesTerminal({ os, unattended }: { os: string; unattended?: boolean }) {
  return os === 'linux' || unattended === true
}

/** 从这一版起有 `ftai pair`：比 0.16.10 新的最小版本，0.16.11 的预发布版也算在内。 */
const PAIR_COMMAND_SINCE = '0.16.11-0'

export function pairingMethod(device: PairingTarget): PairingMethod {
  if (!usesTerminal(device)) return 'screen'
  const { appVersion } = device
  // 认不出的版本号（如本地编的 dev）比较不出先后，按新版本
  return appVersion && isNewerVersion(PAIR_COMMAND_SINCE, appVersion) ? 'legacyCommand' : 'command'
}

/** 在那台设备的终端里确认配对的命令（apps/rust-host/crates/cli 的 `ftai pair`）；在界面里确认的没有。 */
export function pairingCommand(method: PairingMethod, code: string): string | null {
  if (method === 'screen') return null
  return method === 'command' ? `ftai pair ${code}` : 'ftai remote pair'
}
