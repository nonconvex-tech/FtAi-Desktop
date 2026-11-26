import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { Context } from 'cordis'
import { SubprocessExecutableNotFoundError, type SubprocessHandle, type SubprocessService, type SubprocessSpawnSpec } from '@ftai/plugin-host-api'
import { afterEach, describe, expect, it } from 'vitest'
import { SubprocessRuntime } from '../src/subprocess.ts'

const posix = process.platform !== 'win32'
const dirs: string[] = []
const cleanups: (() => unknown)[] = []

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()))
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ftai-subprocess-test-'))
  dirs.push(dir)
  return dir
}

/** 真的 cordis 上下文：一个名为 consumer 的插件拿到服务；撤销它的 fiber 就是撤销插件。 */
async function consumer() {
  const root = new Context()
  const runtime = new SubprocessRuntime()
  await root.plugin(runtime.service)
  let subprocess!: SubprocessService
  const fiber = root.plugin({
    name: 'consumer',
    inject: ['subprocess'],
    apply(ctx: Context) { subprocess = ctx.subprocess },
  })
  await fiber
  const dispose = (): unknown => (fiber as unknown as { dispose(): unknown }).dispose()
  cleanups.push(dispose)
  return { subprocess, runtime, dispose }
}

const COLLECT = { maxBytes: 1024 * 1024 }

/** 用 node 跑一段脚本，stdout 与 stderr 都收集。 */
function script(source: string, more: Partial<SubprocessSpawnSpec> = {}): SubprocessSpawnSpec {
  return { argv: [process.execPath, '-e', source], cwd: tmpdir(), stdio: { stdin: 'ignore', stdout: COLLECT, stderr: COLLECT }, graceMs: 2000, ...more }
}

function stdoutOf(handle: SubprocessHandle): string {
  return handle.collected.stdout!.readFrom(0).text
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 8000
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((wake) => setTimeout(wake, 20))
  }
}

