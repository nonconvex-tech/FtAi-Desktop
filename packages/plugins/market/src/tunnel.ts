/**
 * 经宿主的本机隧道代理连到目标：活的 socket 跨不了进程（0.12 里出网插件直接给打通的 socket），宿主按设置页的代理发一张
 * 一次性的票（内部 SDK 的 `ftaiNetwork.tunnel`），这里向 127.0.0.1 上的代理 CONNECT 到票上的目标，打通后调用方在这条
 * 连接上做 TLS 握手。
 * @module @ftai/plugin-market/tunnel
 */

import { request } from 'node:http'
import type { Socket } from 'node:net'
import type { FtaiTunnel } from '@ftai/plugin-sdk-internal/host'

/** 宿主连上游代理最多等 10 秒，这里多留一点。 */
const CONNECT_TIMEOUT_MS = 15_000

/**
 * @param signal - 取消时放弃握手并断开。
 * @returns 已打通到目标的 TCP 连接。
 * @throws Error 本机代理拒绝（票不对、上游代理不可达或拒绝）或超时。
 */
export function connectTunnel(ticket: FtaiTunnel, signal: AbortSignal): Promise<Socket> {
  return new Promise<Socket>((resolve, reject) => {
    const req = request({
      host: '127.0.0.1',
      port: ticket.port,
      method: 'CONNECT',
      path: ticket.target,
      headers: { Host: ticket.target, 'Proxy-Authorization': `Bearer ${ticket.token}` },
      timeout: CONNECT_TIMEOUT_MS,
      signal,
    })
    req.once('connect', (response, socket, head) => {
      // 握手由这边先发，打通之后、握手之前对面不该有字节
      if (response.statusCode === 200 && head.length === 0) {
        resolve(socket)
        return
      }
      socket.destroy()
      reject(new Error(`local tunnel refused: HTTP ${String(response.statusCode)}`))
    })
    req.once('timeout', () => { req.destroy(new Error('local tunnel did not answer in time')) })
    req.once('error', reject)
    req.end()
  })
}
