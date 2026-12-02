import { Context } from 'cordis'
import { describe, expect, it } from 'vitest'
import { AgentRuntime, agentsService } from '../src/agents.ts'

/** 假宿主端口：记下对 `agents` 服务的调用。 */
function harness() {
  const calls: string[] = []
  const created: any[] = []
  const fibers = new Map<unknown, string>()
  const root = new Context()
  const port = {
    root,
    call: async (_service: string, method: string, args: any[]) => {
      calls.push(method)
      if (method === 'create') created.push(args[0])
      if (method === 'resume') return { id: args[0].resumeSessionId }
      if (method === 'create') return { id: args[0].sessionId }
      return null
    },
    stream: () => { throw new Error('unused') },
    session: (id: string) => ({ id, header: {} }),
    // 调用方是 inPlugin 起的插件时给出它的编号
    pluginOf: (ctx: any) => fibers.get(ctx.fiber),
  } as any
  const runtime = new AgentRuntime(port)
  root.plugin(agentsService(runtime, port) as any)
  const inPlugin = () => new Promise<any>((resolve) => root.plugin({ inject: ['agents'], apply(ctx: any) { fibers.set(ctx.fiber, `plugin-${fibers.size + 1}`); resolve(ctx) } }))
  return { calls, created, inPlugin }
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

  it('create 把 workspaceId 交给宿主；与 meta.cwd 同给时本地就拒绝，不调宿主', async () => {
    const { created, inPlugin } = harness()
    const ctx = await inPlugin()
    await ctx.agents.create({ workspaceId: 'w1' })
    expect(created[0]).toMatchObject({ workspaceId: 'w1' })
    expect(created[0].cwd).toBeUndefined()
    await expect(ctx.agents.create({ workspaceId: 'w1', meta: { cwd: '/r' } })).rejects.toThrow(/either meta.cwd or workspaceId/)
    expect(created).toHaveLength(1)
  })
})
