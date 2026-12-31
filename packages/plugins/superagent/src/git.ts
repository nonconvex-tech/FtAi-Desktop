/**
 * 工单 worktree 的本地 git 操作：查用户这份仓库当前在哪个分支、给子模块挂 worktree、开工前换起点，以及结束时判断分支上的提交应用了没有、收尾。都不联网。
 */
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, realpathSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await run('git', ['-C', cwd, ...args], { maxBuffer: 1024 * 1024 })
  return stdout.trim()
}

/** 仓库当前提交上次变动的时间（提交、拉取、切换分支都算，看引用日志的修改时间）；读不出时为 0。 */
export async function headMovedAt(repo: string): Promise<number> {
  try {
    return (await stat(resolve(repo, (await git(repo, ['rev-parse', '--git-path', 'logs/HEAD']))))).mtimeMs
  } catch { return 0 }
}

/** 用户这份仓库当前检出的分支；分离 HEAD 或读不到时为 null。 */
export async function currentBranch(repo: string): Promise<string | null> {
  return await git(repo, ['branch', '--show-current']).then(name => name || null, () => null)
}

/** 把模型给的分支名认成一个存在的引用：先本地分支，再 `origin/` 下的远程分支。认不出时为 null。 */
async function resolveBranch(cwd: string, name: string): Promise<string | null> {
  const trimmed = name.trim()
  // 以 - 开头会被 git 当成选项
  if (!trimmed || trimmed.startsWith('-')) return null
  const remote = trimmed.startsWith('origin/') ? trimmed : `origin/${trimmed}`
  for (const [ref, label] of [[`refs/heads/${trimmed}`, trimmed], [`refs/remotes/${remote}`, remote]] as const) {
    const ok = await git(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).then(() => true, () => false)
    if (ok) return label
  }
  return null
}

export class SwitchBaseError extends Error {}

/** `rev` 在仓库里认得出一个提交（本地有这个对象）。 */
async function hasCommit(cwd: string, rev: string): Promise<boolean> {
  return await git(cwd, ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`]).then(() => true, () => false)
}

/** 仓库 `.gitmodules` 登记的子模块路径（相对仓库根）。只看这一层，子模块里再套的不管。 */
async function submodulePaths(repo: string): Promise<string[]> {
  if (!existsSync(join(repo, '.gitmodules'))) return []
  const out = await git(repo, ['config', '-f', '.gitmodules', '--get-regexp', '^submodule\\..*\\.path$']).catch(() => '')
  return out.split('\n').map(line => line.slice(line.indexOf(' ') + 1)).filter(Boolean)
}

/** 已初始化的子模块：路径（相对仓库根）与目录。没初始化的目录里 git 会认到外层仓库，跳过。 */
async function initializedSubmodules(repo: string): Promise<{ path: string; dir: string }[]> {
  return (await submodulePaths(repo)).map(path => ({ path, dir: join(repo, path) })).filter(({ dir }) => existsSync(join(dir, '.git')))
}

/** 工单 worktree 里一个子模块的准备结果：`error` 为 null 时已挂好 worktree，否则是没挂上的原因（交给模型写进回复）。 */
export interface SubmoduleSetup {
  /** 相对工单 worktree 的路径。 */
  path: string
  error: string | null
}

/**
 * 给工单 worktree 里的每个子模块挂上 worktree：取用户检出里同一个子模块仓库，在工单分支同名的分支上，从外层记录的子模块提交开始。
 * 宿主建的 worktree 不初始化子模块（目录是空的）；交给模型自己补时，它会重新克隆一份（提交随 worktree 删掉而丢）或在用户的检出上
 * 建分支。用用户仓库的 worktree 共用对象、不联网，分支也出现在用户仓库里，方便合并。
 * 用户检出里没初始化这个子模块，或本地没有外层记录的提交时不补救（不 fetch、不克隆），记下原因。已挂好的跳过，可以重复调用。
 */
export async function addSubmoduleWorktrees(repo: string, worktree: string, branch: string): Promise<SubmoduleSetup[]> {
  const result: SubmoduleSetup[] = []
  for (const path of await submodulePaths(worktree)) {
    const target = join(worktree, path)
    const module = join(repo, path)
    try {
      if (!existsSync(join(target, '.git'))) {
        if (!existsSync(join(module, '.git'))) throw new Error(`the submodule is not initialized in the user's checkout ${module}`)
        const commit = await git(worktree, ['rev-parse', `HEAD:${path}`])
        if (!await hasCommit(module, commit)) throw new Error(`commit ${commit} is not in the user's checkout ${module}; it needs a git fetch there`)
        // 分支已在（上次挂过又被拆了）：接着用，不重置，免得丢掉上面的提交
        const exists = await hasCommit(module, `refs/heads/${branch}`)
        await git(module, ['worktree', 'add', ...exists ? [target, branch] : ['-b', branch, target, commit]])
      }
      result.push({ path, error: null })
    } catch (error) {
      result.push({ path, error: error instanceof Error ? error.message : String(error) })
    }
  }
  return result
}

