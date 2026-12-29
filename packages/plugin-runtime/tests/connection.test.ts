import { describe, expect, it } from 'vitest'
import { Connection, ProtocolError } from '../src/connection.ts'

/** 宿主一端：读插件发出的请求，按需答复。 */
function host() {
  const sent: string[] = []
  let receive: (frame: string) => void = () => {}
  const connection = new Connection({
    send: (frame) => { sent.push(frame) },
    onFrame: (listener) => { receive = listener },
  })
  connection.start()
  return {
    connection,
    next: (): { id: number } => JSON.parse(sent.shift()!) as { id: number },
    reply: (message: unknown) => { receive(JSON.stringify(message)) },
  }
}

describe('Connection', () => {
  it('rejects with the code, message and details the host replied with', async () => {
    const peer = host()
    const pending = peer.connection.request('service.call', {})
    const { id } = peer.next()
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
    const { id } = peer.next()
    peer.reply({ id, error: { code: 'failed', message: 'broken' } })
    const error = await pending.catch((error: unknown) => error) as ProtocolError
    expect(error.code).toBe('failed')
    expect(error.details).toBeUndefined()
  })
})
