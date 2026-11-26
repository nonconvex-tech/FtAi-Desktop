/**
 * 契约一致性测试插件：迁到 Rust 宿主的版本。由 ../legacy/index.ts 迁来，差别只有：
 *
 * - import 改写（codemod）：`@deepseek-ai/cordis` → `cordis`，`@deepseek-ai/dsh-*` → `@ftai/plugin-sdk/host`；
 * - 同步读取改异步：`stateOf()`、`appendPluginRecord()` 加 await，所在的监听者改成 async；
 * - 活对象改句柄、内部类型改 SDK 类型：类型从 SDK 取，用法不变。
 *
 * 六类扩展点各用一遍：注册工具（① 声明 + ⑥ 执行）、拦截并改判工具调用（②）、等待 agent/created 并按会话加提示词段与收起工具
 * （③ + ①）、订阅流式输出（④）、写插件记录并维护投影（⑤）。
 */
import type { Context } from 'cordis'
import { appendPluginRecord, defineTool, pluginRecordOf, type SessionEvent } from '@ftai/plugin-sdk/host'
import { z } from 'zod'

const NOTE = 'plugin:conformance/note'
const PROJECTION = 'conformance'

interface Note {
  chunks: number
  turns: number
}

interface State {
  turns: number
  notes: number
}

declare module '@ftai/plugin-sdk/host' {
  interface PluginRecordMap {
    'plugin:conformance/note': Note
  }
}

declare module '@ftai/plugin-sdk/host' {
  interface SessionProjectionStateMap {
    conformance: State
  }
}

export const name = 'conformance'
export const inject = ['tools', 'sessionProjections']

export function apply(ctx: Context): void {
  // ① + ⑥：模型可以调用的工具，执行在插件里
  ctx.tools.register(defineTool({
    name: 'conformance_reverse',
    description: 'Reverse a piece of text.',
    parameters: { text: { type: 'string', required: true, description: 'Text to reverse.' } },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    execute: async ({ text }) => [...String(text)].reverse().join(''),
  }))

  // ②：拦截并改判：命令里有 forbidden 的一律拒绝，其余交给后面的监听者
  ctx.on('tools/pre-execute', async (exec, next) => {
    const decision = await next()
    const command = (exec.arguments as { command?: unknown }).command
    if (exec.name === 'bash' && typeof command === 'string' && command.includes('forbidden')) return { kind: 'deny', reason: 'conformance: forbidden command' }
    return decision
  })

  // ③：agent 建好时按会话加一段提示词、收起 read 工具（①）
  ctx.on('agent/created', ({ agent }) => {
    agent.ctx.systemPrompt.section({ name: 'conformance', order: 100, text: 'The conformance plugin is active.', interpolate: true })
    agent.ctx.tools.restrict({ deny: ['read'] })
  })

  // ⑤：投影：轮数与写过的记录数
  ctx.sessionProjections.register({
    key: PROJECTION,
    stateVersion: 1,
    stateSchema: z.object({ turns: z.number(), notes: z.number() }),
    init: () => ({ turns: 0, notes: 0 }),
    apply: (state: State, event: SessionEvent) => {
      if (event.type === 'turn/start') return { ...state, turns: state.turns + 1 }
      if (pluginRecordOf(event)?.type === NOTE) return { ...state, notes: state.notes + 1 }
      return state
    },
  })

  // ④：订阅流式输出，按会话数 chunk
  const chunks = new Map<string, number>()
  ctx.on('agent/assistant-stream', ({ agent }) => {
    chunks.set(agent.session.id, (chunks.get(agent.session.id) ?? 0) + 1)
  })

  // ⑤：每轮结束写一条插件记录，带上投影里的轮数
  ctx.on('session/event', async (session, event) => {
    if (event.type !== 'turn/end') return
    const state = await ctx.sessionProjections.stateOf(session, PROJECTION)
    await appendPluginRecord(session, NOTE, { chunks: chunks.get(session.id) ?? 0, turns: state?.turns ?? 0 })
  })
}