/**
 * 开工前换起点：把工单分支重置到 `name` 指的分支上。只在 worktree 没有改动、HEAD 还是上次记下的起点（没有新提交）时做，
 * 不会丢东西；分支名不变。返回认出的起点与新的 HEAD。
 */
export async function switchBase(worktree: { path: string; branch: string; head?: string | undefined }, name: string): Promise<{ base: string; head: string }> {
  const { path, branch } = worktree
  if (await git(path, ['status', '--porcelain'])) throw new SwitchBaseError('The worktree has uncommitted changes. The base can only change before any work is done.')
  const head = await git(path, ['rev-parse', 'HEAD'])
  if (worktree.head && head !== worktree.head) throw new SwitchBaseError('The ticket branch already has new commits. The base can only change before any work is done.')
  const base = await resolveBranch(path, name)
  if (!base) throw new SwitchBaseError(`No local branch or origin branch named ${name}. Run git fetch first if it only exists on the remote.`)
  // 挂着 worktree 的子模块跟着换到新起点记录的提交。外层干净说明子模块也干净、停在原起点上（否则外层显示子模块有改动），
  // 换过去不丢东西。先查齐再动，免得外层换了、子模块换不过去
  const modules: [string, string][] = []
  for (const sub of await submodulePaths(path)) {
    const dir = join(path, sub)
    const commit = await git(path, ['rev-parse', `${base}:${sub}`]).catch(() => null)
    if (!commit || !existsSync(join(dir, '.git'))) continue
    if (!await hasCommit(dir, commit)) throw new SwitchBaseError(`Submodule ${sub} on ${base} records commit ${commit}, which is not in the user's checkout of the submodule. Ask the user to fetch it there.`)
    modules.push([dir, commit])
  }
  // 不设上游：工单分支只在本地，不跟远程分支走
  await git(path, ['switch', '--no-track', '-C', branch, base])
  for (const [dir, commit] of modules) await git(dir, ['switch', '--no-track', '-C', branch, commit])
  return { base, head: await git(path, ['rev-parse', 'HEAD']) }
}

/** 助理自己的分支：给 git 的通配写法，与认完整引用名（本地与各远程上的）的写法。 */
const OWN_BRANCHES = 'superagent/*'
const OWN_REF = /^refs\/(?:heads|remotes\/[^/]+)\/superagent\//

/** worktree 里有没有未提交的改动（含未跟踪的文件）。 */
export async function isDirty(path: string): Promise<boolean> {
  return (await git(path, ['status', '--porcelain'])) !== ''
}

/**
 * 工单分支上还有多少提交没应用到别处：只算起点 `base` 之后的（工单自己的），别的本地分支与远程跟踪分支算「别处」，不联网，
 * 远程按上次拉取时的样子。推送出去还没合并的不算应用了，所以两种不算「别处」：助理自己的分支（本地与远程的 `superagent/*`，别的工单可能以这个分支为起点）；
 * 顶端就是工单自己提交的远程分支（换了名字推送的）。远程快进合并后、主分支还没有别的提交时也落在后一种里，等本地拉取了或主分支再有提交就认得出。
 * 先用 `rev-list` 去掉已在别的分支里的（merge、快进），再按补丁去掉补丁相同的（cherry-pick、rebase 产生的新提交），
 * 最后看内容：合进某个分支后那边一个字都不变，说明改动已经全在那里了（多个提交压成一个的 squash）。
 * 不用 `branch -d` 的标准：它只认合进当前 HEAD 或上游，用户合进别的分支时会误判。
 * 补丁比较只看剩下的提交里最早的提交时间之后的提交：副本的提交时间不会早于原提交，顶端比这还早的分支整个跳过。不这样限定时，和工单分支
 * 岔开几千个提交的老分支每个都要算几千个补丁，用户的仓库里要一分多钟，页面上的「结束」要等这么久。
 * ponytail: 用 --committer-date-is-author-date 之类改过提交时间的副本、合并时改动过内容的（解决冲突）、合并后同一处又被改过的 squash 认不出来，按没应用算（只会多留分支）
 */
