/**
 * 工单 worktree 的本地 git 操作：查用户这份仓库当前在哪个分支、开工前换起点，以及结束时判断分支上的提交应用了没有、收尾。都不联网。
 */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const run = promisify(execFile)

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await run('git', ['-C', cwd, ...args], { maxBuffer: 1024 * 1024 })
  return stdout.trim()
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
  // 不设上游：工单分支只在本地，不跟远程分支走
  await git(path, ['switch', '--no-track', '-C', branch, base])
  return { base, head: await git(path, ['rev-parse', 'HEAD']) }
}

/** worktree 里有没有未提交的改动（含未跟踪的文件）。 */
export async function isDirty(path: string): Promise<boolean> {
  return (await git(path, ['status', '--porcelain'])) !== ''
}

/**
 * 工单分支上还有多少提交没应用到其他本地分支：先用 `rev-list` 去掉已在别的分支里的（merge、快进），再按补丁去掉补丁相同的
 * （cherry-pick、rebase 产生的新提交）。不用 `branch -d` 的标准：它只认合进当前 HEAD 或上游，用户合进别的分支时会误判。
 * 补丁比较只看剩下的提交里最早的提交时间之后的提交：副本的提交时间不会早于原提交。不这样限定时，和工单分支岔开几千个提交的
 * 老分支每个都要算几千个补丁，用户的仓库里要一分多钟，页面上的「终止」要等这么久才弹确认。
 * ponytail: 用 --committer-date-is-author-date 之类改过提交时间的副本认不出来，按没应用算（只会多留一个分支）
 */
export async function unmergedCommits(repo: string, branch: string): Promise<number> {
  const ref = `refs/heads/${branch}`
  // 配 --branches 的 --exclude 写不带 refs/heads/ 的分支名（git 的规定）；工单分支名里没有通配符
  const left = new Set((await git(repo, ['rev-list', ref, '--not', `--exclude=${branch}`, '--branches'])).split('\n').filter(Boolean))
  if (!left.size) return 0
  const since = Math.min(...(await git(repo, ['log', '--no-walk', '--format=%ct', ...left])).split('\n').map(Number))
  const others = (await git(repo, ['for-each-ref', '--format=%(refname)', 'refs/heads'])).split('\n').filter(name => name && name !== ref)
  for (const other of others) {
    // 对 other 来说仍然没有对应副本的工单提交；不在里面的就是 other 上已有补丁相同的
    const rest = new Set((await git(repo, ['rev-list', '--right-only', '--cherry-pick', `--since=${since}`, `${other}...${ref}`])).split('\n').filter(Boolean))
    for (const commit of left) if (!rest.has(commit)) left.delete(commit)
    if (!left.size) break
  }
  return left.size
}

/** 结束时把没提交的改动提交到工单分支上，免得删 worktree 时丢掉。跳过钩子：钩子失败不该挡住收尾。 */
export async function commitAll(path: string, message: string): Promise<void> {
  await git(path, ['add', '-A'])
  await git(path, ['commit', '--no-verify', '-q', '-m', message])
}

/** 让 git 忘掉目录已经不在的 worktree。 */
export async function pruneWorktrees(repo: string): Promise<void> {
  await git(repo, ['worktree', 'prune'])
}

/** 只删 worktree、留下分支（分支上还有没应用的提交）。调用前已提交过，`--force` 只为跳过忽略的文件。 */
export async function removeWorktreeKeepBranch(repo: string, path: string): Promise<void> {
  await git(repo, ['worktree', 'remove', '--force', path])
}
