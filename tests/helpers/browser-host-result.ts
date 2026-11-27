/**
 * 宿主把浏览器工具的结构化结果整理成模型拿到的内容（0.12 TS 宿主一半的 result.ts 与 boundary.ts），只给根测试按「模型拿到的
 * 结果」断言用。真正的实现是 Rust 宿主的 apps/rust-host/plugins/browser/src/result.rs；两边都对着同两份样例
 * apps/rust-host/plugins/browser/tests/results-0.12.jsonl 与 results-since-0.12.jsonl（0.12 之后新增的规则，按规则手写）核对
 * （这里的见 tests/browser-host-result.test.ts），改了整理规则要一起改，并在后一份里补样例。提示词取 Rust 一侧的 browser.json，
 * 不另存一份。
 */
import type { BrowserContentSource, BrowserToolOutcome } from "@/types/host/browser";
import definitions from "../../apps/rust-host/plugins/browser/src/browser.json";

const BROWSER_PROMPTS = definitions.prompts;

/** nonce 必须是不含标记字符的十六进制串，否则它自己就能破坏边界。 */
const NONCE_PATTERN = /^[0-9a-f]{16,}$/

/**
 * @param input - 来源、nonce 与正文；nonce 由调用方注入，测试才能做确定性断言。
 * @returns 包好的文字。
 */
export function wrapUntrustedPageContent(input: { source: BrowserContentSource; nonce: string; body: string }): string {
  if (!NONCE_PATTERN.test(input.nonce)) throw new TypeError('Invalid untrusted content nonce')
  const key = `browser-${input.source}:${input.nonce}`
  // 正文原样保留，不做任何删改：改写页面内容会让模型读到的不是真实页面，而防逃逸靠的是 nonce 不可预测
  return `<external_${key}>\n${input.body}\n</external_${key}>`
}

/** 结果的一段：文字，或截图（data URL，存成附件后交给模型）。 */
export type BrowserResultPart = { type: 'text'; text: string } | { type: 'image'; dataUrl: string }

export interface BrowserModelResult {
  /** 按顺序交给模型的内容。 */
  parts: BrowserResultPart[]
  /** 失败：工具结果按失败记，界面显示成出错。 */
  failed: boolean
}

type ErrorOutcome = Extract<BrowserToolOutcome, { kind: 'error' }>

/**
 * 内置内部码 → 新码（去掉 `browser_` 前缀）。`invalid_*` 一律并成 invalid_params，单独处理。
 * 传输层的 ipc_unavailable / ipc_invalid_response / unknown_error 与主进程的 command_failed 合并：
 * 对模型来说都是「这条命令没执行成」，下一步一样。
 */
const BUILTIN_CODES: Record<string, string> = {
  unknown_tool: 'unknown_tool',
  tab_not_found: 'tab_not_found',
  tab_unavailable: 'tab_unavailable',
  guest_unavailable: 'page_crashed',
  tab_not_closable: 'tab_not_closable',
  file_not_found: 'file_not_found',
  no_snapshot: 'no_snapshot',
  ref_unknown: 'ref_unknown',
  ref_wrong_tab: 'ref_wrong_tab',
  node_stale: 'node_stale',
  element_occluded: 'element_occluded',
  not_select: 'not_select',
  option_not_found: 'option_not_found',
  wait_timeout: 'wait_timeout',
  navigation_failed: 'navigation_failed',
  no_history: 'no_history',
  command_failed: 'command_failed',
  ipc_unavailable: 'command_failed',
  ipc_invalid_response: 'command_failed',
  unknown_error: 'command_failed',
  command_timeout: 'command_timeout',
  debugger_failed: 'debugger_attach_failed',
  dialog_pending: 'dialog_pending',
  // 授权后、执行前页面跳到了别的站点（主进程核对 expectedOrigin）
  page_navigated: 'page_navigated',
  // 内置后端在工具层判定：内置标签页上处理网页弹窗
  action_unsupported: 'action_unsupported',
  // 坐标动作与区域截图：没有视口截图参照或视口变了、坐标超出参照截图（两侧同名）
  screenshot_required: 'screenshot_required',
  coordinate_out_of_range: 'coordinate_out_of_range',
}