export async function unmergedCommits(repo: string, branch: string, base?: string | null): Promise<number> {
  const ref = `refs/heads/${branch}`
  const start = base && await hasCommit(repo, base) ? [base] : []
  const pushed = (await git(repo, ['for-each-ref', '--format=%(refname)', '--merged', ref, ...start.flatMap(commit => ['--no-merged', commit]), 'refs/remotes'])).split('\n').filter(Boolean)
  // 配 --branches、--remotes 的 --exclude 写不带 refs/heads/、refs/remotes/ 的分支名（git 的规定），只管紧跟着的那一个选项
  const left = new Set((await git(repo, ['rev-list', ref, '--not', ...start, `--exclude=${OWN_BRANCHES}`, '--branches',
    `--exclude=*/${OWN_BRANCHES}`, ...pushed.map(name => `--exclude=${name.slice('refs/remotes/'.length)}`), '--remotes'])).split('\n').filter(Boolean))
  if (!left.size) return 0
  const since = Math.min(...(await git(repo, ['log', '--no-walk', '--format=%ct', ...left])).split('\n').map(Number))
  const others = (await git(repo, ['for-each-ref', '--format=%(committerdate:unix) %(refname)', 'refs/heads', 'refs/remotes'])).split('\n')
    .map(line => line.split(' ') as [string, string]).filter(([at, name]) => name && !OWN_REF.test(name) && !pushed.includes(name) && Number(at) >= since).map(([, name]) => name)
  for (const other of others) {
    // 对 other 来说仍然没有对应副本的工单提交；不在里面的就是 other 上已有补丁相同的
    const rest = new Set((await git(repo, ['rev-list', '--right-only', '--cherry-pick', `--since=${since}`, `${other}...${ref}`])).split('\n').filter(Boolean))
    for (const commit of left) if (!rest.has(commit)) left.delete(commit)
    if (!left.size) return 0
  }
  for (const other of others) if (await addsNothing(repo, ref, other)) return 0
  return left.size
}

/** 把 `ref` 合进 `other` 后内容与 `other` 完全一样。只在对象库里算，不动检出；有冲突、或 git 早于 2.38 没有这个命令时当作不一样。 */
async function addsNothing(repo: string, ref: string, other: string): Promise<boolean> {
  try {
    return await git(repo, ['merge-tree', '--write-tree', other, ref]) === await git(repo, ['rev-parse', `${other}^{tree}`])
  } catch {
    return false
  }
}

/**
 * 提交的时间（毫秒，只到秒）：仓库与它的子模块里都没有它，或它只在 `except` 这个分支（含推送后远程上同名的）上时为 null。
 * 合进子模块就算，外层还没更新指针也算。不联网，远程按上次拉取时的样子。
 */
export async function landedAt(repo: string, commit: string, except?: string): Promise<number | null> {
  const modules = (await initializedSubmodules(repo)).map(({ dir }) => dir)
  for (const dir of [repo, ...modules]) {
    const at = await landedIn(dir, commit, except)
    if (at !== null) return at
  }
  return null
}

async function landedIn(repo: string, commit: string, except?: string): Promise<number | null> {
  try {
    const refs = (await git(repo, ['for-each-ref', '--format=%(refname)', '--contains', commit, 'refs/heads', 'refs/remotes'])).split('\n')
    if (!refs.some(ref => ref && !(except && ref.endsWith(`/${except}`)))) return null
    return Number(await git(repo, ['show', '-s', '--format=%ct', commit])) * 1000
  } catch { return null }
}

export interface LocalCommit {
  /** 提交所在的仓库：工单的仓库或它的子模块。 */
  dir: string
  hash: string
  at: number
  subject: string
  files: string[]
}

/** 助理自己的分支不算用户的提交。 */
const USER_BRANCHES = [`--exclude=${OWN_BRANCHES}`, '--branches']

/**
 * 仓库与已初始化的子模块里，用户的本地分支（含别的 worktree 检出的）上 `since` 之后的新提交，从新到旧最多 `limit` 个。
 * `seen` 是上次看时各分支指向的提交，它们能到的都不再列；返回这次的 `tips` 给下次用。合并提交不列，它带进来的各个提交会列。
 * ponytail: 提交时间早于 `since` 而之后才拉下来的认不出来，没提交的改动不看
 */
