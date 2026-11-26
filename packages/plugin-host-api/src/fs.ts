/**
 * 文件（0.12 的 `ctx.fs`，0.12 的 `fs` 包）：与文件工具同一套路径解析、读取与写入，名字与参数照 0.12。
 *
 * 插件进程本来就能用 `node:fs` 读写本机文件，`ctx.fs` 不是权限边界。用它是为了与 read、write 工具对同一个路径得到同一个
 * 文件，写入先经本轮改动记录（`fs/write-intent`，改动面板据此显示与撤销），并受会话的沙箱约束。
 *
 * 与 0.12 不同的地方：
 * - 文件由宿主写（`writeBytes`，0.12 没有；`writeText` 是它按 UTF-8 编码的写法），插件不再自己写、自己围沙箱；
 * - 读取的 `signal` 中止时宿主丢掉这次调用，抛 `signal.reason`（不是 `FS_ABORTED`）；写入与编辑的 `signal` 只在发出之前查一次，
 *   发出之后不会写成了却报中止；
 * - 整份文本、一段字节与列目录带上限，超过时报 `FS_TOO_LARGE`，不返回截断的内容（见各方法）；
 * - `targetKey` 与 `version` 是普通字符串，不是 0.12 的品牌类型；目标、元数据与写入条件的形状由扩展点表生成（`FsTarget`、
 *   `FsInfo`、`FsWriteIntent`），`FsInfo.size` 总是有。
 * @module
 */
import type { FsDirEntry, FsEditOutcome, FsEditRequest, FsInfo, FsPathInfo, FsTarget, FsWriteIntent, FsWritten } from './generated.ts'

/** 文件版本，只用来比较（0.12 是品牌类型）。 */
export type FsVersion = string
import type { ToolExecution } from './index.ts'

export interface FsWriteBytesOptions {
  /**
   * 发起写入的工具调用：本轮改动记录据此先存下原文件，沙箱按这次调用。给了但调用已经结束时宿主拒绝写入。不给时是插件自己的写入，
   * 按部署默认的模式围住（同 `ctx.sandboxPolicy.resolve()` 不给会话时，越界报 `FS_SANDBOX_DENIED`）。
   */
  readonly execution?: ToolExecution
  /** 写入条件；不给即无条件新建或覆盖。 */
  readonly expected?: FsWriteIntent
  readonly signal?: AbortSignal
}

export interface FsEditOptions {
  /**
   * 发起编辑的工具调用。给了时同核心 edit 工具：这个会话的文件工具要读过这个文件（否则 `FS_NOT_OBSERVED`），读到的版本要没过期
   * （否则 `FS_STALE_VERSION`），沙箱按这次调用，改完后文件工具按新版本核对。调用已经结束时宿主拒绝。不给时是插件自己的改动，
   * 不核对读过与否，按部署默认的模式围住（同 `ctx.sandboxPolicy.resolve()` 不给会话时，越界报 `FS_SANDBOX_DENIED`）。
   */
  readonly execution?: ToolExecution
  /** 调用方要求的版本，与上面的条件都要满足，不能代替它。 */
  readonly expected?: { readonly version: string }
  readonly signal?: AbortSignal
}

export const FS_ERROR_CODES = [
  'FS_NOT_FOUND', 'FS_NOT_DIRECTORY', 'FS_NOT_TEXT', 'FS_NOT_REGULAR_FILE', 'FS_TOO_LARGE', 'FS_PERMISSION_DENIED', 'FS_SANDBOX_DENIED',
  'FS_IO_ERROR', 'FS_STALE_VERSION', 'FS_NOT_OBSERVED', 'FS_AMBIGUOUS_EDIT', 'FS_EDIT_NOT_FOUND', 'FS_ABORTED',
] as const

export type FsErrorCode = typeof FS_ERROR_CODES[number]

/** 文件服务的失败（同 0.12）：稳定的错误码与给模型看的说明。 */
export class FsError extends Error {
  constructor(message: string, readonly code: FsErrorCode, options?: ErrorOptions) {
    super(message, options)
    this.name = 'FsError'
  }
}

