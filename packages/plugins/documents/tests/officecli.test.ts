import { describe, expect, it } from 'vitest'
import { failureMessage, runOfficecli } from '../src/officecli.ts'

// 用 Node 自己充当被调用的程序，不依赖 officecli 本身，各平台都能跑
const node = process.execPath

function script(code: string): string[] {
  return ['-e', code]
}

describe('runOfficecli', () => {
  it('带上关闭自动更新与常驻进程的环境变量，返回退出码与输出', async () => {
    const output = await runOfficecli(node, script('process.stdout.write([process.env.OFFICECLI_SKIP_UPDATE, process.env.OFFICECLI_NO_AUTO_RESIDENT].join(","))'), AbortSignal.timeout(10_000))
    expect(output).toEqual({ success: true, stdout: '1,1', stderr: '' })
  })

  it('非零退出不抛错；失败说明 stderr 优先', async () => {
    const output = await runOfficecli(node, script('process.stdout.write("out"); process.stderr.write("err\\n"); process.exit(3)'), AbortSignal.timeout(10_000))
    expect(output.success).toBe(false)
    expect(failureMessage(output)).toBe('err')
    expect(failureMessage({ success: false, stdout: ' only stdout ', stderr: '' })).toBe('only stdout')
  })

  it('超时、输出超限与中止都结束进程并失败', async () => {
    const forever = script('setInterval(() => {}, 1000)')
    await expect(runOfficecli(node, forever, AbortSignal.timeout(10_000), { timeoutMs: 200 })).rejects.toThrow(/timed out/)
    await expect(runOfficecli(node, script('process.stdout.write("x".repeat(5000)); setInterval(() => {}, 1000)'), AbortSignal.timeout(10_000), { maxOutputBytes: 100 }))
      .rejects.toThrow(/exceeded/)
    const controller = new AbortController()
    const running = runOfficecli(node, forever, controller.signal)
    setTimeout(() => { controller.abort(new Error('switched file')) }, 100)
    await expect(running).rejects.toThrow('switched file')
  })

  it('程序起不来时失败', async () => {
    await expect(runOfficecli('/nonexistent/officecli', [], AbortSignal.timeout(10_000))).rejects.toThrow()
  })
})