export async function newCommits(repo: string, since: number, seen: readonly string[], limit: number): Promise<{ commits: LocalCommit[]; tips: string[] }> {
  const modules = (await initializedSubmodules(repo)).map(({ dir }) => dir)
  const commits: LocalCommit[] = [], tips: string[] = []
  for (const dir of [repo, ...modules]) {
    tips.push(...(await git(dir, ['rev-parse', ...USER_BRANCHES])).split('\n').filter(Boolean))
    // 上次的提交可能已被回收、或属于别的子模块：--ignore-missing 跳过不认得的
    const out = await git(dir, ['-c', 'core.quotePath=false', 'log', '--ignore-missing', '--no-merges', `-n${limit}`, `--since=${Math.floor(since / 1000)}`, '--name-only', '--format=%x1e%H%x1f%ct%x1f%s', ...USER_BRANCHES, '--not', ...seen])
    for (const entry of out.split('\x1e').slice(1)) {
      const [head = '', ...files] = entry.split('\n').filter(Boolean)
      const [hash = '', at = '', subject = ''] = head.split('\x1f')
      commits.push({ dir, hash, at: Number(at) * 1000, subject, files })
    }
  }
  return { commits: commits.sort((a, b) => b.at - a.at).slice(0, limit), tips }
}

/** 一个提交的说明与改动，最多 `max` 字；改动大到读不出来时只给文件清单。 */
export async function commitDiff(dir: string, hash: string, max: number): Promise<string> {
  const show = (...args: string[]) => git(dir, ['-c', 'core.quotePath=false', 'show', '--no-color', '--no-ext-diff', '--stat', ...args, hash])
  const text = await show('--patch').catch(() => show())
  return text.length > max ? `${text.slice(0, max)}\n[cut: ${text.length - max} more characters]` : text
}

/** 工单结束后还在的分支：外层仓库与各子模块仓库里和工单分支同名的，`base` 是它在那个仓库里的起点（不知道时为 null）。 */
export async function ticketBranches(repo: string, branch: string, head: string | null): Promise<{ repo: string; base: string | null }[]> {
  const found = await hasBranch(repo, branch) ? [{ repo, base: head }] : []
  for (const { path, dir: module } of await initializedSubmodules(repo)) {
    if (!await hasBranch(module, branch)) continue
    found.push({ repo: module, base: head && await git(repo, ['rev-parse', `${head}:${path}`]).catch(() => null) })
  }
  return found
}

export const hasBranch = (repo: string, branch: string): Promise<boolean> => hasCommit(repo, `refs/heads/${branch}`)

/** 删掉工单分支，不管应用了没有。在别处检出着时 git 会拒绝。 */
export async function deleteBranch(repo: string, branch: string): Promise<void> {
  await git(repo, ['branch', '-D', branch])
}

/** 结束时把没提交的改动提交到工单分支上，免得删 worktree 时丢掉。跳过钩子：钩子失败不该挡住收尾。 */
export async function commitAll(path: string, message: string): Promise<void> {
  await git(path, ['add', '-A'])
  await git(path, ['commit', '--no-verify', '-q', '-m', message])
}

/**
 * 在 `path` 上重建工单的 worktree：分支还在就从它接着，不在了从 `base`（认不出时用当前提交）新开一个同名分支。返回分支是不是原来那个。
 * 不把分支从别处抢过来：用户正在自己的检出里用着它时 git 会拒绝，由调用方告诉用户。
 */
export async function attachWorktree(repo: string, path: string, branch: string, base: string | undefined): Promise<boolean> {
  const exists = await hasBranch(repo, branch)
  await git(repo, ['worktree', 'add', ...exists ? [path, branch] : ['--no-track', '-b', branch, path, base && await resolveBranch(repo, base) || 'HEAD']])
  return exists
}

/** 把刚建好的 worktree 换到已有的分支 `branch` 上，删掉建它时临时用的分支。 */
export async function moveToBranch(repo: string, path: string, branch: string, temporary: string): Promise<void> {
  await git(path, ['switch', branch])
  await deleteBranch(repo, temporary)
}

/** 让 git 忘掉目录已经不在的 worktree。 */
export async function pruneWorktrees(repo: string): Promise<void> {
  await git(repo, ['worktree', 'prune'])
}

/** 只删 worktree，分支另按规则处理。改动要留的，调用前已提交过；`--force` 跳过忽略的文件与说好不要的改动。 */
export async function removeWorktree(repo: string, path: string): Promise<void> {
  await git(repo, ['worktree', 'remove', '--force', path])
}

/** 工单 worktree 里的一份子模块检出。`linked`：是用户子模块仓库的 worktree（否则是旧版本里模型自己 `submodule update --init` 出的独立克隆）。 */
interface SubmoduleCheckout {
  module: string
  dir: string
  branch: string | null
  linked: boolean
}

