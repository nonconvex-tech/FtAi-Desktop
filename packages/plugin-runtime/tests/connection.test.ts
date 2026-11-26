import { PassThrough } from 'node:stream'
import { createInterface } from 'node:readline'
import { describe, expect, it } from 'vitest'
import { Connection, ProtocolError } from '../src/connection.ts'

/** 宿主一端：读插件写出的请求，按需写回答复。 */
function host() {
  const toPlugin = new PassThrough()
  const fromPlugin = new PassThrough()
  const connection = new Connection(toPlugin, fromPlugin)
  const lines = createInterface({ input: fromPlugin })[Symbol.asyncIterator]()
  return {
    connection,
    async next(): Promise<{ id: number }> {
      return JSON.parse((await lines.next()).value as string)
    },
    reply(message: unknown) {
      toPlugin.write(`${JSON.stringify(message)}\n`)
    },
  }
}

describe('Connection', () => {
  it('rejects with the code, message and details the host replied with', async () => {
    const peer = host()
    const pending = peer.connection.request('service.call', {})
    const { id } = await peer.next()
    peer.reply({
      id,
      error: {
        code: 'llm/provider-unavailable',
        message: 'provider ftai is not available (signed-out)',
        details: { provider: 'ftai', reason: 'signed-out' },
      },
    })
    const error = await pending.catch((error: unknown) => error)
    expect(error).toBeInstanceOf(ProtocolError)
    expect(error).toMatchObject({
      code: 'llm/provider-unavailable',
      message: 'provider ftai is not available (signed-out)',
      details: { provider: 'ftai', reason: 'signed-out' },
    })
  })

  it('leaves details undefined when the host gave none', async () => {
    const peer = host()
    const pending = peer.connection.request('service.call', {})
    const { id } = await peer.next()
    peer.reply({ id, error: { code: 'failed', message: 'broken' } })
    const error = await pending.catch((error: unknown) => error) as ProtocolError
    expect(error.code).toBe('failed')
    expect(error.details).toBeUndefined()
  })
})