describe('ctx.subprocess.spawn', () => {
  it('runs a fully specified process and reports the direct child\'s exit', async () => {
    const { subprocess } = await consumer()
    const handle = subprocess.spawn(script('process.stdout.write("hello"); process.stderr.write("oops"); process.exit(3)'))
    expect(await handle.done).toEqual({ exitCode: 3, signal: null })
    expect(stdoutOf(handle)).toBe('hello')
    expect(handle.collected.stderr!.readFrom(0).text).toBe('oops')
    expect(handle.stdout).toBeUndefined()
    expect(handle.stdin).toBeUndefined()
    await expect(handle.waitForExit()).resolves.toBe(true)
  })

  it('scrubs credentials and the host\'s own variables; explicit env wins, undefined removes', async () => {
    const { subprocess } = await consumer()
    const names = { MY_API_KEY: 'k', SOME_TOKEN: 't', DB_PASSWORD: 'p', A_SECRET: 's', FTAI_HOST_HOME: '/h', DSH_THING: 'd', ELECTRON_RUN_AS_NODE: '1', PLAIN_ONE: 'plain', PLAIN_TWO: 'two' }
    Object.assign(process.env, names)
    cleanups.push(() => { for (const name of Object.keys(names)) Reflect.deleteProperty(process.env, name) })
    const handle = subprocess.spawn(script('process.stdout.write(JSON.stringify(process.env))', { env: { SOME_TOKEN: 'given', PLAIN_TWO: undefined, EXTRA: 'x' } }))
    await handle.done
    const seen = JSON.parse(stdoutOf(handle)) as Record<string, string>
    for (const name of ['MY_API_KEY', 'DB_PASSWORD', 'A_SECRET', 'FTAI_HOST_HOME', 'DSH_THING', 'ELECTRON_RUN_AS_NODE', 'PLAIN_TWO']) expect(seen[name], name).toBeUndefined()
    expect(seen).toMatchObject({ PLAIN_ONE: 'plain', SOME_TOKEN: 'given', EXTRA: 'x' })
    expect(seen['PATH']).toBeDefined()
  })

  it('writes batch stdin and closes it; pipes are raw for the caller', async () => {
    const { subprocess } = await consumer()
    const echo = 'process.stdin.pipe(process.stdout)'
    const batch = subprocess.spawn(script(echo, { stdio: { stdin: { data: 'batch' }, stdout: COLLECT, stderr: 'inherit' } }))
    await batch.done
    expect(stdoutOf(batch)).toBe('batch')
    const piped = subprocess.spawn(script(echo, { stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' } }))
    const chunks: Buffer[] = []
    piped.stdout!.on('data', (chunk: Buffer) => { chunks.push(chunk) })
    piped.stdin!.end('piped')
    await piped.done
    expect(Buffer.concat(chunks).toString()).toBe('piped')
    expect(piped.collected.stdout).toBeUndefined()
  })

  it('keeps the tail in memory, reads by offset without consuming, and spills the whole stream', async () => {
    const { subprocess } = await consumer()
    const handle = subprocess.spawn(script('process.stdout.write("a".repeat(2000) + "TAIL")', {
      stdio: { stdin: 'ignore', stdout: { maxBytes: 100, spill: { maxBytes: 1024 * 1024 } }, stderr: 'inherit' },
    }))
    await handle.done
    const reader = handle.collected.stdout!
    const all = reader.readFrom(0)
    expect(all.lossy).toBe(true)
    expect(all.text).toHaveLength(100)
    expect(all.text.endsWith('TAIL')).toBe(true)
    expect(all.nextOffset).toBe(2004)
    expect(reader.readFrom(2000)).toMatchObject({ text: 'TAIL', lossy: false })
    expect(reader.readFrom(0).text).toBe(all.text)
    expect(readFileSync(all.spillPath!, 'utf8')).toHaveLength(2004)
    rmSync(all.spillPath!)
  })

  it('discards a spill that outgrew its cap, keeping the tail', async () => {
    const { subprocess } = await consumer()
    const handle = subprocess.spawn(script('process.stdout.write("x".repeat(50000))', {
      stdio: { stdin: 'ignore', stdout: { maxBytes: 10, spill: { maxBytes: 100 } }, stderr: 'inherit' },
    }))
    await handle.done
    const read = handle.collected.stdout!.readFrom(0)
    expect(read.text).toHaveLength(10)
    expect(read.spillPath).toBeUndefined()
  })

  it('rejects done when the program cannot start, and throws synchronously on a bad request', async () => {
    const { subprocess } = await consumer()
    const missing = subprocess.spawn({ argv: [join(tempDir(), 'no-such-program')], cwd: tmpdir(), stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' }, graceMs: 100 })
    await expect(missing.done).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(missing.waitForExit()).resolves.toBe(true)
    expect(() => subprocess.spawn(script('', { graceMs: 0 }))).toThrow('graceMs')
    expect(() => subprocess.spawn(script('', { argv: [] }))).toThrow('argv')
    expect(() => subprocess.spawn(script('', { signal: AbortSignal.abort('nope') }))).toThrow('aborted before spawn: nope')
    expect(() => subprocess.spawn(script('', { stdio: { stdin: 'ignore', stdout: 'inherit', stderr: 'inherit', control: 'pipe' } as never }))).toThrow('control')
  })

  it.skipIf(!posix)('terminates the whole group: TERM first, KILL after the grace, waitForExit sees the survivors', async () => {
    const { subprocess } = await consumer()
    const dir = tempDir()
    const pidFile = join(dir, 'grandchild.pid')
    // 子进程扛着 SIGTERM，孙进程也扛着
    const handle = subprocess.spawn({
      argv: ['sh', '-c', `trap '' TERM; (trap '' TERM; echo $$ > /dev/null; sh -c 'trap "" TERM; echo $$ > ${pidFile}; while :; do sleep 0.05; done') & while :; do sleep 0.05; done`],
      cwd: dir,
      stdio: { stdin: 'ignore', stdout: 'inherit', stderr: 'inherit' },
      graceMs: 300,
    })
    await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim() !== '', 'the grandchild to start')
    const grandchild = Number(readFileSync(pidFile, 'utf8'))
    const started = Date.now()
    handle.terminate()
    handle.terminate()
    await expect(handle.waitForExit()).resolves.toBe(true)
    expect(Date.now() - started).toBeGreaterThanOrEqual(250)
    expect(await handle.done).toEqual({ exitCode: null, signal: 'SIGKILL' })
    expect(isAlive(grandchild)).toBe(false)
  })

  it.skipIf(!posix)('waitForExit outlives the direct child while a background descendant holds the group', async () => {
    const { subprocess } = await consumer()
    const handle = subprocess.spawn({ argv: ['sh', '-c', 'sleep 30 & exit 0'], cwd: tmpdir(), stdio: { stdin: 'ignore', stdout: 'inherit', stderr: 'inherit' }, graceMs: 100 })
    expect(await handle.done).toEqual({ exitCode: 0, signal: null })
    const abort = new AbortController()
    const waiting = handle.waitForExit(abort.signal)
    setTimeout(() => { abort.abort() }, 100)
    await expect(waiting).resolves.toBe(false)
    await expect(handle.waitForExit(AbortSignal.abort())).resolves.toBe(false)
    handle.terminate()
    await expect(handle.waitForExit()).resolves.toBe(true)
  })

  it('terminates on the spec signal; the caller classifies the cause', async () => {
    const { subprocess } = await consumer()
    const abort = new AbortController()
    const handle = subprocess.spawn(script('setInterval(() => {}, 1000); process.stdout.write("up")', { signal: abort.signal }))
    await until(() => stdoutOf(handle) === 'up', 'the child to start')
    abort.abort(new Error('deadline'))
    expect((await handle.done).exitCode).not.toBe(0)
    await expect(handle.waitForExit()).resolves.toBe(true)
  })

  it.skipIf(!posix)('kills what is left when the plugin is revoked, and revoking waits for it', async () => {
    const { subprocess, dispose } = await consumer()
    const dir = tempDir()
    const pidFile = join(dir, 'pid')
    const handle = subprocess.spawn({
      argv: ['sh', '-c', `trap '' TERM; echo $$ > ${pidFile}; while :; do sleep 0.05; done`],
      cwd: dir,
      stdio: { stdin: 'ignore', stdout: 'inherit', stderr: 'inherit' },
      graceMs: 200,
    })
    await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim() !== '', 'the child to start')
    const pid = Number(readFileSync(pidFile, 'utf8'))
    await dispose()
    expect(isAlive(pid)).toBe(false)
    expect(await handle.done).toEqual({ exitCode: null, signal: 'SIGKILL' })
    // 插件撤销之后不能再起
    expect(() => subprocess.spawn(script(''))).toThrow()
  })

  it.skipIf(!posix)('killAll stops every live group synchronously, without waiting for a grace', async () => {
    const { subprocess, runtime } = await consumer()
    const handle = subprocess.spawn({ argv: ['sh', '-c', `trap '' TERM; while :; do sleep 0.05; done`], cwd: tmpdir(), stdio: { stdin: 'ignore', stdout: 'inherit', stderr: 'inherit' }, graceMs: 60_000 })
    runtime.killAll()
    expect(await handle.done).toEqual({ exitCode: null, signal: 'SIGKILL' })
  })
})

describe('ctx.subprocess.resolveExecutable', () => {
  it('verifies absolute paths, searches PATH for bare names, and refuses relative paths', async () => {
    const { subprocess } = await consumer()
    await expect(subprocess.resolveExecutable(process.execPath)).resolves.toBe(process.execPath)
    const found = await subprocess.resolveExecutable(posix ? 'sh' : 'cmd')
    expect(isAbsolute(found)).toBe(true)
    await expect(subprocess.resolveExecutable('no-such-program-anywhere')).rejects.toBeInstanceOf(SubprocessExecutableNotFoundError)
    await expect(subprocess.resolveExecutable(join(tmpdir(), 'no-such-program'))).rejects.toBeInstanceOf(SubprocessExecutableNotFoundError)
    await expect(subprocess.resolveExecutable('./relative')).rejects.toThrow('relative path')
    await expect(subprocess.resolveExecutable('')).rejects.toThrow('non-empty')
    await expect(subprocess.resolveExecutable('sh', undefined, AbortSignal.abort(new Error('stop')))).rejects.toThrow('stop')
    // 只按给的 PATH 找
    await expect(subprocess.resolveExecutable(posix ? 'sh' : 'cmd', { PATH: tempDir() })).rejects.toBeInstanceOf(SubprocessExecutableNotFoundError)
  })
})

describe('ctx.subprocess.terminalEnvironment', () => {
  it('gives the platform and the preferred shell, and has no spawnTerminal', async () => {
    const { subprocess } = await consumer()
    expect((await subprocess.terminalEnvironment()).platform).toBe(posix ? 'posix' : 'windows')
    await expect(subprocess.terminalEnvironment(AbortSignal.abort(new Error('stop')))).rejects.toThrow('stop')
    expect('spawnTerminal' in subprocess).toBe(false)
  })
})