/**
 * 内置主进程参数校验码 → 出问题的参数（details.field）。一个码对应多个参数时取最常见的那个：
 * 主进程只报码不报参数，工具层自己校验出的错误会带上准确的参数名，不走这里。
 */
const BUILTIN_PARAM_FIELDS: Record<string, string> = {
  invalid_target: 'tabId',
  invalid_ref: 'ref',
  invalid_click: 'button',
  invalid_text: 'text',
  invalid_key: 'key',
  invalid_select: 'value',
  invalid_upload: 'paths',
  invalid_scroll: 'deltaY',
  invalid_navigation: 'url',
  invalid_wait: 'until',
  invalid_coordinate: 'x',
  invalid_screenshot: 'region',
  invalid_drag: 'fromX',
}

/** Chrome 内部码 → 新码。连接类改名带上 chrome，免得模型把「Chrome 没连上」读成浏览器整体不可用。 */
const CHROME_RENAMED: Record<string, string> = {
  browser_disconnected: 'chrome_disconnected',
  protocol_version_mismatch: 'chrome_version_mismatch',
  extension_channel_mismatch: 'chrome_channel_mismatch',
  unsupported_platform: 'chrome_unsupported_platform',
}

/** 其余 Chrome 内部码与新码同名（去掉前缀）。 */
const CHROME_SAME_NAME = new Set([
  'unknown_tool', 'invalid_params', 'tab_not_found', 'tab_not_in_group', 'tab_discarded', 'file_not_found',
  'no_snapshot', 'ref_unknown', 'ref_wrong_tab', 'node_stale', 'element_occluded', 'not_select', 'option_not_found',
  'wait_timeout', 'navigation_failed', 'no_history', 'command_failed', 'command_timeout', 'debugger_attach_failed',
  'dialog_pending', 'page_navigated', 'page_not_readable', 'site_access_denied', 'read_timeout', 'page_too_large',
  'debugger_cancelled', 'command_not_allowed', 'action_unsupported',
  'screenshot_required', 'coordinate_out_of_range',
  // 用户点了停止 / 这一轮已经收尾，动作没有完成；不属于「停下来问用户」
  'turn_stopped',
])

/**
 * Chrome 这条路走不通的错误：模型自己改参数重试也没用，只能等用户处理。结果里附「停下来问用户」，
 * 不许自行换到内置浏览器或别的途径（模型会自己换，两个方向都不许）。
 * 内置的命令超时、调试器挂不上可以自己刷新或重试，不在内置的名单里。
 */
const CHROME_STOP_CODES = new Set([
  'chrome_disconnected', 'chrome_version_mismatch', 'chrome_channel_mismatch', 'chrome_unsupported_platform',
  'site_access_denied', 'page_not_readable', 'tab_discarded', 'read_timeout', 'page_too_large',
  'debugger_cancelled', 'debugger_attach_failed', 'command_not_allowed', 'command_timeout', 'action_unsupported',
])

/**
 * 内置这边只能等用户处理的错误：网页弹窗挂着（只能由用户在 FtAi 窗口里点掉），以及在内置标签页上处理弹窗
 * （模型不能代点，经调试协议处理后原生框关不掉、会锁住整个窗口）。
 */
const BUILTIN_STOP_CODES = new Set(['dialog_pending', 'action_unsupported'])

/** 没有界面连着（FtAi 窗口没开或宿主还连不上它）：浏览器在界面里，只能等用户。 */
export const UNAVAILABLE_CODE = 'unavailable'

