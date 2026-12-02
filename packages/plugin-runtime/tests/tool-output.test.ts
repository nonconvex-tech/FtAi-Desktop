/** 工具结果值按 `output.schema` 校验：SDK 的值写法与 0.12 手写工具定义的 JSON Schema 子集都认，违反项全部报出。 */
import { describe, expect, it } from 'vitest'
import { outputViolations } from '../src/tool-output.js'

describe('outputViolations', () => {
  it('accepts values that match the value schema DSL', () => {
    const schema = {
      type: 'object',
      additionalProperties: false,
      properties: {
        name: { type: 'string', required: true },
        count: { type: 'integer' },
        tags: { type: 'array', items: { type: 'string', enum: ['a', 'b'] } },
        extra: { type: 'json' },
        either: { oneOf: [{ type: 'string' }, { type: 'null' }] },
      },
    }
    expect(outputViolations(schema, { name: 'x', count: 2, tags: ['a'], extra: { any: [1, null] }, either: null })).toEqual([])
  })
})
