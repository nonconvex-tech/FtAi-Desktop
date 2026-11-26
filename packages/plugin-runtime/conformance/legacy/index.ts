/**
 * 契约一致性测试插件：0.12 写法的基准版。只作迁移 codemod 与对照表测试的输入
 * （`tests/plugin-sdk-migrate.test.ts`、`tests/porting-table.test.ts` 按文本读它），仓库已不依赖 0.12 的包，它不再编译，也不在 Rust 宿主里运行；
 * 迁到 Rust 宿主的版本在 ../next/index.ts，两份的差别只能是对照表里的三类改动（同步读取改异步、活对象改句柄、内部类型改 SDK 类型）
 * 加上 codemod 改写的 import。
 *
 * 六类扩展点各用一遍：注册工具（① 声明 + ⑥ 执行）、拦截并改判工具调用（②）、等待 agent/created 并按会话加提示词段与收起工具
 * （③ + ①）、订阅流式输出（④）、写插件记录并维护投影（⑤）。
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import { appendPluginRecord, pluginRecordOf } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-system-prompt'
import { defineTool } from '@deepseek-ai/dsh-tools'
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

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    'plugin:conformance/note': Note
  }
}

declare module '@deepseek-ai/dsh-session-projection/types' {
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
    agent.ctx.systemPrompt.section({ name: 'conformance', order: 100, text: 'The conformance plugin is active.' })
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
  ctx.on('session/event', (session, event) => {
    if (event.type !== 'turn/end') return
    const state = ctx.sessionProjections.stateOf(session, PROJECTION)
    appendPluginRecord(session, NOTE, { chunks: chunks.get(session.id) ?? 0, turns: state?.turns ?? 0 })
  })
}
