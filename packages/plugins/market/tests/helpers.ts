/**
 * 本机的假行情源：wss，证书由 fixtures 里的测试 CA 签发（trusted 与 other 两张 CA，各签一张 localhost / 127.0.0.1 的证书，
 * 有效期一百年，只用于测试）。记下连接数与收到的订阅，测试可以向所有连接推 quote。
 */
import { readFileSync } from 'node:fs'
import { createServer, type Server } from 'node:https'
import type { AddressInfo, Socket } from 'node:net'
import { join } from 'node:path'
import { WebSocketServer, type WebSocket } from 'ws'

const FIXTURES = join(import.meta.dirname, 'fixtures')
const read = (name: string): string => readFileSync(join(FIXTURES, name), 'utf8')

export const TRUSTED_CA = read('ca-trusted.pem')
export const OTHER_CA = read('ca-other.pem')

export interface FakeSource {
  url: string
  port: number
  /** 打开过的连接数。 */
  connections: number
  /** 每次收到的订阅（代码列表）。 */
  subscriptions: string[][]
  /** 当前打开的连接。 */
  open: Set<WebSocket>
  push(message: unknown): void
  close(): Promise<void>
}

export async function fakeSource(signedBy: 'trusted' | 'other' = 'trusted'): Promise<FakeSource> {
  const server: Server = createServer({ cert: read(`server-${signedBy}.pem`), key: read(`server-${signedBy}.key`) })
  const sockets = new Set<Socket>()
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  const wss = new WebSocketServer({ server })
  const source: FakeSource = {
    url: '',
    port: 0,
    connections: 0,
    subscriptions: [],
    open: new Set(),
    push(message) {
      for (const client of source.open) client.send(JSON.stringify(message))
    },
    async close() {
      for (const client of source.open) client.terminate()
      for (const socket of sockets) socket.destroy()
      await new Promise<void>(resolve => wss.close(() => { resolve() }))
      await new Promise<void>(resolve => server.close(() => { resolve() }))
    },
  }
  wss.on('connection', (client) => {
    source.connections += 1
    source.open.add(client)
    client.on('close', () => source.open.delete(client))
    client.on('message', (data) => {
      const message = JSON.parse(String(data)) as { type?: string; symbols?: string[] }
      if (message.type === 'subscribe') source.subscriptions.push(message.symbols ?? [])
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => { resolve() }))
  source.port = (server.address() as AddressInfo).port
  source.url = `wss://localhost:${String(source.port)}/stream`
  return source
}

/** 等到条件成立（最多 3 秒）。 */
export async function until(check: () => boolean, timeoutMs = 3_000): Promise<void> {
  const started = Date.now()
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error('condition not met in time')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}
