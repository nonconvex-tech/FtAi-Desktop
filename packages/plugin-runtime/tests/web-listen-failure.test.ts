/** 插件的 HTTP 服务监听失败时，`ctx.webServer.port` 要抛错，而不是给出一个永远连不上的端口。 */
import { Server } from 'node:http'
import { Context } from 'cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebRuntime } from '../src/web-server.ts'

afterEach(() => { vi.restoreAllMocks() })

describe('WebRuntime listen failure', () => {
  it('makes ctx.webServer.port throw', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(Server.prototype, 'listen').mockImplementation(function (this: Server) {
      queueMicrotask(() => { this.emit('error', new Error('EADDRNOTAVAIL')) })
      return this
    })
    const web = new WebRuntime({ port: 4242, listening: () => {} })
    web.start()
    await new Promise((resolve) => setTimeout(resolve, 0))
    const root = new Context()
    await root.plugin(web.service)
    expect(() => (root as unknown as { webServer: { port: number } }).webServer.port).toThrow(/failed to listen/)
  })
})
