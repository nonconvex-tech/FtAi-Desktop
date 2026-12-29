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
 * - `upgrade`：对方的版本太旧，到那台设备上升级后重试。
 */
export type DeviceAction = 'retry' | 'remove' | 'signIn' | 'upgrade'

interface DeviceErrorRule {
  /** 文案键的后缀（`sidebar.remoteDevices.errors.*`）。 */
  key: string
  /** 网络抖动这类自己会好的按退避自动重连；其余重连也一样，停下等用户操作。 */
  reconnect: boolean
  action: DeviceAction
}

const auto = (key: string): DeviceErrorRule => ({ key, reconnect: true, action: 'retry' })
const stop = (key: string, action: DeviceAction): DeviceErrorRule => ({ key, reconnect: false, action })

/**
 * 错误码（宿主 `ftai-remote-control/` 之后的部分，见 controller.rs）→ 说法与出路。
 * 配对类的错误不自动重连：每次重连都会在对方设备上新建一个待确认的请求，自动重连只会反复打扰对方。
 */
const DEVICE_ERRORS: Record<string, DeviceErrorRule> = {
  disconnected: auto('disconnected'),
  'device-offline': auto('deviceOffline'),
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
export function deviceErrorKey(code: string) {
  return `sidebar.remoteDevices.errors.${deviceError(code).key}`
}

/** 配对验证码三位一组显示，同小程序上的显示。 */
export function formatPairingCode(code: string) {
  return code.replace(/^(\d{3})(\d{3})$/, '$1 $2')
}
