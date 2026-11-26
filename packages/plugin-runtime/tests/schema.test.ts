import { describe, expect, it } from 'vitest'
import { parametersSchema, valueSchema } from '../src/schema.ts'

/**
 * 工具参数的写法换成 JSON Schema：与 0.12 的 `tools` 逐字一致，键的顺序也一致（发给模型的工具定义逐字比对）。
 * 期望值是 0.12 的 `tools`（0.2.1-alpha.2）对同样写法的输出，删除 0.12 依赖时照录下来。
 */
const SPECS = [
  { text: { type: 'string', required: true, description: 'Text to reverse.' } },
  { name: { type: 'string', description: 'Who to greet' } },
  {
    path: { type: 'string', required: true, title: 'Path', examples: ['a.txt'] },
    mode: { type: 'string', enum: ['text', 'image'], default: 'text' },
    limit: { type: 'integer', const: 3 },
    flags: { type: 'array', items: { type: 'boolean' } },
    meta: { type: 'json', description: 'Anything.' },
    nested: { type: 'object', additionalProperties: false, required: true, properties: { a: { type: 'number', required: true }, b: { type: 'null' } } },
    either: { oneOf: [{ type: 'string' }, { type: 'number' }], description: 'Either.' },
  },
  {},
] as const

/** 0.12 的 `tools` 对 SPECS 逐项给出的 JSON Schema。 */
const EXPECTED = [
  '{"type":"object","properties":{"text":{"type":"string","description":"Text to reverse."}},"required":["text"]}',
  '{"type":"object","properties":{"name":{"type":"string","description":"Who to greet"}}}',
  '{"type":"object","properties":{"path":{"type":"string","title":"Path","examples":["a.txt"]},"mode":{"type":"string","default":"text","enum":["text","image"]},"limit":{"type":"integer","const":3},"flags":{"type":"array","items":{"type":"boolean"}},"meta":{"description":"Anything."},"nested":{"type":"object","additionalProperties":false,"properties":{"a":{"type":"number"},"b":{"type":"null"}},"required":["a"]},"either":{"oneOf":[{"type":"string"},{"type":"number"}],"description":"Either."}},"required":["path","nested"]}',
  '{"type":"object","properties":{}}',
]

describe('parametersSchema', () => {
  it('matches the 0.12 tools package field by field and key by key', () => {
    expect(SPECS.map(spec => JSON.stringify(parametersSchema(spec as never)))).toEqual(EXPECTED)
    expect(JSON.stringify(valueSchema({ type: 'array', items: { type: 'string', enum: ['x'] } }))).toBe('{"type":"array","items":{"type":"string","enum":["x"]}}')
  })

  it('takes a JSON Schema as it is, as ctx.tools.register does in 0.12; a parameter named type stays a parameter', () => {
    const raw = { type: 'object', properties: { answer: { type: 'number' } }, required: ['answer'], additionalProperties: false }
    expect(parametersSchema(raw)).toBe(raw)
    expect(() => parametersSchema({ type: 'array' })).toThrow(/parameters\.type/)
    expect(parametersSchema({ type: { type: 'string', required: true } })).toEqual({ type: 'object', properties: { type: { type: 'string' } }, required: ['type'] })
  })

  it('rejects specs the 0.12 tools package rejects', () => {
    for (const spec of [
      { a: { type: 'string', required: false } },
      { a: { type: 'object', properties: {} } },
      { a: { type: 'date' } },
      { a: { type: 'string', pattern: 'x' } },
      { a: { oneOf: [{ type: 'string' }] } },
    ]) {
      expect(() => parametersSchema(spec as never), JSON.stringify(spec)).toThrow()
    }
  })
})
