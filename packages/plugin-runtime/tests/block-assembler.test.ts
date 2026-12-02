import { BlockAssembler, type StreamChunk } from '@ftai/plugin-host-api'
import { describe, expect, it } from 'vitest'

describe('BlockAssembler: replay state', () => {
  const blocks: StreamChunk[] = [
    { type: 'block-end', index: 0, block: { type: 'text', text: 'a' } },
    { type: 'block-end', index: 1, block: { type: 'tool-call', id: 'c', name: 'n', arguments: '{}' } },
  ]
  const assembled = (kind: 'stop' | 'max-tokens', replayState?: { response: unknown; blocks?: unknown[] }): BlockAssembler => {
    const assembler = new BlockAssembler()
    for (const chunk of blocks) assembler.push(chunk)
    assembler.push({ type: 'finish', reason: { kind }, ...replayState === undefined ? {} : { replayState } })
    return assembler
  }

  it('keeps entries aligned with the blocks, like 0.12', () => {
    const envelope = { response: 'r', blocks: [{ a: 1 }, { b: 2 }] }
    expect(assembled('stop', envelope).replayState).toEqual(envelope)
    expect(assembled('max-tokens', envelope).replayState).toEqual({ response: 'r', blocks: [{ a: 1 }] })
    expect(assembled('stop', { response: 'r', blocks: [{}] }).replayState).toBeUndefined()
    expect(assembled('stop', { response: 'r' }).replayState).toEqual({ response: 'r' })
    expect(assembled('stop').replayState).toBeUndefined()
  })

  it('assembles a message that goes back into the next request', () => {
    const message = assembled('stop', { response: 'r' }).message({ provider: 'p', model: 'm' })
    expect(message).toEqual({
      role: 'assistant',
      content: [{ type: 'text', text: 'a' }, { type: 'tool-call', id: 'c', name: 'n', arguments: '{}' }],
      source: { kind: 'model', provider: 'p', model: 'm', replayState: { response: 'r' } },
    })
    expect(Object.isFrozen(message)).toBe(true)
    expect(assembled('stop').message({ provider: 'p', model: 'm' })).toMatchObject({ source: { kind: 'model', provider: 'p', model: 'm' } })
  })
})
