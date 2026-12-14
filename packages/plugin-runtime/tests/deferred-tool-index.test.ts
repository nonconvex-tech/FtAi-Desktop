import { deferredToolIndex, type ToolsService } from '@ftai/plugin-host-api'
import { describe, expect, it } from 'vitest'

/** 只答 `get`：给出的名字看得到，其余看不到。 */
function visible(...names: string[]): ToolsService {
  return {
    get: async (name: string) => names.includes(name) ? { name, description: '', parameters: {} } : undefined,
  } as unknown as ToolsService
}

const NAMES = ['note_create', 'note_list', 'note_delete']

describe('deferredToolIndex', () => {
  it('只列这个 agent 看得到的工具', async () => {
    const full = await deferredToolIndex(visible(...NAMES), undefined, NAMES, 'manage notes')
    expect(NAMES.every(name => full.includes(name))).toBe(true)

    const partial = await deferredToolIndex(visible('note_list'), undefined, NAMES, 'manage notes')
    expect(partial).toContain('note_list')
    expect(partial).not.toContain('note_create')
    expect(partial).not.toContain('note_delete')
  })

  it('一个都看不到时是空串', async () => {
    expect(await deferredToolIndex(visible(), undefined, NAMES, 'manage notes')).toBe('')
  })
})
