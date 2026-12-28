/** `parseCmdline`、`exitOnStdinEnd` 与 `ctx.appReady`：这里用假的 program，不依赖 commander。 */
import { Readable } from 'node:stream'
import { text } from 'node:stream/consumers'
import { Context } from 'cordis'
import { describe, expect, it, vi } from 'vitest'
import { parseCmdline, type CmdlineProgram } from '@ftai/plugin-host-api'
import { AppReadiness, openAppEntry, refill } from '../src/app-entry.ts'

function host(args: string[]): { ctx: Context; exit: ReturnType<typeof vi.fn> } {
  const ctx = new Context()
  const exit = vi.fn()
  ctx.provide('cmdlineArgs', { get: () => args })
  ctx.provide('appExit', exit)
  return { ctx, exit }
}

function program(parse: (args: readonly string[]) => void): CmdlineProgram {
  const action = { _actionHandler: () => {} }
  return { name: () => 'app', commands: [], exitOverride: () => {}, configureOutput: () => {}, parse, ...action }
}

describe('parseCmdline', () => {
  it('help and parse errors from any copy of commander become an exit request', () => {
    const { ctx, exit } = host(['--help'])
    parseCmdline(ctx, program(() => { throw Object.assign(new Error('(help)'), { code: 'commander.helpDisplayed', exitCode: 0 }) }))
    expect(exit).toHaveBeenCalledWith(0)
  })

  it('other errors are the plugin\'s own', () => {
    const { ctx } = host([])
    expect(() => { parseCmdline(ctx, program(() => { throw new Error('boom') })) }).toThrow('boom')
  })

  it('rejects a program without an action: nothing would ever be published', () => {
    const { ctx } = host([])
    const bare: CmdlineProgram = { name: () => 'app', commands: [], exitOverride: () => {}, configureOutput: () => {}, parse: () => {} }
    expect(() => { parseCmdline(ctx, bare) }).toThrow('no command in the program declares an action')
  })
})

describe('AppReadiness', () => {
  it('runs waiting listeners on commit, later ones right away, cancelled ones never', () => {
    const readiness = new AppReadiness()
    const waiting = vi.fn()
    const cancelled = vi.fn()
    readiness.onReady(waiting)
    readiness.onReady(cancelled)()
    readiness.commit()
    readiness.commit()
    const late = vi.fn()
    readiness.onReady(late)
    expect(waiting).toHaveBeenCalledTimes(1)
    expect(cancelled).not.toHaveBeenCalled()
    expect(late).toHaveBeenCalledTimes(1)
  })

  it('a listener that throws does not stop the others', () => {
    const readiness = new AppReadiness()
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const next = vi.fn()
    readiness.onReady(() => { throw new Error('boom') })
    readiness.onReady(next)
    readiness.commit()
    expect(next).toHaveBeenCalled()
    error.mockRestore()
  })

  it('after abandon nothing runs', () => {
    const readiness = new AppReadiness()
    const listener = vi.fn()
    readiness.onReady(listener)
    readiness.abandon()
    readiness.commit()
    readiness.onReady(listener)
    expect(listener).not.toHaveBeenCalled()
  })
})

describe('openAppEntry', () => {
  it('gives the launcher arguments, frozen', () => {
    const entry = openAppEntry({ args: ['a', 'b'], stdin: '/nonexistent/in', stdout: '/nonexistent/out' })
    expect(entry.launched).toBe(true)
    expect(entry.args.get()).toEqual(['a', 'b'])
    expect(Object.isFrozen(entry.args.get())).toBe(true)
    entry.stdin?.destroy()
    entry.stdout?.destroy()
  })

  it('without a launcher there are no arguments and no connection', () => {
    const entry = openAppEntry(null)
    expect(entry).toMatchObject({ launched: false, stdin: undefined, stdout: undefined })
    expect(entry.args.get()).toEqual([])
  })
})

describe('refill', () => {
  it('an ended stream reads what the source has, to its end', async () => {
    const ended = new Readable()
    ended.push(null)
    const long = 'x'.repeat(200_000)
    refill(ended, Readable.from([Buffer.from('first\n'), Buffer.from(long)]))
    expect(await text(ended)).toBe(`first\n${long}`)
  })
})