/** 附不附「停下来问用户」：按错误从哪一层来查对应的名单。 */
function nextStepFor(source: ErrorOutcome['source'], code: string): string | undefined {
  if (source === 'chrome') return CHROME_STOP_CODES.has(code) ? BROWSER_PROMPTS.stopOnFailure : undefined
  if (source === 'builtin') return BUILTIN_STOP_CODES.has(code) ? BROWSER_PROMPTS.stopOnFailureBuiltin : undefined
  return code === UNAVAILABLE_CODE ? BROWSER_PROMPTS.stopOnFailureBuiltin : undefined
}

/** 提示按浏览器分开写的码：名字一样，来自 Chrome 时用 Chrome 那一版提示。 */
const PER_BROWSER_HINT_CODES = new Set(['command_timeout', 'debugger_attach_failed', 'dialog_pending'])

function hintFor(code: string, fromChrome: boolean): string | undefined {
  if (fromChrome && PER_BROWSER_HINT_CODES.has(code)) {
    return BROWSER_PROMPTS.chromeErrorHints[code as keyof typeof BROWSER_PROMPTS.chromeErrorHints]
  }
  return BROWSER_PROMPTS.errorHints[code]
}

/** 按来源翻成模型看到的错误码（不带 `browser_` 前缀）。认不出的内部码按命令失败处理，不把陌生码透给模型。 */
function translateCode(source: ErrorOutcome['source'], code: string): string {
  if (source === 'tool') return code
  if (source === 'builtin') return code.startsWith('invalid_') ? 'invalid_params' : BUILTIN_CODES[code] ?? 'command_failed'
  return CHROME_RENAMED[code] ?? (CHROME_SAME_NAME.has(code) ? code : 'command_failed')
}

/**
 * 参数错误要指出是哪个参数（两边一致）：工具层校验已带上的照用；内置主进程只报码的按码补上；
 * Chrome 通道或扩展报的参数错误不说是哪个参数，补 "arguments"。
 */
function errorDetails(outcome: ErrorOutcome, code: string): unknown {
  if (code !== 'invalid_params') return outcome.details
  const given = outcome.details !== null && typeof outcome.details === 'object' ? outcome.details as Record<string, unknown> : {}
  if (typeof given.field === 'string') return outcome.details
  const field = outcome.source === 'builtin' ? BUILTIN_PARAM_FIELDS[outcome.code] ?? 'arguments' : 'arguments'
  return { ...given, field }
}

/**
 * 把界面交回的结果变成发给模型的结果。
 *
 * 失败结果只用 `{ status, code, hint?, nextStep?, details?, message?, upgrade? }`：错误码、提示与「停下来」留在边界外
 * 让模型读得到，来自网页的部分包进边界，页面伪造的闭合标记逃不出去。
 * @param outcome - 界面交回的结果。
 * @param nonce - 这次结果的边界 nonce。
 * @returns 给模型的内容与成败。
 */
