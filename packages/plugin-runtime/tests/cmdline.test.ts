/** `parseCmdline`、`exitOnStdinEnd` 与 `ctx.appReady`：这里用假的 program，不依赖 commander。 */
import { Context } from 'cordis'
import { describe, expect, it, vi } from 'vitest'
import { parseCmdline, type CmdlineProgram } from '@ftai/plugin-host-api'
import { AppReadiness, takeAppEntry } from '../src/app-entry.ts'

function host(args: string[]): { ctx: Context; exit: ReturnType<typeof vi.fn> } {
  const ctx = new Context()
  const exit = vi.fn()
  ctx.provide('cmdlineArgs', { get: () => args })
  ctx.provide('appExit', exit)
  return { ctx, exit }
}

function program(parse: (args: readonly string[]) => void, overrides: Partial<CmdlineProgram> = {}): CmdlineProgram {
  const action = { _actionHandler: () => {} }
  return { name: () => 'app', commands: [], exitOverride: () => {}, configureOutput: () => {}, parse, ...action, ...overrides }
}

describe('parseCmdline', () => {
  it('parses the launcher arguments as user arguments', () => {
    const { ctx, exit } = host(['--flag'])
    const parse = vi.fn()
    parseCmdline(ctx, program(parse))
    expect(parse).toHaveBeenCalledWith(['--flag'], { from: 'user' })
    expect(exit).not.toHaveBeenCalled()
  })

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

  it('routes every subcommand through the exit override', () => {
    const { ctx } = host([])
    const override = vi.fn()
    const child: CmdlineProgram = { name: () => 'sub', commands: [], exitOverride: override, configureOutput: () => {}, parse: () => {} }
    parseCmdline(ctx, program(() => {}, { commands: [child] }))
    expect(override).toHaveBeenCalled()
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

describe('takeAppEntry', () => {
  it('reads the launcher arguments, freezes them and takes them out of the environment', () => {
    const env: NodeJS.ProcessEnv = { FTAI_APP_ARGS: '["a","b"]', PATH: '/bin' }
    const entry = takeAppEntry(env)
    expect(entry.launched).toBe(true)
    expect(entry.args.get()).toEqual(['a', 'b'])
    expect(Object.isFrozen(entry.args.get())).toBe(true)
    expect(env).toEqual({ PATH: '/bin' })
  })

  it('without a launcher there are no arguments and no connection', () => {
    expect(takeAppEntry({})).toMatchObject({ launched: false, stdin: undefined, stdout: undefined })
    expect(takeAppEntry({}).args.get()).toEqual([])
  })

  it('takes the stdio variables out of the environment and keeps stdin and stdout apart', () => {
    const env: NodeJS.ProcessEnv = { FTAI_APP_ARGS: '[]', FTAI_APP_STDIN: '/nonexistent/in', FTAI_APP_STDOUT: '/nonexistent/out' }
    const entry = takeAppEntry(env)
    expect(env).toEqual({})
    expect(entry.stdin).toBeDefined()
    expect(entry.stdout).toBeDefined()
    expect(entry.stdin).not.toBe(entry.stdout)
    entry.stdin?.destroy()
    entry.stdout?.destroy()
  })

  it('rejects anything but a list of strings', () => {
    expect(() => takeAppEntry({ FTAI_APP_ARGS: '[1]' })).toThrow('JSON array of strings')
    expect(() => takeAppEntry({ FTAI_APP_ARGS: '{}' })).toThrow('JSON array of strings')
  })
})
