#!/usr/bin/env node
/**
 * 收集一份旧版数据样本（M4：用真实用户的数据验证导入）。在提供样本的人的机器上运行：只要 Node 18.3 以上，
 * 只用 Node 自带的模块，不依赖本仓库，单独把这个文件发过去就能用。
 *
 * 只收导入要读的部分，打成一个 `<名字>.tar.gz`，布局与 `~/ftai-import-samples/<名字>/` 相同：
 * - `ftai/`：旧版数据目录（`~/.ftai`，设了 FTAI_HOME 时用它）里的会话、界面缓存、附件、项目、已安排、每轮改动、
 *   goal 库，以及新旧版共用、导入核对时要看的 Skill、能力包、数据源与命令规则；
 * - `userData/<应用>/preferences.json`：旧版正式版与开发版的偏好；
 * - `SAMPLE.md`（平台与数量）、`CHECKSUMS.sha256`（相对样本目录，`shasum -a 256 -c` 可直接核对）。
 *
 * 机密不进样本，拿不准的一律不收（fail-closed）：
 * - 凭据文件（`.credentials.json`、`auth.json`、`secrets/`、`.data-source-credentials.json`）、userData 的 Local Storage
 *   （存着登录令牌）与钥匙串都不读，只在 SAMPLE.md 里记下有没有，导入时这几样要看在不在；
 * - `models.json`、`hooks.json` 与偏好：名字像机密的字段（API key、token、密码等）的值换成占位符；
 * - `config.toml`（及 `<名字>.config.toml`）：只留结构。字符串值除了白名单里的（命令、路径、名字、枚举）一律换成占位符，
 *   `env` 与请求头下的全换，地址只留到路径，注释去掉。遇到认不出的写法（多行字符串等）整份不收，在 SAMPLE.md 里注明；
 * - 新版自己的数据（`harness`）、记忆、日志库、缓存与浏览器数据不收；符号链接不跟随，只记数量。
 *
 * 对话内容原样收（导入要对照真实内容），所以样本里有全部对话。运行时只打印数量，不打印内容。
 *
 * 用法：node collect-sample.mjs [--name <名字>] [--out <目录>] [--app-data <目录>]
 *   --name      样本名，默认 `sample-<平台>-<日期>`；--out 放压缩包的目录，默认当前目录；
 *   --app-data  旧版 userData 的上级目录，默认按平台（macOS `~/Library/Application Support`，Windows `%APPDATA%`）。
 * 先完全退出 FtAi Desktop（托盘菜单里的「退出」）：旧版运行时会改这些文件，收到一半的文件会让压缩包作废。
 */

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync } from 'node:fs'
import { lstat, readdir, readFile, rm } from 'node:fs/promises'
import { arch, homedir, release } from 'node:os'
import { join, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { createGzip } from 'node:zlib'

export const PLACEHOLDER = '<redacted>'

/** 旧版的两个应用名（userData 的目录名、进程名）。 */
const APPS = ['FtAi Desktop', 'FtAi Desktop Dev']

/** 原样收的目录与文件（相对 FTAI_HOME）。goal 库带上未合并的 WAL：旧版没正常退出时最近的改动还在里面。 */
const DIRS = ['sessions', 'archived_sessions', 'desktop/session-messages', 'desktop/attachments', 'skills', 'plugins/cache', 'data-sources', 'rules']
const FILES = [
  'desktop/sessions.json', 'desktop/acn-session-creations.json', 'desktop/acn-deleted-sources.json', 'desktop/projects.json',
  'desktop/automations.json', 'desktop/local-changes.json', 'goals_1.sqlite', 'goals_1.sqlite-wal',
]
/** 去掉机密后收的 JSON。 */
const JSON_FILES = ['models.json', 'hooks.json']
/** 不收、只记有没有的（凭据与新版、记忆的数据）。 */
const PRESENCE = [
  '.credentials.json', 'auth.json', '.data-source-credentials.json', 'secrets', 'desktop/tauri-local-storage-migration-v1.json',
  'desktop/tauri-local-storage-migration-v1.completed.json', 'memories', 'harness', 'managed_config.toml',
]

// ---- 机密字段 ----

/** 值算机密的字段名（JSON 的键、TOML 的键都按它判断）：以这些词结尾的，如 `apiKey`、`refreshToken`、`x-api-key`。 */
const SECRET_NAME = /(api[_-]?key|access[_-]?key|private[_-]?key|secret|token|passw(?:or)?d|cookie|authorization|bearer|credentials?)$/i

/**
 * 把名字像机密的字段的字符串值换成占位符；其余原样。
 * @returns 换过的值与换了几处。
 */
export function redactJson(value) {
  let count = 0
  const walk = (node, key) => {
    if (Array.isArray(node)) return node.map(item => walk(item, key))
    if (node !== null && typeof node === 'object') return Object.fromEntries(Object.entries(node).map(([name, item]) => [name, walk(item, name)]))
    if (typeof node === 'string' && node !== '' && key !== undefined && SECRET_NAME.test(key)) {
      count += 1
      return PLACEHOLDER
    }
    return node
  }
  return { value: walk(value, undefined), count }
}

// ---- config.toml ----

/** 原样保留字符串值的键：命令、路径、名字与枚举，导入要按它们换算，本身不是机密。 */
const TOML_KEEP = new Set([
  'command', 'cwd', 'path', 'name', 'type', 'transport', 'source', 'model', 'model_provider', 'model_reasoning_effort',
  'approval_policy', 'sandbox_mode', 'approval_mode', 'default_tools_approval_mode', 'trust_level', 'enabled_tools',
  'disabled_tools', 'env_vars', 'bearer_token_env_var',
])
/** 只留到路径的地址（去掉用户名密码、查询串与片段，令牌常放在那里）。 */
const TOML_URL = new Set(['url', 'base_url'])
/** 这些表下的值全部换掉：环境变量与请求头的值就是机密的常见位置，键名说明不了什么。 */
const TOML_SECRET_TABLE = new Set(['env', 'http_headers', 'headers', 'env_http_headers'])

class UnsupportedToml extends Error {}

/** 把 TOML 切成记号；只认 config.toml 实际用到的写法，认不出的抛 {@link UnsupportedToml}。 */
function tomlTokens(text) {
  const tokens = []
  let i = 0
  while (i < text.length) {
    const rest = text.slice(i)
    let match
    if (rest.startsWith('"""') || rest.startsWith("'''")) throw new UnsupportedToml('multi-line string')
    if ((match = /^(?:\r?\n)/.exec(rest))) tokens.push({ kind: 'newline', text: match[0] })
    else if ((match = /^[ \t]+/.exec(rest))) tokens.push({ kind: 'space', text: match[0] })
    else if ((match = /^#[^\r\n]*/.exec(rest))) tokens.push({ kind: 'comment', text: match[0] })
    else if ((match = /^"(?:[^"\\\r\n]|\\.)*"/.exec(rest))) tokens.push({ kind: 'string', text: match[0] })
    else if ((match = /^'[^'\r\n]*'/.exec(rest))) tokens.push({ kind: 'string', text: match[0] })
    else if ((match = /^[[\]{}=,.]/.exec(rest))) tokens.push({ kind: 'punct', text: match[0] })
    else if ((match = /^[A-Za-z0-9_+\-:]+/.exec(rest))) tokens.push({ kind: 'bare', text: match[0] })
    else throw new UnsupportedToml(`unexpected character at ${String(i)}`)
    i += match[0].length
  }
  return tokens
}

/** 字符串记号的值；转义认不出时为 undefined（调用方按机密处理）。 */
function tomlStringValue(token) {
  if (token.startsWith("'")) return token.slice(1, -1)
  try {
    return JSON.parse(token)
  } catch {
    return undefined
  }
}

/** 地址去掉用户名密码、查询串与片段；没有这几样的原样保留，解析不了的按机密处理。 */
function keepUrl(token) {
  try {
    const url = new URL(tomlStringValue(token) ?? '')
    if (url.username === '' && url.password === '' && url.search === '' && url.hash === '') return token
    return JSON.stringify(`${url.protocol}//${url.host}${url.pathname}`)
  } catch {
    return undefined
  }
}

/**
 * 去掉 config.toml 里的机密，结构（表、键、数组长度、数字与布尔）不变。
 * @returns 换过的文本与换了几处字符串。
 * @throws UnsupportedToml 遇到认不出的写法。
 */
export function redactToml(text) {
  const tokens = tomlTokens(text)
  let out = ''
  let count = 0
  let table = [] // 当前 [表头] 的各段
  let atLineStart = true
  // 值里的嵌套：每层是数组或内联表；内联表记着当前的键路径与是否在等键
  let stack = []
  let keyPath = [] // 当前行 `a.b = …` 的键
  let pendingKey = [] // 正在读的键（行首或内联表里）
  let readingKey = false

  const keyOf = part => (part.kind === 'string' ? tomlStringValue(part.text) ?? '' : part.text)
  const valuePath = () => [...table, ...keyPath, ...stack.flatMap(frame => (frame.kind === 'table' ? frame.key : []))]
  const decide = token => {
    const path = valuePath()
    const last = path.at(-1)
    if (path.some(part => TOML_SECRET_TABLE.has(part))) return undefined
    if (TOML_KEEP.has(last)) return token
    if (TOML_URL.has(last)) return keepUrl(token)
    return undefined
  }

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (token.kind === 'comment') continue
    if (token.kind === 'newline') {
      if (stack.length === 0) {
        if (readingKey) throw new UnsupportedToml('key without value')
        atLineStart = true
        keyPath = []
      }
      out += token.text
      continue
    }
    if (token.kind === 'space') {
      out += token.text
      continue
    }
    if (atLineStart && stack.length === 0) {
      atLineStart = false
      if (token.text === '[') {
        // 表头：到行尾都是键，原样输出
        const parts = []
        let end = index
        while (end < tokens.length && tokens[end].kind !== 'newline') {
          const part = tokens[end]
          if (part.kind === 'bare' || part.kind === 'string') parts.push(keyOf(part))
          if (part.kind !== 'comment') out += part.text
          end += 1
        }
        table = parts
        index = end - 1
        atLineStart = true
        continue
      }
      readingKey = true
      pendingKey = []
    }
    if (readingKey && token.text === '}' && pendingKey.length === 0 && stack.at(-1)?.kind === 'table') {
      readingKey = false // 空的内联表 `{}`，交给下面出栈
    }
    if (readingKey) {
      if (token.text === '=') {
        readingKey = false
        if (stack.length === 0) keyPath = pendingKey
        else stack.at(-1).key = pendingKey
      } else if (token.kind === 'bare' || token.kind === 'string') {
        pendingKey.push(keyOf(token))
      } else if (token.text !== '.') {
        throw new UnsupportedToml(`unexpected ${token.text} in key`)
      }
      out += token.text
      continue
    }
    // 值
    if (token.kind === 'string') {
      const kept = decide(token.text)
      if (kept === undefined || kept !== token.text) count += 1
      out += kept ?? JSON.stringify(PLACEHOLDER)
      continue
    }
    if (token.text === '[') stack.push({ kind: 'array' })
    else if (token.text === '{') {
      stack.push({ kind: 'table', key: [] })
      readingKey = true
      pendingKey = []
    } else if (token.text === ']' || token.text === '}') {
      const frame = stack.pop()
      if (frame === undefined || frame.kind !== (token.text === ']' ? 'array' : 'table')) throw new UnsupportedToml('unbalanced brackets')
    } else if (token.text === ',' && stack.at(-1)?.kind === 'table') {
      readingKey = true
      pendingKey = []
    }
    out += token.text
  }
  if (stack.length > 0 || readingKey) throw new UnsupportedToml('unterminated value')
  return { text: out, count }
}

// ---- tar ----

const BLOCK = 512

function octal(header, offset, length, value) {
  header.write(`${value.toString(8).padStart(length - 1, '0')}\0`, offset, length, 'ascii')
}

/** 一个 ustar 头；路径不是纯 ASCII 或超过 100 字节时前面加一个 pax 头写 UTF-8 的完整路径（解开时中文名不乱码）。 */
function tarHeaders(path, size, mtime) {
  const blocks = []
  const ascii = /^[\x20-\x7e]*$/.test(path) && Buffer.byteLength(path) <= 100
  if (!ascii) {
    const body = Buffer.from(paxRecord('path', path), 'utf8')
    blocks.push(ustar('PaxHeader', body.length, mtime, 'x'), body, Buffer.alloc((BLOCK - body.length % BLOCK) % BLOCK))
  }
  if (size > 0o77777777777) throw new Error(`file too large for the archive: ${path}`)
  blocks.push(ustar(ascii ? path : path.replace(/[^\x20-\x7e]/g, '_').slice(-100), size, mtime, '0'))
  return blocks
}

function paxRecord(key, value) {
  const payload = ` ${key}=${value}\n`
  let length = Buffer.byteLength(payload) + 1
  while (String(length).length + Buffer.byteLength(payload) !== length) length = String(length).length + Buffer.byteLength(payload)
  return `${String(length)}${payload}`
}

function ustar(name, size, mtime, type) {
  const header = Buffer.alloc(BLOCK)
  header.write(name, 0, 100, 'utf8')
  octal(header, 100, 8, 0o644)
  octal(header, 108, 8, 0)
  octal(header, 116, 8, 0)
  octal(header, 124, 12, size)
  octal(header, 136, 12, Math.floor(mtime / 1000))
  header.write(type, 156, 1, 'ascii')
  header.write('ustar\0', 257, 6, 'ascii')
  header.write('00', 263, 2, 'ascii')
  header.fill(0x20, 148, 156)
  let sum = 0
  for (const byte of header) sum += byte
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii')
  return header
}

/**
 * 写 `.tar.gz`，每个文件边写边算 SHA-256，最后写校验和清单。
 * @param entries - `{ path, source?, data?, size, mtime }`：`source` 是要原样读的文件，`data` 是改写后的内容。
 */
async function writeArchive(file, root, entries) {
  const sums = []
  async function* blocks() {
    for (const entry of entries) {
      yield* tarHeaders(`${root}/${entry.path}`, entry.size, entry.mtime)
      const hash = createHash('sha256')
      let written = 0
      const chunks = entry.data === undefined ? createReadStream(entry.source) : [entry.data]
      for await (const chunk of chunks) {
        written += chunk.length
        if (written > entry.size) break
        hash.update(chunk)
        yield chunk
      }
      // 大小在收集期间变了：旧版还在写，压缩包里这一项会错位
      if (written !== entry.size) throw new Error(`${entry.path} changed while collecting; quit FtAi Desktop and run again`)
      yield Buffer.alloc((BLOCK - entry.size % BLOCK) % BLOCK)
      sums.push(`${hash.digest('hex')}  ./${entry.path}`)
    }
    const list = Buffer.from(`${sums.sort((a, b) => (a.slice(66) < b.slice(66) ? -1 : 1)).join('\n')}\n`, 'utf8')
    yield* tarHeaders(`${root}/CHECKSUMS.sha256`, list.length, Date.now())
    yield list
    yield Buffer.alloc((BLOCK - list.length % BLOCK) % BLOCK)
    yield Buffer.alloc(BLOCK * 2)
  }
  await pipeline(blocks, createGzip(), createWriteStream(file, { flags: 'wx' }))
}

// ---- 收集 ----

async function exists(path) {
  try {
    await lstat(path)
    return true
  } catch {
    return false
  }
}

/** 目录下的普通文件（相对 `base` 的 posix 路径）；符号链接不跟随，计入 `skipped`。 */
async function walk(base, dir, files, skipped) {
  let names
  try {
    names = await readdir(join(base, dir), { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of names) {
    const path = `${dir}/${entry.name}`
    if (entry.isSymbolicLink()) skipped.links += 1
    else if (entry.isDirectory()) await walk(base, path, files, skipped)
    else if (entry.isFile()) files.push(path)
  }
}

function legacyAppRunning() {
  for (const app of APPS) {
    try {
      if (process.platform === 'win32') {
        const list = execFileSync('tasklist', ['/FI', `IMAGENAME eq ${app}.exe`, '/NH'], { encoding: 'utf8' })
        if (list.includes(`${app}.exe`)) return true
      } else {
        execFileSync('pgrep', ['-x', app], { stdio: 'ignore' })
        return true
      }
    } catch {
      // 没找到（pgrep 退出码 1），或没有这个命令：按没在运行处理，收集时的大小核对兜底
    }
  }
  return false
}

function defaultAppData() {
  if (process.platform === 'darwin') return join(homedir(), 'Library/Application Support')
  if (process.platform === 'win32') return process.env.APPDATA ?? join(homedir(), 'AppData/Roaming')
  return process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config')
}

const today = () => {
  const now = new Date()
  return `${String(now.getFullYear())}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
}

/**
 * 收集样本写成压缩包（命令行入口见 {@link main}，单测直接调它）。
 * @param options.name - 样本名，也是压缩包里的顶层目录。
 * @param options.ftaiHome - 旧版数据目录；`customHome` 为真时 SAMPLE.md 记成 FTAI_HOME（不写出路径，里面常有用户名）。
 * @param options.appData - 旧版 userData 的上级目录。
 * @param options.output - 压缩包路径，必须还不存在。
 * @returns SAMPLE.md 的内容。
 */
export async function collect({ name, ftaiHome, appData, output, customHome = false }) {
  const entries = []
  const skipped = { links: 0 }
  const notes = []
  const raw = async (path, source) => {
    const info = await lstat(source)
    entries.push({ path, source, size: info.size, mtime: info.mtimeMs })
  }
  const rewritten = (path, text, mtime) => {
    const data = Buffer.from(text, 'utf8')
    entries.push({ path, data, size: data.length, mtime })
  }

  const files = []
  for (const dir of DIRS) await walk(ftaiHome, dir, files, skipped)
  for (const file of FILES) if ((await lstat(join(ftaiHome, file)).catch(() => undefined))?.isFile()) files.push(file)
  for (const file of files) await raw(`ftai/${file}`, join(ftaiHome, file))

  const redacted = {}
  const readJsonRedacted = async (path, source) => {
    const info = await lstat(source).catch(() => undefined)
    if (!info?.isFile()) return
    let parsed
    try {
      parsed = JSON.parse(await readFile(source, 'utf8'))
    } catch {
      notes.push(`${path} 未收：不是合法 JSON`)
      return
    }
    const { value, count } = redactJson(parsed)
    redacted[path] = count
    rewritten(path, `${JSON.stringify(value, null, 2)}\n`, info.mtimeMs)
  }
  for (const file of JSON_FILES) await readJsonRedacted(`ftai/${file}`, join(ftaiHome, file))
  const profiles = (await readdir(ftaiHome)).filter(entry => entry === 'config.toml' || (entry.endsWith('.config.toml') && entry !== '.config.toml')).sort()
  for (const file of profiles) {
    const source = join(ftaiHome, file)
    const info = await lstat(source)
    if (!info.isFile()) continue
    try {
      const { text, count } = redactToml(await readFile(source, 'utf8'))
      redacted[`ftai/${file}`] = count
      rewritten(`ftai/${file}`, text, info.mtimeMs)
    } catch (error) {
      if (!(error instanceof UnsupportedToml)) throw error
      notes.push(`ftai/${file} 未收：有认不出的写法（${error.message}），去不掉机密`)
    }
  }
  const apps = []
  for (const app of APPS) {
    const path = `userData/${app}/preferences.json`
    const before = entries.length
    await readJsonRedacted(path, join(appData, app, 'preferences.json'))
    if (entries.length > before) apps.push(app)
  }

  const presence = []
  for (const path of PRESENCE) presence.push(`${path} ${await exists(join(ftaiHome, path)) ? '有' : '无'}`)
  const count = prefix => files.filter(file => file.startsWith(prefix)).length
  let sessions = '读不出'
  try {
    const list = JSON.parse(await readFile(join(ftaiHome, 'desktop/sessions.json'), 'utf8'))
    if (Array.isArray(list)) sessions = String(list.length)
  } catch {}
  const bytes = entries.reduce((sum, entry) => sum + entry.size, 0)
  const summary = [
    `旧版数据样本（${today()} 收集）。只读。`,
    `- 平台：${process.platform} ${release()} ${arch()}；数据目录：${customHome ? 'FTAI_HOME' : '默认位置'}`,
    '- ftai/：旧版数据目录中导入要读的部分；userData/<应用>/preferences.json：' + (apps.length > 0 ? apps.join('、') : '无'),
    `- 数量：侧栏会话 ${sessions}，rollout ${String(count('sessions/') + count('archived_sessions/'))}，界面缓存 ${String(count('desktop/session-messages/'))}，`
      + `附件文件 ${String(count('desktop/attachments/'))}；共 ${String(entries.length)} 个文件，${(bytes / 1024 / 1024).toFixed(1)} MB`,
    `- 换成占位符的字符串：${Object.entries(redacted).map(([path, n]) => `${path} ${String(n)} 处`).join('，') || '无'}`,
    ...notes.map(note => `- ${note}`),
    `- 未收集、只记有没有：${presence.join('，')}`,
    `- 跳过的符号链接：${String(skipped.links)}`,
    '未包含：凭据文件、Local Storage、钥匙串、新版数据（harness）、记忆、日志库与缓存。',
    '',
  ].join('\n')
  rewritten('SAMPLE.md', summary, Date.now())

  try {
    await writeArchive(output, name, entries.sort((a, b) => (a.path < b.path ? -1 : 1)))
  } catch (error) {
    // 写到一半的压缩包解不开，不留；EEXIST 是别人的文件，不动
    if (error?.code !== 'EEXIST') await rm(output, { force: true })
    throw error
  }
  return summary
}

async function main() {
  const { values } = parseArgs({
    options: { name: { type: 'string' }, out: { type: 'string' }, 'app-data': { type: 'string' } },
  })
  const name = values.name ?? `sample-${process.platform}-${today()}`
  if (!/^[\w.-]+$/.test(name)) throw new Error('--name may only contain letters, digits, ".", "_" and "-"')
  const ftaiHome = resolve(process.env.FTAI_HOME || join(homedir(), '.ftai'))
  const output = resolve(values.out ?? '.', `${name}.tar.gz`)
  if (!existsSync(join(ftaiHome, 'desktop'))) throw new Error(`no legacy data at ${ftaiHome}`)
  if (existsSync(output)) throw new Error(`${output} already exists`)
  if (legacyAppRunning()) throw new Error('FtAi Desktop is running; quit it from the tray menu first')
  const summary = await collect({ name, ftaiHome, appData: resolve(values['app-data'] ?? defaultAppData()), output, customHome: Boolean(process.env.FTAI_HOME) })
  console.log(summary)
  console.log(`已写入 ${output}`)
  console.log('样本里有全部对话内容（已去掉密钥与凭据文件），请只发给收集样本的人。')
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(`collect-sample: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  })
}