export function browserToolResult(outcome: BrowserToolOutcome, nonce: () => string): BrowserModelResult {
  const bounded = (source: BrowserContentSource, value: unknown): string => wrapUntrustedPageContent({
    source, nonce: nonce(), body: typeof value === 'string' ? value : JSON.stringify(value),
  })
  switch (outcome.kind) {
    case 'page': {
      // fields 是我们自己产生的字段（例如开标签时的 pending），放在边界外另起一段；没有或为空时不加
      const parts: BrowserResultPart[] = [{ type: 'text', text: bounded(outcome.source, outcome.body) }]
      if (outcome.fields && Object.keys(outcome.fields).length > 0) parts.push({ type: 'text', text: JSON.stringify(outcome.fields) })
      return { parts, failed: false }
    }
    case 'tabs': {
      // 标题与地址来自网页，整份列表包进边界；Chrome 用不了的说明是我们自己的话，放在边界外，
      // 与同码在 Chrome 动作失败时的码和提示一字不差，但不附「停下来问用户」：列标签页本身没有失败
      const parts: BrowserResultPart[] = [{ type: 'text', text: bounded('tabs', { tabs: outcome.tabs }) }]
      if (outcome.chromeUnavailable !== undefined) {
        parts.push({ type: 'text', text: JSON.stringify({ chromeUnavailable: chromeUnavailableNote(outcome.chromeUnavailable) }) })
      }
      return { parts, failed: false }
    }
    case 'image':
      // 图片同时呈现给用户和模型：截图在对话正文里单独显示，用户看到的就是模型看到的那一张
      return {
        parts: [
          { type: 'image', dataUrl: outcome.dataUrl },
          {
            type: 'text',
            text: JSON.stringify({
              status: 'ok',
              ...outcome.shot !== undefined ? { kind: outcome.shot } : {},
              width: outcome.width,
              height: outcome.height,
              scale: outcome.scale,
              ...outcome.truncated === true ? { truncated: true } : {},
              ...outcome.pageWidth !== undefined ? { pageWidth: outcome.pageWidth } : {},
              ...outcome.pageHeight !== undefined ? { pageHeight: outcome.pageHeight } : {},
            }),
          },
        ],
        failed: false,
      }
    case 'declined':
      return plain({ status: 'declined', decision: outcome.decision })
    case 'reviewDenied':
      // 理由来自我们自己的审查模型，不是网页内容，不包不可信边界；提示让模型换思路而不是换个说法再要
      return plain({ status: 'declined', by: 'auto_review', reason: outcome.reason, hint: BROWSER_PROMPTS.reviewDeniedHint })
    case 'notClosed':
      return plain({
        status: 'not_closed',
        ...outcome.dialog !== undefined ? { dialog: bounded('dialog', outcome.dialog) } : {},
        nextStep: BROWSER_PROMPTS.notClosed,
      })
    case 'ok':
      // 没有网页文字时不多包：边界只给真正来自网页的值
      return plain({
        status: 'ok',
        ...outcome.fields,
        ...outcome.selected !== undefined ? { selected: bounded('page-text', outcome.selected) } : {},
        ...outcome.dialog !== undefined ? { dialog: bounded('dialog', outcome.dialog) } : {},
      })
    case 'error':
      return failure(outcome, bounded)
  }
}

function failure(outcome: ErrorOutcome, bounded: (source: BrowserContentSource, value: unknown) => string): BrowserModelResult {
  const code = translateCode(outcome.source, outcome.code)
  const hint = hintFor(code, outcome.source === 'chrome')
  const nextStep = nextStepFor(outcome.source, code)
  const details = outcome.pageDetails !== undefined
    ? bounded(code === 'dialog_pending' ? 'dialog' : 'page-text', outcome.pageDetails)
    : errorDetails(outcome, code)
  const message = outcome.pageMessage !== undefined && outcome.pageMessage !== '' ? bounded('page-text', outcome.pageMessage) : outcome.message
  return {
    parts: [{
      type: 'text',
      text: JSON.stringify({
        status: 'error',
        code: `browser_${code}`,
        ...hint !== undefined ? { hint } : {},
        ...nextStep !== undefined ? { nextStep } : {},
        ...details !== undefined ? { details } : {},
        ...message !== undefined && message !== '' ? { message } : {},
        ...outcome.upgrade !== undefined ? { upgrade: outcome.upgrade } : {},
      }),
    }],
    failed: true,
  }
}

/** Chrome 用不了时 browser_tabs 附带的说明：码与提示同 Chrome 动作失败时的那一份。 */
function chromeUnavailableNote(note: { code: string; upgrade?: unknown }): { code: string; hint?: string; upgrade?: unknown } {
  const translated = translateCode('chrome', note.code)
  const hint = hintFor(translated, true)
  return { code: `browser_${translated}`, ...hint !== undefined ? { hint } : {}, ...note.upgrade !== undefined ? { upgrade: note.upgrade } : {} }
}

function text(value: string): BrowserModelResult {
  return { parts: [{ type: 'text', text: value }], failed: false }
}

function plain(value: Record<string, unknown>): BrowserModelResult {
  return text(JSON.stringify(value))
}
