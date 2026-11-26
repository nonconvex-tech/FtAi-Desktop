/**
 * 服务层（编译产物，含 @Remote 装饰器）：documents 工具随内置能力包 `documents@builtin` 的开关挂上与撤下，插件卸下时撤下。
 * 宿主服务用继承 `Service` 的替身；能力包的开关是异步查询，答复可以按任意顺序回来。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context, Service } from 'cordis'
import type { ToolDefinition } from '@ftai/plugin-sdk/host'
import FtaiDocuments from '../lib/index.js'

const TOOLS = [
  'documents_read', 'documents_create', 'documents_update', 'documents_inspect', 'documents_batch', 'documents_validate', 'documents_help', 'documents_convert',
]

let current: Context | undefined
afterEach(async () => {
  await current?.fiber.dispose()
  current = undefined
})

/** 起插件：`isEnabled` 每次查询交给 `answer` 决定何时、答什么。 */
async function start(answer: (id: string) => Promise<boolean>) {
  const ctx = current = new Context()
  const registered = new Set<string>()
  for (const name of ['fs', 'llm', 'attachments']) {
    await ctx.plugin(class extends Service {
      constructor(ctx: Context) {
        super(ctx, name)
      }
    })
  }
  await ctx.plugin(class extends Service {
    constructor(ctx: Context) {
      super(ctx, 'tools')
    }

    register(tool: ToolDefinition) {
      registered.add(tool.name)
      return () => { registered.delete(tool.name) }
    }
  })
  await ctx.plugin(class extends Service {
    constructor(ctx: Context) {
      super(ctx, 'ftaiPacks')
    }

    isEnabled(id: string) {
      return answer(id)
    }
  })
  const fiber = await ctx.plugin(FtaiDocuments, {})
  const changed = () => { void ctx.emit('ftai-packs/changed' as never) }
  return { fiber, registered, changed }
}

describe('documents 工具的开关', () => {
  it('能力包开着才挂上，关掉、插件卸下时撤下', async () => {
    let enabled = false
    const { fiber, registered, changed } = await start(async id => enabled && id === 'documents@builtin')
    await vi.waitFor(() => { expect(registered.size).toBe(0) })

    enabled = true
    changed()
    await vi.waitFor(() => { expect([...registered]).toEqual(TOOLS) })
    enabled = false
    changed()
    await vi.waitFor(() => { expect(registered.size).toBe(0) })

    enabled = true
    changed()
    await vi.waitFor(() => { expect(registered.size).toBe(TOOLS.length) })
    await fiber.dispose()
    expect(registered.size).toBe(0)
  })

  it('接连变化时只采用最后一次查询：先发出、晚答复的不盖过它', async () => {
    const answers: ((enabled: boolean) => void)[] = []
    const { registered, changed } = await start(() => new Promise(resolve => { answers.push(resolve) }))
    // 启动时一次，再变化两次
    changed()
    changed()
    await vi.waitFor(() => { expect(answers).toHaveLength(3) })
    answers[2]!(true)
    await vi.waitFor(() => { expect(registered.size).toBe(TOOLS.length) })
    answers[0]!(false)
    answers[1]!(false)
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(registered.size).toBe(TOOLS.length)
  })

  it('卸下之后才答复的查询不再挂上工具', async () => {
    const answers: ((enabled: boolean) => void)[] = []
    const { fiber, registered } = await start(() => new Promise(resolve => { answers.push(resolve) }))
    await vi.waitFor(() => { expect(answers).toHaveLength(1) })
    await fiber.dispose()
    answers[0]!(true)
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(registered.size).toBe(0)
  })
})
