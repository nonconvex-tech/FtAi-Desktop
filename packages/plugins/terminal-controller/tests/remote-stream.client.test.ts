/** 断开后重开的流（src/client/stream.ts）：断开时换代次重开，终端自己的失败、后端已停与正常结束不重开，dispose 等迭代结束。 */
import { expect, it } from 'vitest'
import { isDisconnected, isStopped, reconnectingStream, TerminalError } from '../src/client/stream.ts'

/** 按次给出的连接：每次打开取下一份帧，帧取完后按给定的方式结束。 */
function connections(plan: { frames: number[]; end: 'disconnect' | 'fail' | 'stop' | 'end' | 'hang' }[]) {
  let opened = 0
  return {
    get opened() { return opened },
    async *open(signal: AbortSignal): AsyncIterable<number> {
      const step = plan[opened++]!
      for (const frame of step.frames) yield frame
      if (step.end === 'disconnect') throw new TerminalError('disconnected', 'rust host connection closed')
      if (step.end === 'fail') throw new TerminalError('terminal/unavailable', 'gone')
      if (step.end === 'stop') throw new TerminalError('unavailable', 'the plugin providing `terminal.follow` has stopped')
      if (step.end === 'hang') await new Promise<void>((resolve) => { signal.addEventListener('abort', () => { resolve() }, { once: true }) })
    },
  }
}

it('终端自己的失败与正常结束都不重开', async () => {
  const failing = connections([{ frames: [1], end: 'fail' }])
  const stream = reconnectingStream({ open: signal => failing.open(signal), ended: () => new Error('ended') })
  await expect((async () => { for await (const _ of stream) { /* 取完 */ } })()).rejects.toMatchObject({ code: 'terminal/unavailable' })
  expect(failing.opened).toBe(1)

  const ending = connections([{ frames: [], end: 'end' }])
  const ended = reconnectingStream({ open: signal => ending.open(signal), ended: () => new TerminalError('terminal/view', 'attachment ended') })
  await expect((async () => { for await (const _ of ended) { /* 取完 */ } })()).rejects.toMatchObject({ code: 'terminal/view' })
})

it('后端已停（「功能与插件」页停用终端）不重开，认作已停而不是断开', async () => {
  const stopping = connections([{ frames: [1], end: 'stop' }])
  const stream = reconnectingStream({ open: signal => stopping.open(signal), ended: () => new Error('ended') })
  const failure = await (async () => { for await (const _ of stream) { /* 取完 */ } })().catch((error: unknown) => error)
  expect(stopping.opened).toBe(1)
  expect(isStopped(failure)).toBe(true)
  expect(isDisconnected(failure)).toBe(false)
})

it('还没开始迭代时 dispose 立即兑现', async () => {
  const stream = reconnectingStream({ open: async function* () { /* 不会打开 */ }, ended: () => new Error('ended') })
  await expect(stream.dispose()).resolves.toBeUndefined()
})
