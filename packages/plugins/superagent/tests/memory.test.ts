import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { accountSlot, applyEdits, EDITING_MS, MEMORY_MAX, MemoryDamaged, MemoryRefused, MemoryStore } from '../src/memory.ts'

const open = () => new MemoryStore(mkdtempSync(join(tmpdir(), 'superagent-memory-')))

describe('一组修改', () => {
  const text = '流水线失败不提醒，main 分支除外\n小改动直接处理'

  it('原文要对上且只有一处；空的原文是追加，空的新文是删除', () => {
    expect(applyEdits(text, [{ old: 'main 分支除外', text: 'main 和 release 除外' }, { old: '', text: '回复写短一点' }])).toBe('流水线失败不提醒，main 和 release 除外\n小改动直接处理\n回复写短一点')
    expect(applyEdits(text, [{ old: '小改动直接处理', text: '' }])).toBe('流水线失败不提醒，main 分支除外')
    expect(() => applyEdits(text, [{ old: '', text: '新的' }, { old: '没写过', text: 'x' }])).toThrow(MemoryRefused)
    expect(() => applyEdits('直接处理；直接处理', [{ old: '直接处理', text: 'x' }])).toThrow(MemoryRefused)
  })

  it('超过长度拒绝；密钥不写进去', () => {
    expect(() => applyEdits(text, [{ old: '', text: '字'.repeat(MEMORY_MAX) }])).toThrow(MemoryRefused)
    expect(applyEdits('', [{ old: '', text: 'token: abcdefgh12345678' }])).not.toContain('abcdefgh')
  })
})

describe('存盘与撤销', () => {
  it('只撤助理自己的，一步步往前退；之后用户改过的不撤', async () => {
    const store = open()
    await store.save('a', '一')
    await store.edit('a', [{ old: '', text: '二' }], 's')
    await store.edit('a', [{ old: '', text: '三' }], 's')
    expect((await store.undo('a', 's')).after).toBe('一\n二')
    expect((await store.undo('a', 's')).after).toBe('一')
    await expect(store.undo('a', 's')).rejects.toThrow(MemoryRefused)
    await store.edit('a', [{ old: '', text: '四' }], 's')
    await store.save('a', '一\n四\n五')
    await expect(store.undo('a', 's')).rejects.toThrow(MemoryRefused)
    expect(await store.read('a')).toBe('一\n四\n五')
  })

  it('用户正在编辑时助理不能改，离开或太久没动后可以；别的账户不受影响', async () => {
    const store = open(), edit = (slot: string) => store.edit(slot, [{ old: '', text: 'x' }], 's')
    store.setEditing('a', true)
    await expect(edit('a')).rejects.toThrow(MemoryRefused)
    await edit('b')
    store.setEditing('a', false)
    await edit('a')
    store.setEditing('a', true, Date.now() - EDITING_MS)
    await edit('a')
  })

  it('同时写不互相覆盖；读不出的文件不覆盖', async () => {
    const store = open()
    await Promise.all(['一', '二', '三'].map(text => store.edit('a', [{ old: '', text }], 's')))
    expect(await store.read('a')).toBe('一\n二\n三')
    writeFileSync(store.path('a'), Buffer.from([0xff, 0xfe, 0x80]))
    await expect(store.edit('a', [{ old: '', text: '四' }], 's')).rejects.toThrow(MemoryDamaged)
    expect(readFileSync(store.path('a'))).toHaveLength(3)
  })

  it('账户的目录名只含安全字符', () => {
    expect(accountSlot('../x')).toMatch(/^[\w-]+$/)
    expect(accountSlot(null)).not.toBe(accountSlot('local'))
  })
})
