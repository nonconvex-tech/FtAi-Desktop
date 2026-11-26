import { FsError } from '@ftai/plugin-host-api'
import { describe, expect, it } from 'vitest'
import { fsIntentListener, isFsIntentPoint } from '../src/files.ts'

const target = { targetKey: '/w/a', displayPath: 'a' }

describe('fs intent listeners', () => {
  it('knows the two intent points', () => {
    expect(isFsIntentPoint('fs/write-intent')).toBe(true)
    expect(isFsIntentPoint('fs/edit-intent')).toBe(true)
    expect(isFsIntentPoint('fs/observed')).toBe(false)
  })

  it('turns conditions and undefined into the wire decision', async () => {
    const write = fsIntentListener('fs/write-intent', () => ({ kind: 'createIfAbsent' }))
    expect(await write(target, undefined, async () => ({ Ok: null }))).toEqual({ Ok: { kind: 'createIfAbsent' } })
    const none = fsIntentListener('fs/write-intent', () => undefined)
    expect(await none(target, undefined, async () => ({ Ok: null }))).toEqual({ Ok: null })
    // 编辑的条件插件看到 `{ version }`，线上是版本本身
    const edit = fsIntentListener('fs/edit-intent', () => ({ version: 'v1' }))
    expect(await edit(target, undefined, async () => ({ Ok: null }))).toEqual({ Ok: 'v1' })
  })

  it('gives next() in the shape the plugin wrote against', async () => {
    const seen: unknown[] = []
    const passing = fsIntentListener('fs/edit-intent', async (_target, _actor, next) => {
      const decided = await next()
      seen.push(decided)
      return decided
    })
    expect(await passing(target, undefined, async () => ({ Ok: 'v1' }))).toEqual({ Ok: 'v1' })
    expect(await passing(target, undefined, async () => ({ Ok: null }))).toEqual({ Ok: null })
    expect(seen).toEqual([{ version: 'v1' }, undefined])
  })

  it('carries FsError as a decision so that the code survives', async () => {
    const refusing = fsIntentListener('fs/write-intent', () => { throw new FsError('read it first', 'FS_NOT_OBSERVED') })
    expect(await refusing(target, undefined, async () => ({ Ok: null }))).toEqual({ Err: { code: 'FS_NOT_OBSERVED', message: 'read it first' } })
    // 下游的报错经 next() 抛出，不接住时原样带回
    const passing = fsIntentListener('fs/write-intent', (_target, _actor, next) => next())
    const denied = { Err: { code: 'FS_NOT_OBSERVED', message: 'read it first' } }
    expect(await passing(target, undefined, async () => denied)).toEqual(denied)
  })

  it('leaves other errors to fail closed on the host', async () => {
    const failing = fsIntentListener('fs/write-intent', () => { throw new Error('bug in the plugin') })
    await expect(failing(target, undefined, async () => ({ Ok: null }))).rejects.toThrow('bug in the plugin')
  })
})
