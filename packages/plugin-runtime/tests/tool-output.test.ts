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

  it('accepts raw JSON Schema written by hand in 0.12 definitions', () => {
    const schema = { type: 'object', required: ['n'], properties: { n: { type: 'number' } } }
    expect(outputViolations(schema, { n: 1, open: true })).toEqual([])
    expect(outputViolations(schema, {})).toEqual(['missing required property "value.n"'])
    expect(outputViolations({ description: 'any JSON' }, [1, 'two'])).toEqual([])
  })

  it('reports every violation with its path', () => {
    const schema = {
      type: 'object',
      additionalProperties: false,
      properties: { name: { type: 'string', required: true }, count: { type: 'integer' }, kind: { type: 'string', const: 'k' } },
    }
    expect(outputViolations(schema, { count: 1.5, kind: 'other', more: 1 })).toEqual([
      'missing required property "value.name"',
      '"value.count" must be an integer',
      '"value.kind" must equal "k"',
      '"value.more" is not a declared property',
    ])
  })

  it('needs exactly one oneOf branch', () => {
    const schema = { oneOf: [{ type: 'number' }, { type: 'integer' }] }
    expect(outputViolations(schema, 'x')).toEqual(['"value" must match exactly one oneOf branch (matched 0)'])
    expect(outputViolations(schema, 1)).toEqual(['"value" must match exactly one oneOf branch (matched 2)'])
    expect(outputViolations(schema, 1.5)).toEqual([])
  })

  it('rejects what JSON cannot carry', () => {
    expect(outputViolations({ type: 'json' }, undefined)).toEqual(['"value" must be lossless JSON'])
    expect(outputViolations({ type: 'json' }, { at: new Date(0) })).toEqual(['"value" must be lossless JSON'])
    expect(outputViolations({ type: 'number' }, Number.NaN)).toEqual(['"value" must be a number'])
    expect(outputViolations({ type: 'array' }, [undefined])).toEqual(['"value" must be lossless JSON'])
  })

  it('fails on a schema it cannot enforce instead of accepting anything', () => {
    expect(outputViolations({ type: 'tuple' }, 1)).toEqual(['the schema of "value" has an unknown type "tuple"'])
    expect(outputViolations('string', 1)).toEqual(['the schema of "value" is not an object'])
  })
})
