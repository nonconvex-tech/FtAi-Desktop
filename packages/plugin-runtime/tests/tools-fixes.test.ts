/**
 * 工具句柄与定义的几处边界：参数整体冻结、句柄按访问顺序挤、同名注册失败不动还活着的定义、注册不收选项。
 */
import { Context } from 'cordis'
import { describe, expect, it } from 'vitest'
import { ToolRuntime } from '../src/tools.ts'

function portWith(register: () => () => void = () => () => {}) {
  return {
    register, call: async () => null,
    agentHandle: (ref: { id: string }) => ({ id: ref.id }), agentOf: () => undefined, pluginOf: () => 'p',
    noteWorkingDirectory: () => {}, runAs: (_agent: unknown, operation: () => unknown) => operation(), listening: () => true,
  } as never
}
const wire = (token: string) => ({ token, callId: `c${token}`, name: 't', arguments: JSON.stringify({ top: 1, opts: { force: false } }), agent: { id: 'a' } }) as never

describe('ToolRuntime', () => {
  it('freezes the parsed arguments deeply', () => {
    const runtime = new ToolRuntime(portWith())
    const args = (runtime.handle(wire('1')) as unknown as { arguments: { opts: { force: boolean } } }).arguments
    expect(Object.isFrozen(args.opts)).toBe(true)
    expect(() => { 'use strict'; args.opts.force = true }).toThrow()
  })

  it('keeps the identity of a handle that is still being used when newer handles pile up', () => {
    const runtime = new ToolRuntime(portWith())
    const first = runtime.handle(wire('first'))
    for (let i = 0; i < 1500; i++) {
      runtime.handle(wire(`n${i}`))
      runtime.handle(wire('first'))
    }
    expect(runtime.handle(wire('first'))).toBe(first)
  })

  it('a rejected duplicate registration neither replaces nor removes the live definition', () => {
    let failNext = false
    const runtime = new ToolRuntime(portWith(() => {
      if (failNext) throw new Error('duplicate')
      return () => {}
    }))
    const definitions = (runtime as unknown as { definitions: Map<string, unknown> }).definitions
    const register = (definition: unknown) => (runtime as unknown as { register(d: unknown, a: undefined, p: string): () => void }).register(definition, undefined, 'p')
    const live = { name: 'dup', description: '', parameters: {} }
    const stop = register(live)
    failNext = true
    expect(() => register({ name: 'dup', description: '', parameters: {} })).toThrow('duplicate')
    expect(definitions.get('\0dup')).toBe(live)
    stop()
    expect(definitions.has('\0dup')).toBe(false)
  })

  it('ctx.tools.register refuses registration options instead of ignoring them', () => {
    let registered = 0
    const runtime = new ToolRuntime(portWith(() => { registered += 1; return () => {} }))
    const tools = new runtime.service(new Context()) as unknown as { register(definition: unknown, ...options: unknown[]): () => void }
    const definition = { name: 'conditional', description: '', parameters: { type: 'object' } }
    // dsh 0.2.2-rc.1 的写法：工具只在 when 为真的会话里出现；这里不支持，报错而不是工具总在
    expect(() => tools.register(definition, { when: () => false })).toThrow('registration options such as `when` are not supported')
    expect(registered).toBe(0)
    tools.register(definition, undefined)()
    expect(registered).toBe(1)
  })
})