function isInside(path: string, root: string): boolean {
  return path === root || path.startsWith(root + sep)
}

/**
 * 工单 worktree 下的所有子模块检出：用户每个子模块仓库里路径落在工单 worktree 下的 worktree（插件挂的、模型自己挂的都算），
 * 加上子模块目录里不是这类 worktree 的独立克隆。先让子模块仓库忘掉目录已不在的 worktree。工单 worktree 已不在时只做这一步。
 */
async function submoduleCheckouts(repo: string, worktree: string): Promise<SubmoduleCheckout[]> {
  const root = existsSync(worktree) ? realpathSync(worktree) : null
  const found: SubmoduleCheckout[] = []
  for (const { path, dir: module } of await initializedSubmodules(repo)) {
    await git(module, ['worktree', 'prune'])
    if (!root) continue
    const linked = new Set<string>()
    for (const block of (await git(module, ['worktree', 'list', '--porcelain'])).split('\n\n')) {
      const lines = block.split('\n')
      const dir = lines.find(line => line.startsWith('worktree '))?.slice('worktree '.length)
      if (!dir || !existsSync(dir) || !isInside(realpathSync(dir), root)) continue
      linked.add(realpathSync(dir))
      const branch = lines.find(line => line.startsWith('branch refs/heads/'))?.slice('branch refs/heads/'.length) ?? null
      found.push({ module, dir, branch, linked: true })
    }
    const dir = join(worktree, path)
    if (existsSync(join(dir, '.git')) && !linked.has(realpathSync(dir))) found.push({ module, dir, branch: null, linked: false })
  }
  return found
}

/** 结束时先提交工单 worktree 下各子模块检出里没提交的改动（外层的 `git add -A` 只记子模块指针，记不下里面的改动）。 */
export async function commitSubmodules(repo: string, worktree: string, message: string): Promise<void> {
  for (const checkout of await submoduleCheckouts(repo, worktree)) {
    if (await isDirty(checkout.dir)) await commitAll(checkout.dir, message)
  }
}

/** 工单的 worktree 或里面的子模块检出有没有没解决的冲突（合并、拣选停在半路）。 */
export async function hasConflicts(repo: string, worktree: string): Promise<boolean> {
  for (const dir of [worktree, ...(await submoduleCheckouts(repo, worktree)).map(checkout => checkout.dir)]) {
    if (await git(dir, ['ls-files', '--unmerged'])) return true
  }
  return false
}

/** 用户仓库里没被占用的分支名：`name`，被占了加 `-2`、`-3`…… */
async function freeBranch(module: string, name: string): Promise<string> {
  for (let n = 1; ; n++) {
    const candidate = n === 1 ? name : `${name}-${String(n)}`
    if (!await hasCommit(module, `refs/heads/${candidate}`)) return candidate
  }
}

/**
 * 收尾工单 worktree 下的子模块检出（在 `commitSubmodules` 与外层提交之后、删外层之前）：
 * - HEAD 不在用户子模块仓库任何分支上的（分离 HEAD 上的提交、独立克隆里的提交）：取进用户仓库，存成工单分支名的分支，免得随目录删掉；
 * - 用户子模块仓库的 worktree：拆掉。工单分支留给调用方按规则处理（`ticketBranches`），别的分支（模型自己建的）一律留着，不替用户删；
 *   拆完补回空目录，外层看到的是没初始化的子模块，而不是删了子模块（收尾中途失败、下次重试时外层不会把它当改动提交）；
 * - 独立克隆：取完提交就不管，随外层 worktree 一起删。
 * `discard`：用户说了改动不要，不取提交。
 */
export async function removeSubmoduleWorktrees(repo: string, worktree: string, branch: string, discard = false): Promise<void> {
  for (const { module, dir, branch: checked, linked } of await submoduleCheckouts(repo, worktree)) {
    if (!discard) {
      // 挂在分支上的 worktree：提交留在那个分支上。其余看 HEAD 是否已在用户仓库某个分支里（独立克隆里的对象用户仓库可能没有，读不出也算不在）
      const head = await git(dir, ['rev-parse', 'HEAD'])
      const reached = (linked && checked !== null) || await git(module, ['rev-list', '-n', '1', head, '--not', '--branches']).then(out => out === '', () => false)
      if (!reached) await git(module, ['fetch', '--no-tags', '-q', dir, `+HEAD:refs/heads/${await freeBranch(module, branch)}`])
    }
    if (!linked) continue
    await git(module, ['worktree', 'remove', '--force', dir])
    mkdirSync(dir, { recursive: true })
  }
}
