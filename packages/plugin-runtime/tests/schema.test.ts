import { describe, expect, it } from 'vitest'
import { parametersSchema } from '../src/schema.ts'

describe('parametersSchema', () => {
  it('takes a JSON Schema as it is, as ctx.tools.register does in 0.12; a parameter named type stays a parameter', () => {
    const raw = { type: 'object', properties: { answer: { type: 'number' } }, required: ['answer'], additionalProperties: false }
    expect(parametersSchema(raw)).toBe(raw)
    expect(() => parametersSchema({ type: 'array' })).toThrow(/parameters\.type/)
    expect(parametersSchema({ type: { type: 'string', required: true } })).toEqual({ type: 'object', properties: { type: { type: 'string' } }, required: ['type'] })
  })
})
