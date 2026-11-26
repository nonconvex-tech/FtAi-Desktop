/**
 * `fs/write-intent`、`fs/edit-intent` 的监听者在插件进程这一头。宿主的结论是 `Result`，线上是 `{ Ok: 条件或 null }` 或
 * `{ Err: { code, message } }`；插件照 0.12 写：返回条件、`undefined` 表示不加条件，抛 `FsError` 表示报错，`next()` 也是这样。
 * 其他错误不换形状，宿主按 fail-closed 让这次改动失败。
 *
 * 收紧的规则在宿主（crates/ext/src/files.rs）：这里返回什么，都只是再加一个条件。
 */
import { FsError, type FsErrorCode, type FsWriteIntent } from '@ftai/plugin-host-api'

type Listener = (...args: any[]) => unknown

interface Wire<Condition> {
  readonly Ok?: Condition | null
  readonly Err?: { readonly code: string; readonly message: string }
}

/** 两个点的条件在插件看来与线上的差别：写入一样；编辑是 `{ version }`，线上是版本本身。 */
const CONDITIONS = {
  'fs/write-intent': {
    encode: (condition: FsWriteIntent): unknown => condition,
    decode: (wire: unknown): unknown => wire,
  },
  'fs/edit-intent': {
    encode: (condition: { version: string }): unknown => condition.version,
    decode: (wire: unknown): unknown => ({ version: wire as string }),
  },
}

export type FsIntentPoint = keyof typeof CONDITIONS

export function isFsIntentPoint(point: string): point is FsIntentPoint {
  return Object.hasOwn(CONDITIONS, point)
}

/** 把插件写的监听者换成线上的形状。 */
export function fsIntentListener(point: FsIntentPoint, listener: Listener): Listener {
  const { encode, decode } = CONDITIONS[point] as { encode: (condition: unknown) => unknown; decode: (wire: unknown) => unknown }
  return async (target, actor, next: () => Promise<Wire<unknown>>) => {
    const plain = async (): Promise<unknown> => {
      const decided = await next()
      if (decided.Err !== undefined) throw new FsError(decided.Err.message, decided.Err.code as FsErrorCode)
      return decided.Ok === null || decided.Ok === undefined ? undefined : decode(decided.Ok)
    }
    try {
      const decided = await listener(target, actor, plain)
      return { Ok: decided === undefined || decided === null ? null : encode(decided) }
    } catch (error) {
      if (error instanceof FsError) return { Err: { code: error.code, message: error.message } }
      throw error
    }
  }
}
