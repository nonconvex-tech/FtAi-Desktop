import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { currentBranch, switchBase, SwitchBaseError, unmergedCommits } from '../src/git.ts'

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim()

/** 一个有 main 与 feat 两个分支、当前在 feat 的仓库，加一个从 main 起的工单 worktree。 */
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'superagent-git-'))
  const repo = join(root, 'repo'), wt = join(root, 'wt')
  execFileSync('git', ['init', '-q', '-b', 'main', repo])
  git(repo, 'config', 'user.email', 't@example.com'); git(repo, 'config', 'user.name', 't')
  writeFileSync(join(repo, 'a.txt'), 'main\n'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'main')
  git(repo, 'switch', '-qc', 'feat'); writeFileSync(join(repo, 'b.txt'), 'feat\n'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'feat')
  git(repo, 'worktree', 'add', '-q', '-b', 'superagent/t1', wt, 'main')
  return { repo, worktree: { path: wt, branch: 'superagent/t1', head: git(wt, 'rev-parse', 'HEAD') } }
}

describe('工单 worktree 换起点', () => {
  it('开工前换到用户的分支，分支名不变', async () => {
    const { repo, worktree } = fixture()
    expect(await currentBranch(repo)).toBe('feat')
    const switched = await switchBase(worktree, 'feat')
    expect(switched).toEqual({ base: 'feat', head: git(repo, 'rev-parse', 'feat') })
    expect(git(worktree.path, 'branch', '--show-current')).toBe('superagent/t1')
  })

  it('有改动、有新提交或分支不存在时不换', async () => {
    const { worktree } = fixture()
    await expect(switchBase(worktree, 'nope')).rejects.toBeInstanceOf(SwitchBaseError)
    await expect(switchBase(worktree, '--force')).rejects.toBeInstanceOf(SwitchBaseError)
    writeFileSync(join(worktree.path, 'a.txt'), 'changed\n')
    await expect(switchBase(worktree, 'feat')).rejects.toThrow(/uncommitted/)
    git(worktree.path, 'commit', '-qam', 'work')
    await expect(switchBase(worktree, 'feat')).rejects.toThrow(/new commits/)
  })
})

describe('工单分支上没应用的提交', () => {
  it('cherry-pick 或合进其他本地分支的不算，岔开很远的老分支不影响结果', async () => {
    const { repo, worktree } = fixture()
    // 和工单分支岔开、补丁不同的老提交
    for (let i = 0; i < 3; i++) { writeFileSync(join(repo, `old${i}.txt`), `${i}\n`); git(repo, 'add', '.'); git(repo, 'commit', '-qm', `old ${i}`) }
    writeFileSync(join(worktree.path, 'c.txt'), 'c\n'); git(worktree.path, 'add', '.'); git(worktree.path, 'commit', '-qm', 'c')
    const c = git(worktree.path, 'rev-parse', 'HEAD')
    writeFileSync(join(worktree.path, 'd.txt'), 'd\n'); git(worktree.path, 'add', '.'); git(worktree.path, 'commit', '-qm', 'd')
    expect(await unmergedCommits(repo, 'superagent/t1')).toBe(2)
    git(repo, 'cherry-pick', c)
    expect(await unmergedCommits(repo, 'superagent/t1')).toBe(1)
    git(repo, 'branch', 'applied', 'superagent/t1')
    expect(await unmergedCommits(repo, 'superagent/t1')).toBe(0)
  })
})
