/**
 * 经宿主的本机隧道代理连到目标：带着票上的口令 CONNECT 到票上的目标，打通后的连接直通目标；代理拒绝时失败。
 * 本机代理用 Node 的 HTTP 服务替身（宿主侧的实现与测试在 Rust 的出网插件里）。
 */
import { once } from 'node:events'
import { createServer, type Server } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { connectTunnel } from '../src/tunnel.ts'

let server: Server | undefined
afterEach(async () => {
  server?.closeAllConnections()
  await new Promise((resolve) => server?.close(resolve))
  server = undefined
})

/** 只认口令 `t1` 的本机代理：打通后把收到的字节原样送回。记下每次 CONNECT 的目标与认证头。 */
async function localProxy(): Promise<{ port: number; seen: Array<{ target: string | undefined; auth: string | undefined }> }> {
  const seen: Array<{ target: string | undefined; auth: string | undefined }> = []
  server = createServer()
  server.on('connect', (request, socket: Socket) => {
    seen.push({ target: request.url, auth: request.headers['proxy-authorization'] })
    if (request.headers['proxy-authorization'] !== 'Bearer t1') {
      socket.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n')
      return
    }
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    socket.pipe(socket)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return { port: (server.address() as AddressInfo).port, seen }
}

describe('本机隧道', () => {
  it('带着口令 CONNECT 到票上的目标，打通后直通目标', async () => {
    const { port, seen } = await localProxy()
    const socket = await connectTunnel({ port, target: 'quotes.test:443', token: 't1' }, new AbortController().signal)
    socket.write('ping')
    const [echoed] = await once(socket, 'data') as [Buffer]
    expect(echoed.toString()).toBe('ping')
    socket.destroy()
    expect(seen).toEqual([{ target: 'quotes.test:443', auth: 'Bearer t1' }])
  })

  it('代理拒绝时失败；取消时放弃', async () => {
    const { port } = await localProxy()
    await expect(connectTunnel({ port, target: 'quotes.test:443', token: 'stale' }, new AbortController().signal))
      .rejects.toThrow('local tunnel refused: HTTP 407')
    const controller = new AbortController()
    controller.abort()
    await expect(connectTunnel({ port, target: 'quotes.test:443', token: 't1' }, controller.signal)).rejects.toThrow()
  })
})
