import { Context } from 'cordis'
import { describe, expect, it } from 'vitest'
import { AgentRuntime, agentsService } from '../src/agents.ts'
import { ProtocolError } from '../src/connection.ts'

/** 假宿主端口：记下对 `agents` 服务的调用；`hang` 时 create 一直等到被中止。 */
function harness(options: { hang?: boolean } = {}) {
  const calls: string[] = []
  const root = new Context()
  const port = {
    root,
    call: async (_service: string, method: string, args: any[], signal?: AbortSignal) => {
      calls.push(method)
      if (options.hang === true && method === 'create') {
        // 宿主丢掉被中止的调用并答复 cancelled
        await new Promise((_, reject) => signal?.addEventListener('abort', () => reject(new ProtocolError('cancelled', 'cancelled'))))
      }
      if (method === 'resume') return { id: args[0].resumeSessionId }
      if (method === 'create') return { id: args[0].sessionId }
      return null
    },
    stream: () => { throw new Error('unused') },
    session: (id: string) => ({ id, header: {} }),
  } as any
  const runtime = new AgentRuntime(port)
  root.plugin(agentsService(runtime, port) as any)
  const inPlugin = () => new Promise<any>((resolve) => root.plugin({ inject: ['agents'], apply(ctx: any) { resolve(ctx) } }))
  return { calls, inPlugin }
}

describe('ctx.agents 持有', () => {
  it('同一个 agent 有两个持有者：第一个放手不卸下句柄、不放手宿主，最后一个放手才放', async () => {
    const { calls, inPlugin } = harness()
    const [ctxA, ctxB] = [await inPlugin(), await inPlugin()]
    const a = await ctxA.agents.resume({ resumeSessionId: 's1' })
    const b = await ctxB.agents.resume({ resumeSessionId: 's1' })
    await a.dispose()
    expect(calls.filter((call) => call === 'dispose')).toEqual([])
    expect(() => b.agent.ctx).not.toThrow()
    await b.dispose()
    expect(calls.filter((call) => call === 'dispose')).toEqual(['dispose'])
    expect(() => b.agent.ctx).toThrow(/was disposed/)
  })

  it('create 在宿主调用中途中止：抛 signal.reason，不是宿主的 cancelled', async () => {
    const { inPlugin } = harness({ hang: true })
    const ctx = await inPlugin()
    const controller = new AbortController()
    const reason = new Error('user aborted')
    const pending = ctx.agents.create({ signal: controller.signal })
    await new Promise((resolve) => setTimeout(resolve, 10))
    controller.abort(reason)
    await expect(pending).rejects.toBe(reason)
  })
})
