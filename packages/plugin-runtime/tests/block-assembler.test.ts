import { BlockAssembler, type ContentBlock, type StreamChunk } from '@ftai/plugin-host-api'
import { describe, expect, it } from 'vitest'

/**
 * SDK 的 `BlockAssembler` 与 0.12 的 `llm` 拼出同样的块、中断时保留同样的部分，结束原因与用量一致。
 * 每组的期望值是 0.12 的 `llm`（0.2.1-alpha.2）对同一串分片的结果，删除 0.12 依赖时照录下来。
 */
const STREAMS: Record<string, StreamChunk[]> = {
  'start, deltas and end': [
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    { type: 'reasoning-delta', index: 0, text: 'think' },
    { type: 'block-start', index: 1, blockType: 'text' },
    { type: 'text-delta', index: 1, text: 'Hel' },
    { type: 'text-delta', index: 1, text: 'lo' },
    { type: 'block-end', index: 1, block: { type: 'text', text: 'Hello' } },
    { type: 'tool-call-delta', index: 2, id: 'c1', name: 'read', argumentsDelta: '{"a"' },
    { type: 'tool-call-delta', index: 2, id: 'c1', argumentsDelta: ':1}' },
    { type: 'usage', usage: { inputTokens: 3, outputTokens: 5, totalTokens: 8 } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ],
  'deltas only, no finish': [
    { type: 'text-delta', index: 0, text: '## Page 1\n' },
    { type: 'text-delta', index: 0, text: 'text' },
  ],
  'deltas after the end are ignored': [
    { type: 'text-delta', index: 0, text: 'a' },
    { type: 'block-end', index: 0, block: { type: 'text', text: 'final' } },
    { type: 'text-delta', index: 0, text: 'late' },
    { type: 'block-end', index: 0, block: { type: 'text', text: 'again' } },
  ],
  'truncated at the token cap drops tool calls': [
    { type: 'text-delta', index: 0, text: 'partial' },
    { type: 'tool-call-delta', index: 1, id: 'c1', name: 'write', argumentsDelta: '{"pa' },
    { type: 'finish', reason: { kind: 'max-tokens' } },
  ],
  'interrupted with blank and open blocks': [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: '  ' },
    { type: 'reasoning-delta', index: 1, text: 'half a thought' },
    { type: 'block-start', index: 2, blockType: 'tool-call' },
    { type: 'finish', reason: { kind: 'error', failure: { code: 'UNSUPPORTED_CONTENT', message: 'pi-ai model "m" does not support image input' } } },
  ],
}

interface Assembled {
  blocks: ContentBlock[]
  interrupted: ContentBlock[]
  finish: unknown
  usage?: unknown
}

/** 0.12 的 `llm` 对 STREAMS 各组给出的结果。 */
const EXPECTED: Record<string, Assembled> = {
  'start, deltas and end': {
    blocks: [{ type: 'reasoning', text: 'think' }, { type: 'text', text: 'Hello' }, { type: 'tool-call', id: 'c1', name: 'read', arguments: '{"a":1}' }],
    interrupted: [{ type: 'reasoning', text: 'think' }, { type: 'text', text: 'Hello' }],
    finish: { kind: 'tool-calls' },
    usage: { inputTokens: 3, outputTokens: 5, totalTokens: 8 },
  },
  'deltas only, no finish': {
    blocks: [{ type: 'text', text: '## Page 1\ntext' }],
    interrupted: [{ type: 'text', text: '## Page 1\ntext' }],
    finish: { kind: 'stop' },
  },
  'deltas after the end are ignored': {
    blocks: [{ type: 'text', text: 'final' }],
    interrupted: [{ type: 'text', text: 'final' }],
    finish: { kind: 'stop' },
  },
  'truncated at the token cap drops tool calls': {
    blocks: [{ type: 'text', text: 'partial' }],
    interrupted: [{ type: 'text', text: 'partial' }],
    finish: { kind: 'max-tokens' },
  },
  'interrupted with blank and open blocks': {
    blocks: [{ type: 'text', text: '  ' }, { type: 'reasoning', text: 'half a thought' }, { type: 'tool-call', id: 'call-2', name: '', arguments: '' }],
    interrupted: [{ type: 'reasoning', text: 'half a thought' }],
    finish: { kind: 'error', failure: { code: 'UNSUPPORTED_CONTENT', message: 'pi-ai model "m" does not support image input' } },
  },
}

function feed(chunks: readonly StreamChunk[]): BlockAssembler {
  const assembler = new BlockAssembler()
  for (const chunk of chunks) assembler.push(chunk)
  return assembler
}

describe('BlockAssembler', () => {
  for (const [name, chunks] of Object.entries(STREAMS)) {
    it(`assembles like the 0.12 llm package: ${name}`, () => {
      const assembler = feed(chunks)
      const expected = EXPECTED[name]!
      expect(assembler.blocks()).toEqual(expected.blocks)
      expect(assembler.interruptedBlocks()).toEqual(expected.interrupted)
      expect(assembler.finish).toEqual(expected.finish)
      expect(assembler.usage).toEqual(expected.usage)
    })
  }

  it('refuses to assemble an open block it cannot build, like the 0.12 llm package', () => {
    expect(() => feed([{ type: 'block-start', index: 0, blockType: 'image' }]).blocks()).toThrow('cannot assemble incomplete block of type "image"')
  })
})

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
