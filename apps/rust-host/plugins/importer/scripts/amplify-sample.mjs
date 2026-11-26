#!/usr/bin/env node
/**
 * 把一份样本放大成「历史会话多的用户」（M4 第 5 项：真实的大样本到之前，先量导入在这个规模上的耗时与内存）。
 *
 * 侧栏的每个会话复制 N-1 份，连同全部 rollout（含子 agent、Guardian 与没被侧栏引用的 thread）、界面缓存与每轮改动记录。
 * 形状与旧版写出的相同：每份有自己的 thread，子 agent 指向自己那份的子 thread。项目、已安排、配置、附件与共用目录只有一份
 * （复制的会话仍归原来的项目；附件按消息 id 暂存，消息 id 不改，各份读同一份附件）；goal 库不放大。
 *
 * id 按份号确定地改写：thread id（UUID）留前三段（时间与版本），后两段换成由原 id 与份号散列出的值；会话 id 加 `-x<份号>`；
 * 标题加 ` #<份号>`，复制的不置顶。文本里出现的这两种 id 一律替换（rollout、界面缓存与改动记录里的引用随之一致），
 * 轮次与消息的 id 不改（只在会话内唯一）。
 *
 * 原样本只读、不改；输出目录必须还不存在，写出新的 SAMPLE.md 与 CHECKSUMS.sha256，最后整体设为只读，照常用 `shasum -a 256 -c CHECKSUMS.sha256` 核对、用 `examples/run_sample.rs` 跑批。
 * 删除前先 `chmod -R u+w <输出目录>`。
 *
 * 用法：node apps/rust-host/plugins/importer/scripts/amplify-sample.mjs <样本目录> <输出目录> --times <N>
 */

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync } from 'node:fs'
import { cp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { parseArgs } from 'node:util'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi
const ROLLOUT = /^(rollout-.+-)([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(\.jsonl(?:\.zst)?)$/i

const { values, positionals } = parseArgs({ allowPositionals: true, options: { times: { type: 'string' } } })
const times = Number(values.times)
if (positionals.length !== 2 || !Number.isInteger(times) || times < 2) {
  console.error('usage: amplify-sample.mjs <sample-dir> <out-dir> --times <N>=2>')
  process.exit(2)
}
const [sample, out] = positionals.map(path => resolve(path))
if (!existsSync(join(sample, 'ftai/desktop/sessions.json'))) throw new Error(`not a sample directory: ${sample}`)
if (existsSync(out)) throw new Error(`${out} already exists`)

/** 目录下的全部文件（相对 `root` 的 posix 路径）。 */
async function files(root, dir = '') {
  const result = []
  for (const entry of await readdir(join(root, dir), { withFileTypes: true }).catch(() => [])) {
    const path = dir === '' ? entry.name : `${dir}/${entry.name}`
    if (entry.isDirectory()) result.push(...await files(root, path))
    else if (entry.isFile()) result.push(path)
  }
  return result
}

// 样本是只读的，复制出来要能写
await cp(sample, out, { recursive: true, preserveTimestamps: true })
execFileSync('chmod', ['-R', 'u+w', out])
await rm(join(out, 'CHECKSUMS.sha256'), { force: true })

const home = join(out, 'ftai')
const sessions = JSON.parse(await readFile(join(home, 'desktop/sessions.json'), 'utf8'))
const sessionIds = sessions.map(session => session.id)
const sessionIdSet = new Set(sessionIds)
const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const SESSION = new RegExp(`(?<![\\w-])(?:${sessionIds.map(escape).join('|')})(?![\\w-])`, 'g')
const rollouts = (await files(home)).filter(path => /^(?:archived_)?sessions\//.test(path) && ROLLOUT.test(path.slice(path.lastIndexOf('/') + 1)))
const threads = new Set(rollouts.map(path => ROLLOUT.exec(path.slice(path.lastIndexOf('/') + 1))[2].toLowerCase()))

/** 第 `copy` 份的 id 改写。 */
function rewriter(copy) {
  const thread = id => {
    const lower = id.toLowerCase()
    if (!threads.has(lower)) return id
    const hash = createHash('sha256').update(`${lower}:${String(copy)}`).digest('hex')
    return `${lower.slice(0, 18)}-8${hash.slice(0, 3)}-${hash.slice(3, 15)}`
  }
  const session = id => `${id}-x${String(copy)}`
  return { thread, session, text: text => text.replace(UUID, thread).replace(SESSION, session) }
}

const localChanges = JSON.parse(await readFile(join(home, 'desktop/local-changes.json'), 'utf8').catch(() => '[]'))
const changeCopies = []
const sessionCopies = []
for (let copy = 1; copy < times; copy += 1) {
  const rewrite = rewriter(copy)
  for (const path of rollouts) {
    const zst = path.endsWith('.zst')
    const bytes = await readFile(join(home, path))
    const text = rewrite.text((zst ? zstdDecompressSync(bytes) : bytes).toString('utf8'))
    const name = path.slice(path.lastIndexOf('/') + 1).replace(ROLLOUT, (_, head, id, tail) => `${head}${rewrite.thread(id)}${tail}`)
    await writeFile(join(home, path.slice(0, path.lastIndexOf('/') + 1) + name), zst ? zstdCompressSync(Buffer.from(text, 'utf8')) : text)
  }
  for (const session of sessions) {
    const cache = join(home, 'desktop/session-messages', `${session.id}.json`)
    if (existsSync(cache)) await writeFile(join(home, 'desktop/session-messages', `${rewrite.session(session.id)}.json`), rewrite.text(await readFile(cache, 'utf8')))
    const entry = JSON.parse(rewrite.text(JSON.stringify(session)))
    // 手工造的测试会话可能绑着不是 UUID 的 thread id，同样每份改一个，免得几份会话共用一个 thread（旧版不会这样）
    if (typeof session.threadId === 'string' && entry.threadId === session.threadId) entry.threadId = `${session.threadId}-x${String(copy)}`
    sessionCopies.push({ ...entry, title: `${typeof session.title === 'string' ? session.title : ''} #${String(copy)}`, pinned: false })
  }
  for (const record of Array.isArray(localChanges) ? localChanges : []) {
    if (typeof record?.sessionId === 'string' && sessionIdSet.has(record.sessionId)) changeCopies.push(rewrite.text(JSON.stringify(record, null, 2)))
  }
  console.log(`copy ${String(copy)} written`)
}
await writeFile(join(home, 'desktop/sessions.json'), JSON.stringify([...sessions, ...sessionCopies]))

// 改动记录可能超过一个字符串的上限（Node 约 512MB），逐条写
const changes = createWriteStream(join(home, 'desktop/local-changes.json'))
const records = [...(Array.isArray(localChanges) ? localChanges.map(record => JSON.stringify(record, null, 2)) : []), ...changeCopies]
await pipeline(async function* () {
  yield '[\n'
  for (let i = 0; i < records.length; i += 1) yield `${records[i]}${i + 1 < records.length ? ',' : ''}\n`
  yield ']\n'
}, changes)

await writeFile(join(out, 'SAMPLE.md'), `由 ${sample.split('/').pop()} 放大 ${String(times)} 倍：侧栏会话 ${String(sessions.length * times)}，`
  + `rollout ${String(rollouts.length * times)}，改动记录 ${String(records.length)}。只用于量规模，不是真实用户数据。\n`)
const sums = []
for (const path of (await files(out)).sort()) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(join(out, path))) hash.update(chunk)
  sums.push(`${hash.digest('hex')}  ./${path}`)
}
await writeFile(join(out, 'CHECKSUMS.sha256'), `${sums.join('\n')}\n`)
// 与真实样本一样只读：宿主误写旧数据目录时直接失败
execFileSync('chmod', ['-R', 'a-w', out])
console.log(`sessions ${String(sessions.length * times)}, rollouts ${String(rollouts.length * times)}, change records ${String(records.length)}, files ${String(sums.length)}`)