export interface FileSystemService {
  /**
   * 解析路径；相对路径按 `cwd`（不给时用宿主的默认目录），不存在的路径也能定位。
   * @returns 目标；同一个文件得到同一个 `targetKey`。
   */
  resolve(path: string, opts?: { readonly cwd?: string; readonly signal?: AbortSignal }): Promise<FsTarget>
  /**
   * 给子进程或别的系统能力用的绝对路径（同步）。
   * @param target - 本进程得到的目标：`resolve`、`listDir` 或 `fs/*` 扩展点给的。
   */
  processPath(target: FsTarget): string
  /**
   * 宿主上的绝对路径 → 给子进程或别的系统能力用的路径（同步）。插件进程与宿主在同一个文件系统上，绝对路径原样给出
   * （不做 realpath，要与文件工具同一个身份时用 `resolve`）。
   * @returns 不是绝对路径时为 undefined。
   */
  processPathFromHostPath(hostPath: string): string | undefined
  /** 目标的 `file://` 地址（同步）。目标的要求同 `processPath`。 */
  fileUrl(target: FsTarget): string
  /** `child` 是 `parent` 本身或在它下面（同步，只比较定位后的路径，不访问文件）。目标的要求同 `processPath`。 */
  contains(parent: FsTarget, child: FsTarget): boolean
  /** 元数据；不存在时为 undefined。 */
  stat(target: FsTarget, signal?: AbortSignal): Promise<FsInfo | undefined>
  /** 路径本身的元数据，不跟随最后一段的符号链接；不存在时为 undefined。相对路径的规则同 `resolve`。 */
  lstat(path: string, opts?: { readonly cwd?: string }, signal?: AbortSignal): Promise<FsPathInfo | undefined>
  /** 读出整份 UTF-8 文本：开头的 BOM 去掉，二进制或不是合法 UTF-8 报 `FS_NOT_TEXT`，超过 10 MiB 报 `FS_TOO_LARGE`（用 `streamText`）。 */
  readText(target: FsTarget, signal?: AbortSignal): Promise<string>
  /** 分块读文本，规则同 `readText`，不限大小。一块向宿主要一次（块的边界没有含义），调用方不要下一块时宿主不多读。 */
  streamText(target: FsTarget, signal?: AbortSignal): Promise<AsyncIterable<string>>
  /**
   * 读出整份文件。
   * @param maxBytes - 上限（含）；超过时报 `FS_TOO_LARGE`，不返回截断的内容。
   */
  readBytes(target: FsTarget, signal: AbortSignal | undefined, maxBytes: number): Promise<Uint8Array>
  /** 按偏移读一段原始字节：文件在这一段里结束时短一些，`offset` 在文件末尾之后时为空。`length` 超过 10 MiB 报 `FS_TOO_LARGE`。 */
  readByteRange(target: FsTarget, range: { readonly offset: number; readonly length: number }, signal?: AbortSignal): Promise<Uint8Array>
  /** 列目录的直接子项，按名字排序，不读内容。超过 10000 项报 `FS_TOO_LARGE`，不返回截断的清单。 */
  listDir(target: FsTarget, signal?: AbortSignal): Promise<FsDirEntry[]>
  /** 写入整份二进制：在目标目录里原子发布，沿用原文件的权限，缺的父目录一并建。 */
  writeBytes(target: FsTarget, data: Uint8Array, options?: FsWriteBytesOptions): Promise<FsWritten>
  /**
   * 写入整份文本（UTF-8），其余同 `writeBytes`。形状有变：0.12 的参数是 `(target, content, expected, signal, sandboxPolicy)`；
   * 沙箱由宿主按 `execution` 围住，不再由调用方传入。
   */
  writeText(target: FsTarget, content: string, options?: FsWriteBytesOptions): Promise<FsWritten>
  /**
   * 按字面替换编辑：默认要求恰好出现一次。形状有变：0.12 的参数是 `(target, edit, expected, signal, sandboxPolicy)`，由调用方自己跑
   * `fs/edit-intent`；这里宿主跑，见 {@link FsEditOptions}。与 `writeBytes` 的差别：`writeBytes` 只看调用方给的 `expected`，不用
   * `fs/write-intent` 的条件；`editText` 用 `fs/edit-intent` 的结论。监听者的报错两者都让这次改动失败。
   */
  editText(target: FsTarget, edit: FsEditRequest, options?: FsEditOptions): Promise<FsEditOutcome>
  /**
   * 监听一个目标：文件只报它自己，目录报直接子项，还不存在的路径等它出现。兑现时监听已经就位。第一处变化起 200ms 内的变化合并成
   * 一次 `changed()`。系统监听挂不上（如监听数量耗尽）时不报错，只是收不到变化。
   * @param changed - 变化时调用；监听意外结束时带上错误，之后不再调用。
   * @param signal - 随时停止，不只是初始化期间（0.12 只管初始化）。调用方的作用域撤销时同样停止。
   * @returns 停止监听，等它停下。
   */
  watch(target: FsTarget, changed: (error?: Error) => void, signal: AbortSignal): Promise<() => Promise<void>>
}
